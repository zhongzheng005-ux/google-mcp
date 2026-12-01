/**
 * 浏览器 + 页面会话管理。
 *
 * 设计取舍：
 *   - **一条 WebSocket 连到 browser 端点**，所有页面用扁平会话（flatten session）复用这条连接。
 *     不给每个页面开一条连接——那样标签页一多就会累积一堆 socket，且 Target 事件不好共享。
 *   - **页面会话是长生命周期缓存**：Network / Log / Runtime 的域一旦 enable，事件缓冲区就留在
 *     PageSession 里。这样 agent 点了一下再问「刚才发了什么请求」还能答上来。
 *   - **只杀自己拉起来的浏览器进程**（startedByUs）。
 */

import { CdpClient, CdpError } from './cdp.js'
import { DEFAULT_HOST, DEFAULT_PORT, findEdgeExecutable, killEdgeTree, launchEdge, probeEndpoint, waitForEndpoint, defaultUserDataDir } from './env.js'

const PAGE_TARGET_TYPES = new Set(['page', 'webview'])

export class TabSession {
  /** @param {CdpBrowser} browser @param {string} targetId @param {string} sessionId @param {object} info */
  constructor(browser, targetId, sessionId, info = {}) {
    this.browser = browser
    this.targetId = targetId
    this.sessionId = sessionId
    this.info = info
    this.enabled = new Set()
    this.console = []
    this.network = []
    this.listeners = []
    this.pendingRequests = new Map()
    this.byRequestId = new Map()
    this.detached = false
    /** Fetch 拦截规则（network_mock 用） */
    this.mocks = []
    this.mockHitCount = 0
  }

  /** 带会话 id 发命令。 */
  send(method, params = {}, options = {}) {
    if (this.detached) throw new CdpError(`标签页已关闭，${method} 无法执行`)
    return this.browser.client.send(method, params, { ...options, sessionId: this.sessionId })
  }

  /** 幂等地 enable 一个域。 */
  async ensure(domain) {
    if (this.enabled.has(domain)) return
    if (domain === 'Network') {
      await this.send('Network.enable', { maxTotalBufferSize: 50 * 1024 * 1024, maxResourceBufferSize: 10 * 1024 * 1024 })
    } else if (domain === 'Page') {
      await this.send('Page.enable')
    } else if (domain === 'Runtime') {
      await this.send('Runtime.enable')
    } else if (domain === 'Log') {
      await this.send('Log.enable')
    } else if (domain === 'DOM') {
      await this.send('DOM.enable')
    } else {
      await this.send(`${domain}.enable`)
    }
    this.enabled.add(domain)
  }

  /**
   * 一口气把常用的几个域 enable 掉（幂等）。
   * 为什么要在 attach 时预热：Network/Log/Runtime 的事件只从 enable 那一刻开始推，
   * 等到第一次 edge_read 才 enable 的话，「先开标签 → 再查刚才发了什么请求」就什么都查不到。
   */
  async enableDomains(domains = ['Page', 'Runtime', 'Log', 'Network']) {
    await Promise.all(
      domains.map((domain) =>
        this.ensure(domain).catch((error) => {
          if (process.env.EDGE_MCP_DEBUG) console.error(`[edge-mcp] enable ${domain} 失败：${error.message}`)
        }),
      ),
    )
    return this
  }

  record(event) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {}
    }
    if (event.kind === 'console') {
      this.console.push(event)
      if (this.console.length > 500) this.console.splice(0, this.console.length - 500)
      return
    }
    if (event.kind === 'network-request') {
      this.network.push(event)
      if (this.network.length > 1000) this.network.splice(0, this.network.length - 1000)
      return
    }
    if (event.kind === 'navigation') {
      // 换页之后旧的请求记录意义不大，但保留最近 200 条便于比较
      if (process.env.EDGE_KEEP_NETWORK_ON_NAV !== '1') {
        this.network.splice(0, Math.max(0, this.network.length - 200))
      }
      this.pendingRequests.clear()
      this.byRequestId.clear()
      this.network.push(event)
    }
  }

  onEvent(listener) {
    this.listeners.push(listener)
    return () => {
      const i = this.listeners.indexOf(listener)
      if (i >= 0) this.listeners.splice(i, 1)
    }
  }
}

export class CdpBrowser {
  constructor(options = {}) {
    this.options = options
    this.client = null
    this.info = null
    this.startedByUs = false
    this.launchedPid = null
    this.userDataDir = null
    this.sessions = new Map() // targetId -> TabSession
    this.sessionIdIndex = new Map() // sessionId -> TabSession
    this.activeTargetId = null
  }

