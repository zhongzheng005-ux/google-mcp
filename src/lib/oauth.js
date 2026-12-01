/**
 * OAuth2 授权码流程（桌面应用 loopback + PKCE）。
 *
 * 为什么用 loopback 而不是 OOB：Google 2022 起已废弃 OOB（urn:ietf:wg:oauth:2.0:oob），
 * 新客户端必须用 loopback redirect。桌面应用类型的凭据允许 http://127.0.0.1:<任意端口>，
 * 所以这里每次随机取一个空闲端口，回调交给本地临时 HTTP 服务器接住 code。
 *
 * 安全要点：
 *   - state 随机且校验，防 CSRF；
 *   - PKCE S256（code_verifier 32 字节随机，code_challenge = base64url(sha256(verifier))）；
 *   - token.json 只写 0600，且永不进日志；
 *   - 刷新只用 refresh_token，不保存密码。
 */

import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { exec } from 'node:child_process'
import { URL } from 'node:url'

const TOKEN_EXPIRY_SKEW_MS = 60_000

function b64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomToken(bytes = 32) {
  return b64url(crypto.randomBytes(bytes))
}

/** 从 URL 查询串里取一个参数（Node 的 URL 已做解码）。 */
function param(url, name) {
  return url.searchParams.get(name) ?? undefined
}

/** 找空闲端口：listen(0) 让 OS 分配。 */
function listenEphemeral(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(0, host, () => {
      server.off('error', onError)
      resolve(server.address().port)
    })
  })
}

/**
 * 打开系统浏览器到 authUrl。失败不致命：打印 URL 让用户自己粘。
 * ---------- Windows 专用的静默启动方式 ----------
 * cmd /c start "" "<url>"   —— 用空标题避免把 url 当窗口标题。
 * 其他平台 xdg-open / open。全部 stdio: 'ignore'，不阻塞也不污染 stdout（stdout 是 MCP 消息通道）。
 */
