/**
 * 配置解析。取值优先级：环境变量 > 配置文件 > 默认值。
 *
 * 配置文件按顺序找第一个存在的：`$GOOGLE_MCP_CONFIG`、
 * `<包目录>/config.json`（已加进 .gitignore，放 client_secret 的地方）、
 * `~/.dsh/google-mcp.json`。
 *
 * 这里不抛异常：没凭据也要能把服务器跑起来（否则 DSH 里 MCP 连不上、工具都列不出来）。
 * 缺什么由工具在真正要用的时候报错，报错里带怎么补的指引。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * 桌面应用 OAuth 常用 scope。刻意用「最小够用」的集合：
 * 读邮件/发信、读云盘元数据与内容、日程读写。需要更多能力要显式加 scope 并重新授权。
 */
export const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/calendar',
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
]

export function configPaths(env = process.env) {
  if (env.GOOGLE_MCP_CONFIG) return [path.resolve(env.GOOGLE_MCP_CONFIG)]
  return [path.join(PACKAGE_ROOT, 'config.json'), path.join(os.homedir(), '.dsh', 'google-mcp.json')]
}

function readConfigFile(paths) {
  for (const file of paths) {
    try {
      if (!fs.existsSync(file)) continue
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { file, data: parsed }
    } catch {
      return { file, data: {}, broken: true }
    }
  }
  return { file: null, data: {} }
}

function pick(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value.trim() === '') continue
    return value
  }
  return undefined
}

/** @param {NodeJS.ProcessEnv} [env] */
export function loadConfig(env = process.env) {
  const paths = configPaths(env)
  const { file, data, broken } = readConfigFile(paths)

  const clientId = String(
    pick(env.GOOGLE_CLIENT_ID, data.clientId, data.client_id, '') ?? '',
  )
  const clientSecret = String(
    pick(env.GOOGLE_CLIENT_SECRET, data.clientSecret, data.client_secret, '') ?? '',
  )
  const scopesRaw = pick(env.GOOGLE_SCOPES, data.scopes)
  const scopes = scopesRaw
    ? (Array.isArray(scopesRaw) ? scopesRaw : String(scopesRaw).split(/\s+/)).filter(Boolean)
    : DEFAULT_SCOPES

  const tokenPath = path.resolve(
    String(pick(env.GOOGLE_MCP_TOKEN_FILE, data.tokenFile, path.join(PACKAGE_ROOT, '.state', 'token.json'))),
  )

  // GitHub 只读桥接：token 从环境变量或 config.json 读，绝不落日志。
  const githubToken = String(
    pick(env.GITHUB_TOKEN, env.GITHUB_PERSONAL_ACCESS_TOKEN, data.githubToken, ''),
  )

  return {
    clientId,
    clientSecret,
    scopes,
    tokenPath,
    githubToken,
    githubApiBase: String(pick(env.GITHUB_API_BASE, data.githubApiBase, 'https://api.github.com')),
    authUrl: String(pick(env.GOOGLE_AUTH_URL, data.authUrl, 'https://accounts.google.com/o/oauth2/v2/auth')),
    tokenUrl: String(pick(env.GOOGLE_TOKEN_URL, data.tokenUrl, 'https://oauth2.googleapis.com/token')),
    revokeUrl: String(pick(env.GOOGLE_REVOKE_URL, data.revokeUrl, 'https://oauth2.googleapis.com/revoke')),
    userInfoUrl: String(pick(env.GOOGLE_USERINFO_URL, data.userInfoUrl, 'https://openidconnect.googleapis.com/v1/userinfo')),
    configFile: file,
    configPaths: paths,
    configBroken: Boolean(broken),
  }
}

/** 缺配置时说人话。空数组 = 能干活。 */
export function configProblems(config) {
  const problems = []
  if (config.configBroken) problems.push(`配置文件存在但解析失败：${config.configFile}`)
  if (!config.clientId) {
    problems.push('缺 client id：设置 GOOGLE_CLIENT_ID（或 config.json 的 clientId）。创建 OAuth 客户端见 google-mcp/README.md。')
  }
  if (!config.clientSecret) {
    problems.push('缺 client secret：设置 GOOGLE_CLIENT_SECRET（或 config.json 的 clientSecret）。')
  }
  return problems
}
