/**
 * 工具表：每个工具 { description, inputSchema, handler(args, ctx) }。
 * ctx = { config, problems, oauth, api, confirmStore }
 *
 * 安全约定（重点）：
 *   - 所有「读」工具（search/read/list/status）直接执行；
 *   - 所有「写」工具（发邮件、建/改/删日程）都必须两步：
 *       第 1 步 xxx_draft → 返回 confirmId + hash + 人类可读预览，什么都没做；
 *       第 2 步 xxx_commit → 带 confirmId + 用户原话 consent，校验 hash 后才真正请求 Google。
 *     模型必须把预览展示给用户、拿到明确同意再 commit。这和 notion-mcp 的 draft/commit 一致。
 */

import crypto from 'node:crypto'
import { configProblems } from './lib/config.js'
import { buildRawMessage } from './lib/google.js'
import { serverInfo } from './lib/version.js'

const MAX_CONFIRM_AGE_MS = 10 * 60_000

/** 两步确认的内存商店（重启即失效，符合最小暴露原则）。 */
export function createConfirmStore() {
  const store = new Map()
  return {
    put(payload) {
      const id = crypto.randomBytes(12).toString('hex')
      const canonical = JSON.stringify(payload)
      const hash = crypto.createHash('sha256').update(canonical).digest('hex')
      store.set(id, { payload, canonical, hash, createdAt: Date.now() })
      return { confirmId: id, hash }
    },
    verify(id, hash) {
      const entry = store.get(id)
      if (!entry) throw new Error(`确认单不存在或已过期（confirmId=${id}）。请重新 draft。`)
      if (Date.now() - entry.createdAt > MAX_CONFIRM_AGE_MS) {
        store.delete(id)
        throw new Error('确认单超过 10 分钟有效期，请重新 draft。')
      }
      if (entry.hash !== hash) throw new Error('确认单 hash 不匹配（内容被改过？）。请重新 draft。')
      store.delete(id) // 一次性：同一个确认单只能用一次
      return entry.payload
    },
  }
}

function requireReady(ctx) {
  const problems = configProblems(ctx.config)
  if (problems.length) throw new Error(`配置不完整：\n- ${problems.join('\n- ')}`)
}

function requireApi(ctx) {
  requireReady(ctx)
  return ctx.api
}

/** 人类可读的写操作预览。模型必须原样展示给用户。 */
function preview(kind, lines) {
  return [`【${kind} 待确认 · 尚未执行】`, ...lines, '', '确认后才会真正提交给 Google。'].join('\n')
}

function consentOf(args) {
  const c = args?.consent ?? args?.confirm ?? args?.confirmation
  if (!c || typeof c !== 'string' || !c.trim()) throw new Error('缺 consent（用户对预览说的「确认」原话）')
  return c.trim()
}