function openBrowser(url) {
  // URL 已用双引号包住，cmd.exe 里引号内的 & 不会被当成命令分隔符，不要额外插 ^（会把 ^ 带进 URL）。
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`
  exec(cmd, { shell: true, stdio: 'ignore', windowsHide: true, timeout: 10_000 }, () => {})
}

/**
 * 读本地 token 文件。文件不存在或损坏都当作「未授权」，不抛。
 */
export function readTokenFile(tokenPath) {
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
    if (!data || typeof data !== 'object' || !data.access_token && !data.refresh_token) return null
    return data
  } catch {
    return null
  }
}

/** 原子写 token 文件并设 0600（Windows 上 chmod 尽力而为）。 */
export function writeTokenFile(tokenPath, token) {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true })
  const tmp = `${tokenPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(token, null, 2), { mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch { /* Windows: best effort */ }
  fs.renameSync(tmp, tokenPath)
}

export function createOAuth(config, { openBrowserFn = openBrowser, fetchFn = fetch } = {}) {
  if (!config.clientId || !config.clientSecret) {
    throw new Error('缺 client id / client secret（google_status 会告诉你在哪配）')
  }

  /** 读取当前 token（每次调用都从磁盘读，保证刷新后立即可见）。 */
  function currentToken() {
    return readTokenFile(config.tokenPath)
  }

  /** token 是否过期（留 60 秒缓冲）。没有过期时间就当作有效。 */
  function isExpired(token) {
    if (!token) return true
    if (!token.expiry_date && !token.expires_in) return false
    const expiry = token.expiry_date ?? Date.now() + Number(token.expires_in) * 1000
    return Date.now() + TOKEN_EXPIRY_SKEW_MS >= expiry
  }

  /** 拿 refresh_token 换新 access_token，成功后落盘。 */
  async function refresh() {
    const token = currentToken()
    if (!token?.refresh_token) throw new Error('没有 refresh_token，需要重新授权（google_auth）')
    const res = await fetchFn(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: token.refresh_token,
        grant_type: 'refresh_token',
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`刷新 token 失败（${res.status}）：${data.error ?? data.error_description ?? ''}`)
    const merged = {
      ...token,
      access_token: data.access_token ?? token.access_token,
      expires_in: data.expires_in,
      expiry_date: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      refresh_token: data.refresh_token ?? token.refresh_token,
      scope: data.scope ?? token.scope,
      token_type: data.token_type ?? token.token_type,
    }
    writeTokenFile(config.tokenPath, merged)
    return merged
  }

  /** 返回一个可用的 access_token：没过期直接用，过期则刷新。 */
  async function getAccessToken() {
    let token = currentToken()
    if (!token) throw new Error('尚未授权：请先调用 google_auth 完成一次登录')
    if (isExpired(token)) token = await refresh()
    return token.access_token
  }

  /** 用授权码换 token 并落盘。 */
  async function exchangeCode(code, verifier, redirectUri) {
    const res = await fetchFn(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`换取 token 失败（${res.status}）：${data.error ?? data.error_description ?? ''}`)
    const token = {
      ...data,
      expiry_date: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      obtained_at: Date.now(),
    }
    writeTokenFile(config.tokenPath, token)
    return token
  }

  /**
   * 跑一次完整授权：起本地回调服务器 → 打开浏览器 → 等 code → 换 token。
   * @param {{timeoutMs?: number, manualCode?: string}} [opts]
   *   manualCode: 万一自动回调收不到（比如无 GUI 的机器），用户可把浏览器地址栏里的
   *   `?code=...` 整段粘进来，这里同样能换 token。
   */
  async function authorize({ timeoutMs = 180_000, manualCode } = {}) {
    const verifier = randomToken(32)
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
    const state = randomToken(16)

    // 手动模式：不用起服务器，redirect_uri 仍必须是注册的 loopback 地址。
    if (manualCode) {
      const redirectUri = 'http://127.0.0.1:1/callback'
      const code = extractCode(manualCode)
      if (!code) throw new Error('没在输入里找到 code= 参数')
      return summarizeToken(await exchangeCode(code, verifier, redirectUri))
    }

    const server = http.createServer()
    const port = await listenEphemeral(server)
    const redirectUri = `http://127.0.0.1:${port}/callback`

    const authUrl = new URL(config.authUrl)
    authUrl.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: config.scopes.join(' '),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
    }).toString()

    const result = new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { server.close() } catch { /* ignore */ }
        fn(value)
      }
      const timer = setTimeout(
        () => finish(reject, new Error(`授权超时（${timeoutMs}ms）。可改用 manualCode 手动粘贴 code。`)),
        timeoutMs,
      )

      server.on('request', async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
          const gotState = param(url, 'state')
          const code = param(url, 'code')
          if (gotState !== state) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('state 不匹配，已拒绝（防 CSRF）')
            finish(reject, new Error('授权回调 state 不匹配'))
            return
          }
          if (param(url, 'error')) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end(`授权被拒绝：${param(url, 'error')}`)
            finish(reject, new Error(`授权被拒绝：${param(url, 'error')}`))
            return
          }
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('回调里没有 code')
            finish(reject, new Error('回调里没有 code'))
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<h2>授权成功，可以回到 DSH 了。</h2><p>This window can be closed.</p>')
          try {
            const token = await exchangeCode(code, verifier, redirectUri)
            finish(resolve, summarizeToken(token))
          } catch (err) {
            finish(reject, err)
          }
        } catch (err) {
          finish(reject, err)
        }
      })
    })

    openBrowserFn(authUrl.toString())
    return { ...(await result), authUrl: authUrl.toString(), redirectUri }
  }

  /** 撤销 token：让授权失效（本地 token 文件也删掉）。 */
  async function revoke() {
    const token = currentToken()
    if (!token) return { revoked: false, message: '本地没有 token' }
    const target = token.refresh_token ?? token.access_token
    try {
      const res = await fetchFn(config.revokeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: target, client_id: config.clientId, client_secret: config.clientSecret }),
      })
      const ok = res.ok
      try { fs.unlinkSync(config.tokenPath) } catch { /* ignore */ }
      return { revoked: ok, message: ok ? '已撤销并删除本地 token' : '撤销请求失败，但本地 token 已删除', status: res.status }
    } catch (err) {
      try { fs.unlinkSync(config.tokenPath) } catch { /* ignore */ }
      return { revoked: false, message: `撤销请求失败（${err.message}），但本地 token 已删除` }
    }
  }

  return { currentToken, getAccessToken, refresh, authorize, revoke }
}

/** 从整段 URL / code 字符串里抠出 code= 的值。 */
export function extractCode(input) {
  if (!input || typeof input !== 'string') return null
  try {
    const url = new URL(input)
    return url.searchParams.get('code')
  } catch {
    const m = /[?&]code=([^&\s]+)/.exec(input)
    return m ? decodeURIComponent(m[1]) : null
  }
}

/** 对外只报安全的 token 摘要，永不回传 access_token / refresh_token。 */
function summarizeToken(token) {
  return {
    authorized: true,
    obtainedAt: token.obtained_at ? new Date(token.obtained_at).toISOString() : null,
    expiresAt: token.expiry_date ? new Date(token.expiry_date).toISOString() : null,
    scopes: token.scope ? String(token.scope).split(/\s+/).filter(Boolean) : [],
    hasRefreshToken: Boolean(token.refresh_token),
    tokenPath: undefined, // 由调用方填
  }
}
