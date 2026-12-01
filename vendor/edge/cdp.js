/**
 * 最小 CDP 客户端：一条 WebSocket = 一个浏览器连接，扁平会话（flatten）挂在上面。
 *
 * 用 Node 24 自带的全局 WebSocket，不引第三方 ws —— 这样 edge-mcp 除 MCP SDK 外零依赖，
 * 换台机器 copy 过去就能跑。
 *
 * 两个坑在这里被处理掉：
 *   1. CDP 的 id 是全局递增的，扁平会话下所有命令共用一条连接，所以 send 必须按 id 派发，
 *      不能按会话分别计数（否则 page 和 browser 的响应会串）。
 *   2. 响应和事件可能乱序 / 不请自来（Target.detachedFromTarget 之类），所以 event 有独立回调表。
 */

export class CdpError extends Error {
  constructor(message, { code, data, method } = {}) {
    super(message)
    this.name = 'CdpError'
    this.code = code
    this.data = data
    this.method = method
  }
}

export class CdpClient {
  #ws
  #nextId = 1
  #pending = new Map()
  #listeners = new Set()
  #closed = false
  #closeInfo = null
  #bytes = 0

  /**
   * @param {string} url  ws://127.0.0.1:9222/devtools/browser/<uuid>
   * @param {{token?: string, connectTimeoutMs?: number}} [options]
   */
  constructor(url, options = {}) {
    this.url = url
    this.options = options
    this.browserInfo = null
  }

  get closed() {
    return this.#closed
  }

  get closeInfo() {
    return this.#closeInfo
  }

  /** 收发的字节数，方便判断是否真的有流量。 */
  get traffic() {
    return this.#bytes
  }

  async connect() {
    const headers = {}
    const token = this.options.token ?? process.env.EDGE_DEBUG_TOKEN
    if (token) headers.Authorization = `Bearer ${token}`

    const ws = new WebSocket(this.url, { headers })
    this.#ws = ws

    await new Promise((resolve, reject) => {
      const timeoutMs = this.options.connectTimeoutMs ?? 10_000
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new CdpError(`连接 CDP 超时（${timeoutMs}ms）：${this.url}`))
      }, timeoutMs)

      const settle = (fn, arg) => {
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        fn(arg)
      }
      const onOpen = () => settle(resolve)
      const onError = (event) => settle(reject, new CdpError(`连接 CDP 失败：${this.url}（${event?.message ?? 'websocket error'}）`))

      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })

    ws.addEventListener('message', (event) => this.#onMessage(event))
    ws.addEventListener('close', (event) => this.#onClose(event))
    ws.addEventListener('error', () => {})
    return this
  }

  #onMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : String(event.data)
    this.#bytes += raw.length

    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }

    if (msg.id !== undefined) {
      const entry = this.#pending.get(msg.id)
      if (!entry) return
      this.#pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(new CdpError(msg.error.message ?? 'CDP error', { code: msg.error.code, data: msg.error.data, method: entry.method }))
      } else {
        entry.resolve(msg.result ?? {})
      }
      return
    }

    if (msg.method) {
      for (const listener of [...this.#listeners]) {
        try {
          listener(msg)
        } catch {
          /* 监听器自己的异常不能拖垮连接 */
        }
      }
    }
  }

  #onClose(event) {
    this.#closed = true
    this.#closeInfo = { code: event?.code, reason: event?.reason }
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(new CdpError(`CDP 连接已关闭（code ${event?.code ?? '?'}）${entry.method ? `，命令 ${entry.method} 未完成` : ''}`))
    }
    this.#pending.clear()
  }

  /** 订阅所有事件；返回取消订阅函数。 */
  onEvent(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * 发一条 CDP 命令。
   * @param {string} method
   * @param {object} [params]
   * @param {{sessionId?: string, timeoutMs?: number}} [options]
   */
  send(method, params = {}, options = {}) {
    if (this.#closed) {
      throw new CdpError(`CDP 连接已关闭，命令 ${method} 无法执行（先调 edge_browser action=connect）`)
    }

    const id = this.#nextId++
    const payload = { id, method, params }
    if (options.sessionId) payload.sessionId = options.sessionId

    const timeoutMs = options.timeoutMs ?? 30_000
    const text = JSON.stringify(payload)
    this.#bytes += text.length

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new CdpError(`CDP 命令超时（${timeoutMs}ms）：${method}`, { method }))
      }, timeoutMs)
      timer.unref?.()

      this.#pending.set(id, { resolve, reject, method, timer })
      try {
        this.#ws.send(text)
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new CdpError(`CDP 发送失败：${method} — ${error.message}`, { method }))
      }
    })
  }

  /** 等一个事件（可选按 sessionId / 断言过滤）。 */
  waitForEvent(method, { sessionId, predicate, timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      let off = () => {}
      const timer = setTimeout(() => {
        off()
        reject(new CdpError(`等待事件超时（${timeoutMs}ms）：${method}`))
      }, timeoutMs)
      timer.unref?.()

      off = this.onEvent((msg) => {
        if (msg.method !== method) return
        if (sessionId && msg.sessionId !== sessionId) return
        if (predicate && !predicate(msg.params ?? {})) return
        clearTimeout(timer)
        off()
        resolve(msg.params ?? {})
      })
    })
  }

  async close() {
    if (this.#closed) return
    try {
      this.#ws.close()
    } catch {}
    // 给对端一点时间回 close 帧，超时就自己标记
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 500)
      timer.unref?.()
      const check = () => (this.#closed ? (clearTimeout(timer), resolve()) : setTimeout(check, 25))
      check()
    })
    this.#closed = true
  }
}
