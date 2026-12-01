#!/usr/bin/env node
/**
 * google-mcp —— Google Workspace（Gmail + Drive + Calendar）的 stdio MCP 服务器。
 *
 * 协议层照抄同仓库 notion-mcp 的写法：ListTools 报 TOOLS 表、CallTool 调 handler，
 * 返回值格式化成文本、异常转 isError。stdout 是 MCP 消息通道，所有日志走 stderr。
 *
 * 能力边界：
 *   - 读工具（search/read/list/status）随便调；
 *   - 写工具（发邮件、建/改/删日程）必须 draft → 用户确认 → commit 两步，
 *     commit 必须带用户对预览说的确认原话（consent）。
 *   - 没有普通删除邮件的工具；删除日程要显式确认。
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

import { loadConfig } from './src/lib/config.js'
import { createOAuth } from './src/lib/oauth.js'
import { createGoogleApi } from './src/lib/google.js'
import { createGitHubApi } from './src/lib/github.js'
import { TOOLS, TOOL_NAMES, createConfirmStore } from './src/tools.js'
import { buildBrowserTools } from './src/browser-tools.js'
import { buildGitHubTools } from './src/github-tools.js'
import { createBrowser } from './src/lib/browser.js'
import { SERVER_NAME, SERVER_VERSION } from './src/lib/version.js'

export { SERVER_NAME, SERVER_VERSION }

/** Workspace 工具 + 浏览器式工具 + GitHub 只读工具合并成一张表。 */
function allTools(ctx) {
  return { ...TOOLS, ...buildBrowserTools(ctx), ...buildGitHubTools(ctx) }
}

function toolNames(ctx) {
  return Object.keys(allTools(ctx))
}

const MAX_TEXT_CHARS = 60_000

export const INSTRUCTIONS = `三合一 MCP：GitHub 只读 + Google Workspace（Gmail + Drive + Calendar）+ 浏览器工具。
★ 浏览器选择器（硬性）：任何涉及浏览器的操作（打开网页/登录态页面/点按钮/截图/看流量），
先调 browser_pick 拿到 question + options，原样用 ask_user_question 弹给用户选「Edge MCP」还是「Google MCP」，按选择用 edge_* 或 google_* 工具。不要替用户选，也不要两个都调。
Google 浏览器工具：google_browser（connect/launch/status/login）→ google_tabs → google_goto → google_read/find → google_click/type/screenshot/eval 等，跑在独立端口 9333。
GitHub 只读工具（github_* 前缀）：github_status/whoami/search_repositories/get_repository/list_branches/list_commits/get_commit/get_file/list_directory/get_readme/list_issues/get_issue/list_pulls/get_pull/get_pull_diff/list_releases/list_tags/search_code/search_issues，覆盖原 github-mcp 的仓库/Issue/PR/搜索能力。需配置 GITHUB_TOKEN。
Workspace 读工具（gmail_search/gmail_read/drive_search/drive_read/calendar_list/calendar_events）可直接调用。
Workspace 写工具必须两步：先 xxx_draft 拿到确认单与预览，把预览原样展示给用户、拿到明确同意，再 xxx_commit（带 confirmId、hash、consent 原话）。
绝不要在用户没看到预览并点头前调用任何 commit。google_revoke 需要用户明确说「确认撤销 Google 授权」。`

export function formatValue(value) {
  if (value === undefined || value === null) return '(无返回)'
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? value.message
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

export function truncate(text, limit = MAX_TEXT_CHARS) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…（输出被截断，共 ${value.length} 字符）`
}

export function toMcpResult(raw) {
  if (raw && raw.__image) {
    const { base64, mimeType } = raw.__image
    const content = []
    if (base64) content.push({ type: 'image', data: base64, mimeType })
    content.push({ type: 'text', text: truncate(formatValue(raw.meta ?? {})) })
    return { content }
  }
  return { content: [{ type: 'text', text: truncate(formatValue(raw)) }] }
}

/** 组装运行时 ctx。测试可以自己构造 ctx 注入，不走这里。 */
export function createRuntimeContext({ env = process.env } = {}) {
  const config = loadConfig(env)
  const confirmStore = createConfirmStore()

  // 凭据不全时 createOAuth 会抛，但服务器仍要能起来（列工具、google_status 可用）。
  // 所以延迟到真正调用 OAuth 的那一刻再实例化，并把错误转成可读信息。
  let oauthInstance
  function getOAuth() {
    if (!oauthInstance) oauthInstance = createOAuth(config)
    return oauthInstance
  }
  const oauth = {
    currentToken: () => {
      try { return getOAuth().currentToken() } catch { return null }
    },
    authorize: (...args) => getOAuth().authorize(...args),
    revoke: (...args) => getOAuth().revoke(...args),
    getAccessToken: (...args) => getOAuth().getAccessToken(...args),
  }
  const api = createGoogleApi({
    getAccessToken: (...args) => getOAuth().getAccessToken(...args),
    userInfoUrl: config.userInfoUrl,
  })
  const github = createGitHubApi({
    getToken: () => config.githubToken,
    baseUrl: config.githubApiBase,
  })

  return { config, oauth, api, github, confirmStore, browser: createBrowser() }
}

/** 建服务器（不含传输层），便于单测直接注入 ctx。 */
export function createServer(ctx) {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  )

  const tools = allTools(ctx)
  const names = Object.keys(tools)

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: names.map((name) => ({
      name,
      description: tools[name].description,
      inputSchema: tools[name].inputSchema,
    })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request?.params?.name
    const args = request?.params?.arguments ?? {}
    const tool = tools[name]
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未知工具：${name}。可用：${names.join(', ')}` }],
      }
    }
    try {
      return toMcpResult(await tool.handler(args, ctx))
    } catch (error) {
      const message = error?.message ?? String(error)
      return {
        isError: true,
        content: [{ type: 'text', text: truncate(`${name} 执行失败：${message}`) }],
      }
    }
  })

  return server
}

export async function main() {
  const ctx = createRuntimeContext()
  const server = createServer(ctx)

  let closing = false
  const shutdown = async (code = 0) => {
    if (closing) return
    closing = true
    try { await ctx.browser?.disconnect?.() } catch { /* ignore */ }
    try { await server.close() } catch { /* ignore */ }
    process.exit(code)
  }
  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))
  process.stdin.on('close', () => void shutdown(0))
  process.stdin.on('end', () => void shutdown(0))

  await server.connect(new StdioServerTransport())
  return server
}

// 软链/junction 免疫的入口判定（理由见 notion-mcp/server.js 同段注释）。
const invokedDirectly =
  typeof import.meta.main === 'boolean'
    ? import.meta.main
    : Boolean(process.argv[1]) &&
      (() => {
        try {
          return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url
        } catch {
          return false
        }
      })()

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[google-workspace] 启动失败：${error?.stack ?? error}`)
    process.exit(1)
  })
}
