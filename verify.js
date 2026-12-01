#!/usr/bin/env node
/**
 * 离线自检：不联网、不读真实配置，验证模块能加载、工具能列出、ctx 能组装。
 * 用来快速判断「这个包是不是完整地躺在磁盘上」。真正的行为测试跑 npm test。
 */
import { TOOL_NAMES, TOOLS } from './src/tools.js'
import { createConfirmStore } from './src/tools.js'
import { buildBrowserTools } from './src/browser-tools.js'
import { buildGitHubTools } from './src/github-tools.js'
import { createRuntimeContext, INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from './server.js'
import os from 'node:os'
import path from 'node:path'

const problems = []

if (TOOL_NAMES.length < 15) problems.push(`工具数偏少：${TOOL_NAMES.length}`)
for (const name of TOOL_NAMES) {
  if (!TOOLS[name]?.inputSchema || !TOOLS[name]?.description) problems.push(`工具 ${name} 定义不完整`)
}
for (const kind of ['gmail_send', 'calendar_insert', 'calendar_patch', 'calendar_delete']) {
  if (!TOOLS[`${kind}_draft`] || !TOOLS[`${kind}_commit`]) problems.push(`${kind} 缺 draft/commit 配对`)
}
if (!INSTRUCTIONS.includes('预览')) problems.push('INSTRUCTIONS 未强调预览确认')
if (!INSTRUCTIONS.includes('browser_pick') || !INSTRUCTIONS.includes('ask_user_question')) {
  problems.push('INSTRUCTIONS 未强调浏览器选择器规则')
}
if (!TOOLS.browser_pick) problems.push('缺 browser_pick 浏览器选择器工具')
const browserTools = buildBrowserTools({ browser: null })
const browserNames = Object.keys(browserTools)
for (const need of ['google_browser', 'google_tabs', 'google_goto', 'google_read', 'google_find', 'google_click', 'google_screenshot', 'google_eval']) {
  if (!browserNames.includes(need)) problems.push(`浏览器工具缺 ${need}`)
}
if (browserNames.length < 15) problems.push(`浏览器工具数偏少：${browserNames.length}`)

const githubTools = buildGitHubTools({ config: {}, github: null })
const githubNames = Object.keys(githubTools)
for (const need of ['github_status', 'github_get_repository', 'github_list_commits', 'github_get_file', 'github_list_issues', 'github_list_pulls', 'github_search_code', 'github_search_repositories']) {
  if (!githubNames.includes(need)) problems.push(`GitHub 工具缺 ${need}`)
}
if (!INSTRUCTIONS.includes('github_')) problems.push('INSTRUCTIONS 未提及 GitHub 工具')

// 用隔离 env 组装 ctx（不碰真实凭据）：路径全指向临时目录里必然不存在的文件
const tmp = os.tmpdir()
const ctx = createRuntimeContext({
  env: {
    GOOGLE_MCP_CONFIG: path.join(tmp, '__google_mcp_verify_missing__.json'),
    GOOGLE_MCP_TOKEN_FILE: path.join(tmp, '__google_mcp_verify_token__.json'),
  },
})
if (!ctx.config || !ctx.oauth || !ctx.api || !ctx.github || !ctx.confirmStore || !ctx.browser) problems.push('运行时 ctx 组装失败')
if (typeof ctx.confirmStore.put !== 'function') problems.push('confirmStore 异常')
try {
  createConfirmStore().verify('nope', 'nope')
  problems.push('confirmStore.verify 应对不存在的确认单抛错')
} catch {
  // expected
}

if (problems.length) {
  console.error('verify 失败：')
  for (const p of problems) console.error(' - ' + p)
  process.exit(1)
}
console.log(`ok: ${SERVER_NAME}@${SERVER_VERSION} · ${TOOL_NAMES.length} Workspace + ${browserNames.length} 浏览器 + ${githubNames.length} GitHub 只读 = ${TOOL_NAMES.length + browserNames.length + githubNames.length} 工具 · 三合一/选择器/确认门均正常`)
