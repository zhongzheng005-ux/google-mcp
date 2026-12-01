/**
 * 服务器身份 / 版本。server.js 与 tools.js 都要用，单独放避免循环依赖。
 * BOOTED_AT_MS 让 google_status 能报出「你在跟哪个进程说话」。
 */
export const SERVER_NAME = 'google-workspace'
export const SERVER_VERSION = '0.3.0'
export const BOOTED_AT_MS = Date.now()

export function serverInfo() {
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    bootedAt: new Date(BOOTED_AT_MS).toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    pid: process.pid,
  }
}