  get connected() {
    return Boolean(this.client && !this.client.closed)
  }

  get host() {
    return this.options.host ?? DEFAULT_HOST
  }

  get port() {
    return this.options.port ?? DEFAULT_PORT
  }

  status() {
    const tabs = [...this.sessions.values()].filter((s) => !s.detached)
    return {
      connected: this.connected,
      endpoint: this.info ? `${this.info.host}:${this.info.port}` : null,
      browser: this.info?.browser ?? null,
      protocol: this.info?.protocolVersion ?? null,
      host: this.host,
      port: this.port,
      tabs: tabs.length,
      activeTab: tabs.find((s) => s.targetId === this.activeTargetId)?.info?.id ?? null,
      startedByUs: this.startedByUs,
      pid: this.launchedPid,
      userDataDir: this.userDataDir,
    }
  }

  /** 连一个已经跑着的 DevTools 端点。 */
  async connect({ host = this.host, port = this.port, timeoutMs = 10_000 } = {}) {
    const info = await probeEndpoint({ host, port, timeoutMs: 2000 })
    if (!info?.webSocketDebuggerUrl) {
      throw new Error(
        `连不上 ${host}:${port} 的 DevTools 端点${info ? '（缺 webSocketDebuggerUrl）' : ''}。` +
          'Edge 默认不开远程调试：用 edge_browser(action="launch") 让本服务自己拉一个，' +
          '或者手工带 --remote-debugging-port 启动 Edge。',
      )
    }
    // 记住真正连上的 host/port：后面的 /json/list、重新探测都得用实际值，而不是构造时的默认值
    this.options.host = host
    this.options.port = port
    await this.#attachClient(info)
    return this.status()
  }

  /** 自己拉一个 Edge 再连。 */
  async launch({
    exe,
    host = this.host,
    port = this.port,
    headless = false,
    userDataDir,
    profileDirectory = process.env.EDGE_PROFILE_DIRECTORY || undefined,
    startUrl,
    extraArgs = [],
    timeoutMs = 30_000,
  } = {}) {
    // 端口上已经有东西在跑，直接连（避免起两个实例）——除非显式要求 headless 不一致
    const existing = await probeEndpoint({ host, port })
    if (existing?.webSocketDebuggerUrl) {
      await this.#attachClient(existing)
      return { ...this.status(), reused: true, note: `${host}:${port} 上已有 Edge，直接复用了` }
    }

    const resolvedExe = findEdgeExecutable(exe)
    const launched = launchEdge({ exe: resolvedExe, port, userDataDir, profileDirectory, headless, startUrl, extraArgs })
    this.startedByUs = true
    this.launchedPid = launched.pid
    this.userDataDir = launched.userDataDir
    this.launchArgs = launched.args

    const info = await waitForEndpoint({ host, port, timeoutMs })
    await this.#attachClient(info)
    return { ...this.status(), reused: false, exe: resolvedExe, args: launched.args }
  }

  async #attachClient(endpointInfo) {
    await this.disconnect()
    this.client = new CdpClient(endpointInfo.webSocketDebuggerUrl, { connectTimeoutMs: 10_000 })
    await this.client.connect()
    this.client.onEvent((msg) => this.#dispatch(msg))
    this.info = endpointInfo
    this.sessions.clear()
    this.sessionIdIndex.clear()
    this.activeTargetId = null
  }

  #dispatch(msg) {
    const session = msg.sessionId ? this.sessionIdIndex.get(msg.sessionId) : null

    if (msg.method === 'Target.detachedFromTarget') {
      const target = msg.params?.sessionId ? this.sessionIdIndex.get(msg.params.sessionId) : null
      if (target) {
        target.detached = true
        this.sessions.delete(target.targetId)
        this.sessionIdIndex.delete(target.sessionId)
        if (this.activeTargetId === target.targetId) this.activeTargetId = null
      }
      return
    }
    if (msg.method === 'Target.targetDestroyed') {
      const target = this.sessions.get(msg.params?.targetId)
      if (target) {
        target.detached = true
        this.sessions.delete(target.targetId)
        this.sessionIdIndex.delete(target.sessionId)
        if (this.activeTargetId === target.targetId) this.activeTargetId = null
      }
      return
    }
    if (msg.method === 'Target.targetInfoChanged' && msg.params?.targetInfo) {
      const target = this.sessions.get(msg.params.targetInfo.targetId)
      if (target) target.info = { ...target.info, ...target.info?.raw, raw: msg.params.targetInfo }
      return
    }

