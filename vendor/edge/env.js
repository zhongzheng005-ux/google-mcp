/**
 * Edge / Chromium 的发现与启动。
 *
 * 目标：**优先复用用户已经在跑的 Edge**（`action=connect` 会先探 9222），
 * 探不到才自己拉起一个，并且只杀自己拉起来的那个（别把用户开着的浏览器干掉）。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const WIN_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge Beta\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge Dev\\Application\\msedge.exe',
]

const POSIX_CANDIDATES = [
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/opt/microsoft/msedge/msedge',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]

export const DEFAULT_PORT = Number(process.env.EDGE_DEBUG_PORT ?? 9222)
export const DEFAULT_HOST = process.env.EDGE_DEBUG_HOST ?? '127.0.0.1'

/** 默认 user-data-dir：独立 profile，登录态能留住，又不会污染用户自己的主 profile。 */
export function defaultUserDataDir() {
  if (process.env.EDGE_USER_DATA_DIR) return process.env.EDGE_USER_DATA_DIR
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local')
      : process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local', 'share')
  return path.join(base, 'dsh-edge-mcp', 'profile')
}

/** 找 msedge 可执行文件。 */
export function findEdgeExecutable(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`指定的 Edge 可执行文件不存在：${explicit}`)
    return explicit
  }
  if (process.env.EDGE_EXE && existsSync(process.env.EDGE_EXE)) return process.env.EDGE_EXE

  const candidates = process.platform === 'win32' ? WIN_CANDIDATES : POSIX_CANDIDATES
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `找不到 msedge 可执行文件。试过：\n  ${candidates.join('\n  ')}\n用 EDGE_EXE 环境变量或 edge_browser(exe=...) 指定。`,
  )
}

/** HTTP：问 DevTools 要 /json/version。带超时，连不上返回 null 而不是抛。 */
export async function probeEndpoint({ host = DEFAULT_HOST, port = DEFAULT_PORT, timeoutMs = 1500 } = {}) {
  const url = `http://${host}:${port}/json/version`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) return null
    const info = await res.json()
    return {
      host,
      port,
      webSocketDebuggerUrl: info.webSocketDebuggerUrl,
      browser: info.Browser,
      protocolVersion: info['Protocol-Version'],
      userAgent: info['User-Agent'],
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询等 DevTools 端口起来。 */
export async function waitForEndpoint({ host = DEFAULT_HOST, port = DEFAULT_PORT, timeoutMs = 20_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    const info = await probeEndpoint({ host, port })
    if (info) return info
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`等了 ${timeoutMs}ms，DevTools 端口 ${host}:${port} 还是没起来${lastError ? `（${lastError}）` : ''}`)
}

export function buildLaunchArgs({ port = DEFAULT_PORT, userDataDir, profileDirectory, headless = false, startUrl, extraArgs = [] }) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--remote-allow-origins=http://${DEFAULT_HOST}:${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2,msShowFeatureAndWidgetsButton',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ]
  if (profileDirectory) args.push(`--profile-directory=${profileDirectory}`)
  if (headless) args.push('--headless=new', '--disable-gpu')
  for (const arg of extraArgs) args.push(arg)
  if (startUrl) args.push(startUrl)
  return args
}

/**
 * 拉起 Edge。**不等待端口**，返回句柄；调用方自己 waitForEndpoint。
 * detached + unref：MCP 进程退出时浏览器可以继续活着（用户可能还要用）。
 */
export function launchEdge({ exe, port = DEFAULT_PORT, userDataDir, profileDirectory, headless = false, startUrl, extraArgs = [] }) {
  const resolvedUserDataDir = userDataDir ?? defaultUserDataDir()
  mkdirSync(resolvedUserDataDir, { recursive: true })

  const args = buildLaunchArgs({ port, userDataDir: resolvedUserDataDir, profileDirectory, headless, startUrl, extraArgs })
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
  return { pid: child.pid, args, userDataDir: resolvedUserDataDir }
}

/** 只杀自己拉起来的那个进程树。 */
export function killEdgeTree(pid) {
  if (!pid) return false
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(pid, 'SIGTERM')
    }
    return true
  } catch {
    return false
  }
}