// ---------- 各工具的 inputSchema（JSON Schema draft-07 子集） ----------
const S = {
  browser_pick: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: '可选：本次要做的浏览器操作（如「打开 Gmail」「看某网页」）' },
    },
  },
  google_auth: {
    type: 'object',
    properties: {
      manualCode: { type: 'string', description: '可选：无 GUI 时，把浏览器地址栏含 ?code=... 的整段 URL 粘进来' },
      timeoutMs: { type: 'integer', description: '等待浏览器回调的毫秒数，默认 180000' },
    },
  },
  google_status: { type: 'object', properties: {} },
  google_revoke: {
    type: 'object',
    properties: {
      confirm: { type: 'string', description: '用户输入「确认撤销 Google 授权」表示同意撤销' },
    },
    required: ['confirm'],
  },
  gmail_search: {
    type: 'object',
    properties: {
      q: { type: 'string', description: 'Gmail 搜索语法，如 "from:boss@example.com is:unread after:2026/01/01"' },
      maxResults: { type: 'integer', description: '最多返回条数，1-100，默认 10' },
      pageToken: { type: 'string', description: '翻页 token' },
    },
  },
  gmail_read: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '邮件 id（来自 gmail_search）' },
      format: { type: 'string', enum: ['full', 'metadata', 'minimal'], description: '默认 full' },
    },
    required: ['id'],
  },
  gmail_send_draft: {
    type: 'object',
    properties: {
      to: { type: 'string', description: '收件人' },
      cc: { type: 'string' },
      bcc: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string', description: '纯文本正文' },
      from: { type: 'string', description: '可选：发件人邮箱（需已验证别名）' },
    },
    required: ['to', 'body'],
  },
  gmail_send_commit: {
    type: 'object',
    properties: {
      confirmId: { type: 'string' },
      hash: { type: 'string' },
      consent: { type: 'string', description: '用户对预览说的确认原话' },
    },
    required: ['confirmId', 'hash', 'consent'],
  },
  drive_search: {
    type: 'object',
    properties: {
      query: { type: 'string', description: "Drive q 语法，如 \"name contains '报告' and trashed = false\"" },
      pageSize: { type: 'integer', description: '1-100，默认 20' },
      pageToken: { type: 'string' },
    },
  },
  drive_read: {
    type: 'object',
    properties: {
      fileId: { type: 'string', description: '文件 id（来自 drive_search）' },
      mimeType: { type: 'string', description: '导出格式：text/plain（Docs 默认）或 text/csv（Sheets），默认 text/plain' },
    },
    required: ['fileId'],
  },
  calendar_list: {
    type: 'object',
    properties: { maxResults: { type: 'integer' }, pageToken: { type: 'string' } },
  },
  calendar_events: {
    type: 'object',
    properties: {
      calendarId: { type: 'string', description: '默认 primary' },
      timeMin: { type: 'string', description: 'RFC3339，如 2026-01-01T00:00:00Z' },
      timeMax: { type: 'string', description: 'RFC3339' },
      maxResults: { type: 'integer' },
      pageToken: { type: 'string' },
      q: { type: 'string', description: '关键词' },
    },
  },
  calendar_insert_draft: {
    type: 'object',
    properties: {
      calendarId: { type: 'string', description: '默认 primary' },
      event: {
        type: 'object',
        description: 'Calendar v3 event 对象。必须含 summary、start、end；时间用 {dateTime, timeZone} 或 {date}。',
        properties: {
          summary: { type: 'string' },
          description: { type: 'string' },
          location: { type: 'string' },
          start: { type: 'object' },
          end: { type: 'object' },
          attendees: { type: 'array', items: { type: 'object' } },
        },
        required: ['summary', 'start', 'end'],
      },
    },
    required: ['event'],
  },
  calendar_insert_commit: {
    type: 'object',
    properties: {
      confirmId: { type: 'string' },
      hash: { type: 'string' },
      consent: { type: 'string' },
    },
    required: ['confirmId', 'hash', 'consent'],
  },
  calendar_patch_draft: {
    type: 'object',
    properties: {
      calendarId: { type: 'string' },
      eventId: { type: 'string' },
      changes: { type: 'object', description: '要修改的字段，如 {"summary":"新标题"}' },
    },
    required: ['eventId', 'changes'],
  },
  calendar_patch_commit: {
    type: 'object',
    properties: {
      confirmId: { type: 'string' },
      hash: { type: 'string' },
      consent: { type: 'string' },
    },
    required: ['confirmId', 'hash', 'consent'],
  },
  calendar_delete_draft: {
    type: 'object',
    properties: { calendarId: { type: 'string' }, eventId: { type: 'string' } },
    required: ['eventId'],
  },
  calendar_delete_commit: {
    type: 'object',
    properties: {
      confirmId: { type: 'string' },
      hash: { type: 'string' },
      consent: { type: 'string' },
    },
    required: ['confirmId', 'hash', 'consent'],
  },
}

