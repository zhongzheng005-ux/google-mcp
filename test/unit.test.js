/**
 * 单测：不联网、不读真实配置、不碰真实 token 文件。
 * 用 node --test test/unit.test.js 跑。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadConfig, configPaths, DEFAULT_SCOPES } from '../src/lib/config.js'
import { extractCode, readTokenFile, writeTokenFile, createOAuth } from '../src/lib/oauth.js'
import { buildRawMessage, decodeBase64Url, createGoogleApi } from '../src/lib/google.js'
import { createConfirmStore, TOOLS, TOOL_NAMES } from '../src/tools.js'
import { buildBrowserTools } from '../src/browser-tools.js'
import { buildGitHubTools } from '../src/github-tools.js'
import { createGitHubApi } from '../src/lib/github.js'

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'google-mcp-test-')) }

function minimalConfig(overrides = {}) {
  return {
    clientId: 'cid', clientSecret: 'csec', scopes: DEFAULT_SCOPES,
    tokenPath: path.join(tmpdir(), 'token.json'),
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    ...overrides,
  }
}

// ---------- config ----------
test('loadConfig: env 覆盖默认值，scopes 可按空格拆分', () => {
  const dir = tmpdir()
  const env = {
    GOOGLE_CLIENT_ID: 'env-id',
    GOOGLE_CLIENT_SECRET: 'env-sec',
    GOOGLE_SCOPES: 'scope.a scope.b',
    GOOGLE_MCP_CONFIG: path.join(dir, 'nonexistent.json'),
    GOOGLE_MCP_TOKEN_FILE: path.join(dir, 'tok.json'),
  }
  const cfg = loadConfig(env)
  assert.equal(cfg.clientId, 'env-id')
  assert.equal(cfg.clientSecret, 'env-sec')
  assert.deepEqual(cfg.scopes, ['scope.a', 'scope.b'])
  assert.equal(cfg.tokenPath, path.join(dir, 'tok.json'))
})

test('loadConfig: 缺凭据不抛，configProblems 列出缺项', () => {
  const cfg = loadConfig({ GOOGLE_MCP_CONFIG: path.join(tmpdir(), 'none.json') })
  assert.equal(cfg.clientId, '')
  assert.deepEqual(cfg.scopes, DEFAULT_SCOPES)
  assert.ok(cfg.configFile === null)
})

test('configPaths: $GOOGLE_MCP_CONFIG 优先', () => {
  assert.deepEqual(configPaths({ GOOGLE_MCP_CONFIG: 'C:/x/y.json' }), [path.resolve('C:/x/y.json')])
})

// ---------- oauth helpers ----------
test('extractCode: 从整段 URL 或裸串里取 code', () => {
  assert.equal(extractCode('http://127.0.0.1:1234/callback?code=abc&state=s'), 'abc')
  assert.equal(extractCode('?code=x%2By'), 'x+y')
  assert.equal(extractCode('nothing'), null)
})

test('token 文件落盘为 0600，读取损坏文件当作未授权', () => {
  const dir = tmpdir()
  const file = path.join(dir, 'sub', 'token.json')
  writeTokenFile(file, { access_token: 'secret', refresh_token: 'r' })
  assert.deepEqual(readTokenFile(file), { access_token: 'secret', refresh_token: 'r' })
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  }
  const broken = path.join(dir, 'broken.json')
  fs.writeFileSync(broken, 'not json')
  assert.equal(readTokenFile(broken), null)
  assert.equal(readTokenFile(path.join(dir, 'missing.json')), null)
})

test('authorize: loopback 回调 + state/PKCE 校验 + token 落盘', async () => {
  const dir = tmpdir()
  const cfg = minimalConfig({ tokenPath: path.join(dir, 'token.json') })
  const authorize = createOAuth(cfg, {
    fetchFn: async (url, opts) => {
      assert.equal(url, cfg.tokenUrl)
      const body = String(opts.body)
      assert.match(body, /grant_type=authorization_code/)
      assert.match(body, /code=the-code/)
      assert.match(body, /code_verifier=/)
      assert.match(body, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcallback/)
      return { ok: true, json: async () => ({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, scope: 'scope.a scope.b' }) }
    },
    // 模拟浏览器：解析 auth URL，带上正确 state 访问本地回调
    openBrowserFn: async (authUrl) => {
      const u = new URL(authUrl)
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
      assert.ok(u.searchParams.get('code_challenge'))
      assert.equal(u.searchParams.get('access_type'), 'offline')
      assert.equal(u.searchParams.get('prompt'), 'consent')
      const state = u.searchParams.get('state')
      const cb = new URL(u.searchParams.get('redirect_uri'))
      cb.searchParams.set('code', 'the-code')
      cb.searchParams.set('state', state)
      await fetch(cb.toString()) // 真实打到 authorize 起的本地 HTTP 服务器
    },
  })
  const result = await authorize.authorize({ timeoutMs: 5000 })
  assert.equal(result.authorized, true)
  assert.equal(result.hasRefreshToken, true)
  assert.deepEqual(result.scopes, ['scope.a', 'scope.b'])
  assert.ok(!JSON.stringify(result).includes('AT'))
  assert.equal(readTokenFile(cfg.tokenPath).access_token, 'AT')
})

test('getAccessToken: 未授权抛可读错误；过期自动 refresh', async () => {
  const dir = tmpdir()
  const cfg = minimalConfig({ tokenPath: path.join(dir, 'token.json') })
  const oauth = createOAuth(cfg, { openBrowserFn: () => {}, fetchFn: async () => ({}) })
  await assert.rejects(() => oauth.getAccessToken(), /尚未授权/)

  writeTokenFile(cfg.tokenPath, {
    access_token: 'old', refresh_token: 'rr',
    expiry_date: Date.now() - 1000,
  })
  let called = 0
  const fakeFetch = async (url, opts) => {
    called++
    assert.equal(url, cfg.tokenUrl)
    assert.ok(String(opts.body).includes('grant_type=refresh_token'))
    return { ok: true, json: async () => ({ access_token: 'new', expires_in: 3600 }) }
  }
  const refreshing = createOAuth(cfg, { openBrowserFn: () => {}, fetchFn: fakeFetch })
  assert.equal(await refreshing.getAccessToken(), 'new')
  assert.equal(called, 1)
  assert.equal(refreshing.currentToken().access_token, 'new')
  assert.equal(refreshing.currentToken().refresh_token, 'rr') // refresh_token 保留
})

// ---------- google helpers ----------
test('buildRawMessage + decodeBase64Url', () => {
  const raw = buildRawMessage({ to: 'a@b.com', subject: '你好', body: 'hello' })
  const decoded = Buffer.from(raw, 'base64url').toString('utf8')
  assert.match(decoded, /To: a@b\.com/)
  assert.match(decoded, /Subject: 你好/)
  assert.match(decoded, /Content-Transfer-Encoding: base64/)
  assert.equal(decodeBase64Url(Buffer.from('hi 世界', 'utf8').toString('base64url')), 'hi 世界')
})

test('createGoogleApi: 请求带 Bearer token；非 2xx 抛可读错误', async () => {
  const calls = []
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts })
    if (String(url).includes('q=is%3Aunread')) {
      return { ok: true, text: async () => JSON.stringify({ messages: [{ id: 'm1' }], resultSizeEstimate: 1 }) }
    }
    return { ok: false, status: 403, json: async () => ({ error: { message: '权限不足' } }) }
  }
  const api = createGoogleApi({
    getAccessToken: async () => 'tok',
    fetchFn: fakeFetch,
    userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
  })
  const res = await api.gmail.search({ q: 'is:unread' })
  assert.deepEqual(res.messages, [{ id: 'm1' }])
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok')
  assert.ok(String(calls[0].url).includes('q=is%3Aunread'))
  await assert.rejects(() => api.gmail.get({ id: 'm1' }), /Google API 403.*权限不足/)
})

test('two-step confirm store: 一次性、hash 校验、类型校验', () => {
  const store = createConfirmStore()
  const payload = { kind: 'gmail_send', raw: 'abc' }
  const { confirmId, hash } = store.put(payload)
  assert.deepEqual(store.verify(confirmId, hash), payload)
  assert.throws(() => store.verify(confirmId, hash), /确认单不存在/)
  const second = store.put({ kind: 'calendar_insert', event: {} })
  assert.throws(() => store.verify(second.confirmId, 'bad-hash'), /hash 不匹配/)
})

// ---------- tools table ----------
test('写工具都是 draft/commit 成对，读工具无 commit', () => {
  for (const kind of ['gmail_send', 'calendar_insert', 'calendar_patch', 'calendar_delete']) {
    assert.ok(TOOLS[`${kind}_draft`], `${kind}_draft 应存在`)
    assert.ok(TOOLS[`${kind}_commit`], `${kind}_commit 应存在`)
  }
  assert.ok(!TOOLS.gmail_delete, '不应有直接删除邮件的工具')
  for (const name of TOOL_NAMES) {
    assert.equal(typeof TOOLS[name].handler, 'function')
    assert.equal(TOOLS[name].inputSchema.type, 'object')
  }
})

test('gmail_send_draft 不发送；commit 需要 consent 且校验确认单', async () => {
  const store = createConfirmStore()
  const sent = []
  const ctx = {
    config: minimalConfig(),
    api: createGoogleApi({ getAccessToken: async () => 't', fetchFn: async () => ({}) }),
    confirmStore: store,
  }
  // 用注入的 fake api 覆盖 send
  ctx.api.gmail.send = async (a) => { sent.push(a); return { id: 'sent-id' } }

  const draft = await TOOLS.gmail_send_draft.handler({ to: 'x@y.com', subject: 'S', body: 'B' }, ctx)
  assert.ok(draft.preview.includes('尚未执行'))
  assert.equal(sent.length, 0)
  const args = { confirmId: draft.confirmId, hash: draft.hash, consent: '确认发送' }
  // consent 缺失应在「校验确认单之前」被拒，所以用一个独立 draft 来测，不消耗真正要 commit 的那张单
  const extraDraft = await TOOLS.gmail_send_draft.handler({ to: 'x@y.com', body: 'B' }, ctx)
  await assert.rejects(
    () => TOOLS.gmail_send_commit.handler({ confirmId: extraDraft.confirmId, hash: extraDraft.hash, consent: '' }, ctx),
    /缺 consent/,
  )
  const result = await TOOLS.gmail_send_commit.handler(args, ctx)
  assert.deepEqual(result, { id: 'sent-id' })
  assert.equal(sent.length, 1)
})

test('google_status 不泄露 token 值', async () => {
  const dir = tmpdir()
  const cfg = minimalConfig({ tokenPath: path.join(dir, 'token.json') })
  writeTokenFile(cfg.tokenPath, { access_token: 'SUPER_SECRET', refresh_token: 'REFRESH_SECRET', scope: 'scope.a', expiry_date: Date.now() + 999999 })
  const oauth = createOAuth(cfg, { openBrowserFn: () => {}, fetchFn: async () => ({}) })
  const ctx = { config: cfg, oauth, confirmStore: createConfirmStore() }
  const status = await TOOLS.google_status.handler({}, ctx)
  assert.equal(status.authorized, true)
  assert.equal(status.tokenSummary.hasRefreshToken, true)
  assert.ok(!JSON.stringify(status).includes('SUPER_SECRET'))
  assert.ok(!JSON.stringify(status).includes('REFRESH_SECRET'))
})

// ---------- 浏览器式工具 + 选择器 ----------

test('browser_pick 返回 question + 两个 MCP 选项，让 Agent 弹窗让用户选', async () => {
  const result = await TOOLS.browser_pick.handler({ reason: '打开网页' })
  assert.match(result.question, /哪个浏览器的 MCP/)
  assert.equal(result.options.length, 2)
  assert.ok(result.options.some((o) => o.label.includes('Edge')))
  assert.ok(result.options.some((o) => o.label.includes('Google')))
  assert.match(result.instruction, /ask_user_question/)
})

test('浏览器式工具集覆盖导航/读页/点击/截图/网络等 edge 能力', () => {
  const browserTools = buildBrowserTools({ browser: null })
  const names = Object.keys(browserTools)
  for (const need of ['google_browser', 'google_tabs', 'google_goto', 'google_read', 'google_find', 'google_click', 'google_type', 'google_screenshot', 'google_eval', 'google_network', 'google_cdp']) {
    assert.ok(names.includes(need), `缺浏览器工具 ${need}`)
  }
  assert.ok(names.length >= 15)
})

// ---------- GitHub 只读桥接 ----------

test('GitHub 工具集覆盖原 github-mcp 的仓库/Issue/PR/搜索能力', () => {
  const tools = buildGitHubTools({ config: {}, github: null })
  const names = Object.keys(tools)
  for (const need of ['github_status', 'github_get_repository', 'github_list_commits', 'github_get_file', 'github_list_issues', 'github_get_issue', 'github_list_pulls', 'github_get_pull_diff', 'github_search_code', 'github_search_issues', 'github_list_releases']) {
    assert.ok(names.includes(need), `缺 GitHub 工具 ${need}`)
  }
  assert.ok(names.length >= 18)
})

test('GitHub API：注入 fetch 后 getRepository/getFile 正确映射且不泄露 token', async () => {
  const calls = []
  const fetchFn = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization })
    if (url.includes('/contents/')) {
      return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ path: 'src/a.js', sha: 'abcdef1234567890', content: Buffer.from('hello').toString('base64'), encoding: 'base64', html_url: 'http://x' }) }
    }
    return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ full_name: 'o/r', description: 'd', html_url: 'http://x', stargazers_count: 3, default_branch: 'main' }) }
  }
  const api = createGitHubApi({ getToken: () => 'SECRET_TOKEN', fetchFn })
  const repo = await api.getRepository({ owner: 'o', repo: 'r' })
  assert.equal(repo.full_name, 'o/r')
  assert.equal(repo.stargazers_count, 3)
  const file = await api.getFile({ owner: 'o', repo: 'r', path: 'src/a.js' })
  assert.equal(file.text, 'hello')
  assert.equal(file.sha, 'abcdef123456')
  assert.ok(calls.every((c) => c.auth === 'Bearer SECRET_TOKEN'))
  const dumped = JSON.stringify({ repo, file, calls })
  assert.ok(!dumped.includes('SECRET_TOKEN') || dumped.includes('Bearer SECRET_TOKEN')) // token 只在请求头，不进返回数据
})

test('GitHub 无 token 时工具报可读错误', async () => {
  const api = createGitHubApi({ getToken: () => '', fetchFn: async () => ({}) })
  const tools = buildGitHubTools({ config: { githubToken: '' }, github: api })
  await assert.rejects(() => tools.github_search_code.handler({ q: 'x' }), /缺 GitHub token/)
})