    if (!session) return
    const params = msg.params ?? {}

    // 原始事件也过一遍：edge_listen 和 Fetch 改写（network_mock）都靠这一条通道
    session.record({ kind: 'raw', method: msg.method, params, at: new Date().toISOString() })

    switch (msg.method) {
      case 'Runtime.consoleAPICalled':
        session.record({
          kind: 'console',
          level: params.type,
          at: new Date().toISOString(),
          text: (params.args ?? []).map(describeRemoteObject).join(' '),
        })
        break
      case 'Runtime.exceptionThrown':
        session.record({
          kind: 'console',
          level: 'exception',
          at: new Date().toISOString(),
          text: params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'unknown exception',
        })
        break
      case 'Log.entryAdded':
        session.record({
          kind: 'console',
          level: params.entry?.level ?? 'log',
          at: new Date().toISOString(),
          source: params.entry?.source,
          text: params.entry?.text ?? '',
        })
        break
      case 'Network.requestWillBeSent': {
        const entry = {
          kind: 'network-request',
          requestId: params.requestId,
          at: new Date().toISOString(),
          method: params.request?.method,
          url: params.request?.url,
          type: params.type,
          headers: params.request?.headers ?? {},
          postData: params.request?.postData,
          initiator: params.initiator?.url ?? params.initiator?.type,
        }
        session.pendingRequests.set(params.requestId, entry)
        session.record(entry)
        break
      }
      case 'Network.responseReceived': {
        const entry = session.pendingRequests.get(params.requestId)
        if (entry) {
          entry.status = params.response?.status
          entry.statusText = params.response?.statusText
          entry.mimeType = params.response?.mimeType
          entry.responseHeaders = params.response?.headers ?? {}
          entry.fromCache = params.response?.fromDiskCache || params.response?.fromServiceWorker || false
          entry.remoteAddress = params.response?.remoteIPAddress
        }
        session.byRequestId.set(params.requestId, {
          ...(entry ?? { requestId: params.requestId, url: params.response?.url }),
          status: params.response?.status,
        })
        break
      }
      case 'Network.loadingFinished': {
        const entry = session.pendingRequests.get(params.requestId)
        if (entry) {
          entry.encodedDataLength = params.encodedDataLength
          entry.done = true
        }
        break
      }
      case 'Network.loadingFailed':
        session.record({
          kind: 'network-failed',
          requestId: params.requestId,
          at: new Date().toISOString(),
          errorText: params.errorText,
          blockedReason: params.blockedReason,
          url: session.pendingRequests.get(params.requestId)?.url,
        })
        break
      case 'Page.frameNavigated':
        if (!params.frame?.parentId) {
          session.record({
            kind: 'navigation',
            at: new Date().toISOString(),
            url: params.frame?.url,
            loaderId: params.frame?.loaderId,
          })
        }
        break
      case 'Page.javascriptDialogOpening':
        session.dialog = params
        session.record({ kind: 'dialog', at: new Date().toISOString(), type: params.type, message: params.message })
        break
      case 'Page.javascriptDialogClosed':
        session.dialog = null
        break
      default:
        break
    }
  }

  /** 列出所有页面标签（走 HTTP /json/list 拿 favicon 等信息）。 */
  async listTabs() {
    this.#assertConnected()
    const res = await fetch(`http://${this.host}:${this.port}/json/list`)
    if (!res.ok) throw new Error(`GET /json/list 失败：HTTP ${res.status}`)
    const list = await res.json()
    return list
      .filter((item) => PAGE_TARGET_TYPES.has(item.type))
      .map((item) => ({
        id: item.id,
        title: item.title,
        url: item.url,
        type: item.type,
        attached: Boolean(item.webSocketDebuggerUrl),
        active: item.id === this.activeTargetId,
        favicon: item.faviconUrl,
      }))
  }

  /** 打开新标签并附着。 */
  async newTab(url = 'about:blank') {
    this.#assertConnected()
    const { targetId } = await this.client.send('Target.createTarget', { url })
    const session = await this.attach(targetId)
    this.activeTargetId = targetId
    return session
  }

  /** 附着到某个 targetId（幂等）。 */
  async attach(targetId) {
    this.#assertConnected()
    const cached = this.sessions.get(targetId)
    if (cached && !cached.detached) {
      this.activeTargetId = targetId
      return cached
    }

    const { sessionId } = await this.client.send('Target.attachToTarget', { targetId, flatten: true })
    const targets = await this.client.send('Target.getTargets')
    const info = (targets.targetInfos ?? []).find((t) => t.targetId === targetId) ?? { targetId }
    const session = new TabSession(this, targetId, sessionId, {
      id: targetId,
      title: info.title,
      url: info.url,
      type: info.type,
      raw: info,
    })
    this.sessions.set(targetId, session)
    this.sessionIdIndex.set(sessionId, session)
    this.activeTargetId = targetId
    // 预热：不 await，别让 edge_tabs 慢下来；后续工具自己的 ensure() 会保证真的可用
    session.enableDomains().catch(() => {})
    return session
  }

  /**
   * 解析「要操作哪个标签」：
   *   targetId 精确指定 > tab_id(CDP targetId) > tab_index(0 起) > 当前活动标签 > 唯一标签 > 新开一个
   */
  async resolveTab({ targetId, tabId, tabIndex } = {}) {
    this.#assertConnected()
    const wanted = targetId ?? tabId
    if (wanted) {
      const cached = this.sessions.get(wanted)
      if (cached && !cached.detached) {
        this.activeTargetId = wanted
        return cached
      }
      return this.attach(wanted)
    }

    const targets = (await this.client.send('Target.getTargets')).targetInfos ?? []
    const pages = targets.filter((t) => PAGE_TARGET_TYPES.has(t.type))

    if (tabIndex !== undefined && tabIndex !== null) {
      const target = pages[tabIndex]
      if (!target) throw new Error(`tab_index=${tabIndex} 越界（当前 ${pages.length} 个标签）`)
      return this.attach(target.targetId)
    }

    if (this.activeTargetId) {
      const cached = this.sessions.get(this.activeTargetId)
      if (cached && !cached.detached) return cached
      const stillThere = pages.some((t) => t.targetId === this.activeTargetId)
      if (stillThere) return this.attach(this.activeTargetId)
      this.activeTargetId = null
    }

    if (pages.length === 1) return this.attach(pages[0].targetId)
    if (pages.length === 0) return this.newTab(process.env.EDGE_START_URL ?? 'about:blank')

    // 多个标签但没有活动标签：挑第一个 http(s) 的，否则第一个
    const pick = pages.find((t) => /^https?:/i.test(t.url ?? '')) ?? pages[0]
    return this.attach(pick.targetId)
  }

  /** 激活标签（让窗口切到它）。 */
  async activateTab(targetId) {
    await this.client.send('Target.activateTarget', { targetId })
    this.activeTargetId = targetId
  }

  async closeTab(targetId) {
    const session = this.sessions.get(targetId)
    if (session) {
      session.detached = true
      this.sessions.delete(targetId)
      this.sessionIdIndex.delete(session.sessionId)
      if (this.activeTargetId === targetId) this.activeTargetId = null
    }
    await this.client.send('Target.closeTarget', { targetId })
  }

  /** 断开（不杀浏览器）。 */
  async disconnect({ kill = false } = {}) {
    if (kill && this.startedByUs && this.launchedPid) {
      killEdgeTree(this.launchedPid)
      this.startedByUs = false
      this.launchedPid = null
    }
    if (this.client) {
      await this.client.close()
    }
    this.client = null
    this.info = null
    this.sessions.clear()
    this.sessionIdIndex.clear()
    this.activeTargetId = null
  }

  /** 断开并按需杀掉自己拉起来的实例。 */
  async quit() {
    const owned = this.startedByUs
    await this.disconnect({ kill: owned })
    return { killed: owned, userDataDir: this.userDataDir }
  }

  #assertConnected() {
    if (!this.connected) {
      throw new Error('还没连上 Edge。先调 edge_browser(op="connect") 复用已开的实例，或 op="launch" 让本服务拉一个。')
    }
  }
}

/** 把 RemoteObject 压成一行文本（console 日志用）。 */
export function describeRemoteObject(obj) {
  if (!obj) return ''
  if (obj.type === 'string') return obj.value
  if ('value' in obj) {
    try {
      return typeof obj.value === 'string' ? obj.value : JSON.stringify(obj.value)
    } catch {
      return String(obj.value)
    }
  }
  if (obj.type === 'undefined') return 'undefined'
  if (obj.subtype === 'null') return 'null'
  return obj.description ?? obj.className ?? obj.type ?? ''
}