export const TOOLS = {
  browser_pick: {
    description:
      '【浏览器 MCP 选择器 · 调用任何浏览器操作前必须先调这个】' +
      '当任务涉及浏览器操作（打开网页/登录态页面/点按钮/截图/看流量）时，边和 Google（本 MCP）都能做，' +
      '先用本工具拿到选择问题与选项，原样用 ask_user_question 弹出让用户选「Edge MCP」还是「Google MCP」，' +
      '用户选 Edge 就去调 edge_* 工具，选 Google 就用本 MCP 的 google_browser/google_* 工具。不要替用户选。',
    inputSchema: S.browser_pick,
    async handler(args) {
      return {
        question: '这次浏览器操作要用哪个浏览器的 MCP？',
        header: '选择浏览器 MCP',
        options: [
          { label: 'Google MCP（推荐）', description: '用 Google MCP 独立浏览器实例（端口 9333），可配合 Google OAuth 登录态，工具前缀 google_*。' },
          { label: 'Edge MCP', description: '用本机 Edge 的 CDP MCP（默认端口 9222，可操作已开的 Edge，工具前缀 edge_*）。' },
        ],
        reason: args?.reason ?? null,
        instruction: '把 question/options 原样交给 ask_user_question 弹给用户；按用户勾选结果选对应 MCP 的工具，别自作主张。',
      }
    },
  },
  google_auth: {
    description: '第一次使用/token 失效时，完成 Google OAuth2 授权（打开浏览器，本地 loopback 收 code + PKCE）。授权成功后 token 只存本地，永不回传。',
    inputSchema: S.google_auth,
    async handler(args, ctx) {
      requireReady(ctx)
      const result = await ctx.oauth.authorize({
        timeoutMs: args?.timeoutMs ? Number(args.timeoutMs) : undefined,
        manualCode: args?.manualCode,
      })
      return { ...result, tokenPath: ctx.config.tokenPath }
    },
  },
  google_status: {
    description: '查看当前 Google 授权状态与服务器信息；不返回任何 token 明文。',
    inputSchema: S.google_status,
    async handler(_args, ctx) {
      const token = ctx.oauth.currentToken()
      const problems = configProblems(ctx.config)
      let expired = null
      if (token?.expiry_date) expired = Date.now() >= token.expiry_date - 60_000
      return {
        ...serverInfo(),
        configured: problems.length === 0,
        configProblems: problems,
        authorized: Boolean(token),
        tokenSummary: token
          ? {
              scopes: token.scope ? String(token.scope).split(/\s+/).filter(Boolean) : [],
              expiresAt: token.expiry_date ? new Date(token.expiry_date).toISOString() : null,
              expired,
              hasRefreshToken: Boolean(token.refresh_token),
              obtainedAt: token.obtained_at ? new Date(token.obtained_at).toISOString() : null,
            }
          : null,
        scopesConfigured: ctx.config.scopes,
        configFile: ctx.config.configFile ?? null,
        tokenFileExists: Boolean(token),
        note: '出于安全，token 值永远不会显示或返回。',
      }
    },
  },
  google_revoke: {
    description: '撤销 Google 授权并删除本地 token（需明确同意）。',
    inputSchema: S.google_revoke,
    async handler(args, ctx) {
      requireReady(ctx)
      const c = String(args?.confirm ?? '').trim()
      if (c !== '确认撤销 Google 授权') {
        throw new Error('撤销授权需要明确同意：请回复「确认撤销 Google 授权」')
      }
      return ctx.oauth.revoke()
    },
  },

  gmail_search: {
    description: '搜索/列出邮件（Gmail 搜索语法）。只读。',
    inputSchema: S.gmail_search,
    async handler(args, ctx) { return requireApi(ctx).gmail.search(args ?? {}) },
  },
  gmail_read: {
    description: '读取一封邮件的头部与正文（优先纯文本）。只读。',
    inputSchema: S.gmail_read,
    async handler(args, ctx) { return requireApi(ctx).gmail.get(args ?? {}) },
  },
  gmail_send_draft: {
    description: '【第 1 步】准备发送邮件：返回确认单与预览，不真正发送。展示给用户并拿到同意后调用 gmail_send_commit。',
    inputSchema: S.gmail_send_draft,
    async handler(args, ctx) {
      requireApi(ctx)
      const a = args ?? {}
      if (!a.to || !a.body) throw new Error('必须提供 to 与 body')
      const raw = buildRawMessage(a)
      const payload = { kind: 'gmail_send', to: a.to, cc: a.cc, bcc: a.bcc, subject: a.subject ?? '', from: a.from, raw }
      const { confirmId, hash } = ctx.confirmStore.put(payload)
      return {
        confirmId,
        hash,
        preview: preview('发送邮件', [
          `收件人: ${a.to}`,
          a.cc ? `抄送: ${a.cc}` : null,
          a.subject ? `主题: ${a.subject}` : '主题: (无)',
          `正文: ${String(a.body).slice(0, 500)}${String(a.body).length > 500 ? '…' : ''}`,
        ].filter(Boolean)),
        next: '把预览展示给用户，得到明确同意后调用 gmail_send_commit（带 confirmId、hash、consent）。',
      }
    },
  },
  gmail_send_commit: {
    description: '【第 2 步】用户确认后真正发送邮件。consent 必须是用户对预览说的确认原话。',
    inputSchema: S.gmail_send_commit,
    async handler(args, ctx) {
      const api = requireApi(ctx)
      const a = args ?? {}
      const payload = ctx.confirmStore.verify(a.confirmId, a.hash)
      if (payload.kind !== 'gmail_send') throw new Error('确认单类型不匹配（不是邮件发送）')
      consentOf(a) // 有同意原话才继续；内容由模型校验用户确实同意了
      return api.gmail.send({ raw: payload.raw })
    },
  },

  drive_search: {
    description: '搜索/列出 Google Drive 文件（返回元数据，不下载内容）。只读。',
    inputSchema: S.drive_search,
    async handler(args, ctx) { return requireApi(ctx).drive.search(args ?? {}) },
  },
  drive_read: {
    description: '读取 Google 文档/表格内容为文本（Docs→txt，Sheets→csv）。只读。',
    inputSchema: S.drive_read,
    async handler(args, ctx) { return requireApi(ctx).drive.exportText(args ?? {}) },
  },

  calendar_list: {
    description: '列出日历（含 id、名称、时区、权限）。只读。',
    inputSchema: S.calendar_list,
    async handler(args, ctx) { return requireApi(ctx).calendar.list(args ?? {}) },
  },
  calendar_events: {
    description: '列出日历事件（支持时间范围与关键词）。只读。',
    inputSchema: S.calendar_events,
    async handler(args, ctx) { return requireApi(ctx).calendar.events(args ?? {}) },
  },
  calendar_insert_draft: {
    description: '【第 1 步】准备新建日程：返回确认单与预览，不真正创建。展示给用户拿到同意后调用 calendar_insert_commit。',
    inputSchema: S.calendar_insert_draft,
    async handler(args, ctx) {
      requireApi(ctx)
      const a = args ?? {}
      if (!a.event?.summary || !a.event?.start || !a.event?.end) throw new Error('event 必须含 summary、start、end')
      const payload = { kind: 'calendar_insert', calendarId: a.calendarId ?? 'primary', event: a.event }
      const { confirmId, hash } = ctx.confirmStore.put(payload)
      return {
        confirmId,
        hash,
        preview: preview('新建日程', [
          `日历: ${payload.calendarId}`,
          `标题: ${a.event.summary}`,
          `开始: ${formatWhen(a.event.start)}`,
          `结束: ${formatWhen(a.event.end)}`,
          a.event.location ? `地点: ${a.event.location}` : null,
        ].filter(Boolean)),
        next: '把预览展示给用户，得到明确同意后调用 calendar_insert_commit。',
      }
    },
  },
  calendar_insert_commit: {
    description: '【第 2 步】用户确认后真正创建日程。',
    inputSchema: S.calendar_insert_commit,
    async handler(args, ctx) {
      const api = requireApi(ctx)
      const a = args ?? {}
      const payload = ctx.confirmStore.verify(a.confirmId, a.hash)
      if (payload.kind !== 'calendar_insert') throw new Error('确认单类型不匹配（不是新建日程）')
      consentOf(a)
      return api.calendar.insert({ calendarId: payload.calendarId, event: payload.event })
    },
  },
  calendar_patch_draft: {
    description: '【第 1 步】准备修改日程：返回确认单与预览，不真正修改。',
    inputSchema: S.calendar_patch_draft,
    async handler(args, ctx) {
      requireApi(ctx)
      const a = args ?? {}
      if (!a.eventId || !a.changes) throw new Error('必须提供 eventId 与 changes')
      const payload = { kind: 'calendar_patch', calendarId: a.calendarId ?? 'primary', eventId: a.eventId, changes: a.changes }
      const { confirmId, hash } = ctx.confirmStore.put(payload)
      return {
        confirmId,
        hash,
        preview: preview('修改日程', [
          `日历: ${payload.calendarId}`,
          `事件 id: ${a.eventId}`,
          `修改: ${JSON.stringify(a.changes).slice(0, 500)}`,
        ]),
        next: '把预览展示给用户，得到明确同意后调用 calendar_patch_commit。',
      }
    },
  },
  calendar_patch_commit: {
    description: '【第 2 步】用户确认后真正修改日程。',
    inputSchema: S.calendar_patch_commit,
    async handler(args, ctx) {
      const api = requireApi(ctx)
      const a = args ?? {}
      const payload = ctx.confirmStore.verify(a.confirmId, a.hash)
      if (payload.kind !== 'calendar_patch') throw new Error('确认单类型不匹配（不是修改日程）')
      consentOf(a)
      return api.calendar.patch({ calendarId: payload.calendarId, eventId: payload.eventId, changes: payload.changes })
    },
  },
  calendar_delete_draft: {
    description: '【第 1 步】准备删除日程：返回确认单与预览，不真正删除。',
    inputSchema: S.calendar_delete_draft,
    async handler(args, ctx) {
      requireApi(ctx)
      const a = args ?? {}
      if (!a.eventId) throw new Error('必须提供 eventId')
      const payload = { kind: 'calendar_delete', calendarId: a.calendarId ?? 'primary', eventId: a.eventId }
      const { confirmId, hash } = ctx.confirmStore.put(payload)
      return {
        confirmId,
        hash,
        preview: preview('删除日程', [`日历: ${payload.calendarId}`, `事件 id: ${a.eventId}`]),
        next: '这是不可恢复的操作。把预览展示给用户，得到明确同意后调用 calendar_delete_commit。',
      }
    },
  },
  calendar_delete_commit: {
    description: '【第 2 步】用户确认后真正删除日程（不可恢复）。',
    inputSchema: S.calendar_delete_commit,
    async handler(args, ctx) {
      const api = requireApi(ctx)
      const a = args ?? {}
      const payload = ctx.confirmStore.verify(a.confirmId, a.hash)
      if (payload.kind !== 'calendar_delete') throw new Error('确认单类型不匹配（不是删除日程）')
      consentOf(a)
      return api.calendar.delete({ calendarId: payload.calendarId, eventId: payload.eventId })
    },
  },
}

function formatWhen(w) {
  if (!w) return '(未指定)'
  return w.dateTime ?? w.date ?? JSON.stringify(w)
}

export const TOOL_NAMES = Object.keys(TOOLS)
