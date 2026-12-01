/**
 * google-mcp 的浏览器引擎适配层。
 *
 * 「类似 edge 的功能」最稳妥的实现：直接复用本仓库 edge-mcp 已经打磨过的
 * CdpBrowser + pages.js（真实 CDP、登录态、标签/导航/读页/点击/截图/流量…），
 * 而不是从零再写一遍 1200 行的页面操作逻辑。
 *
 * 但与 edge 保持**两个独立浏览器实例**：
 *   - edge 默认调试端口 9222；
 *   - google 默认调试端口 9333（可用 GOOGLE_BROWSER_PORT 覆盖）。
 * 这样「用哪个浏览器 MCP」才是一个真实的选择，而不是同一个实例的两个名字。
 *
 * 这两个目录都是本仓库自带的自研服务器，引擎实现已内联在 vendor/edge/ 下
 * （与 edge-mcp 同源，复制而非软链，保证单独 clone 本仓库也能跑）。
 */

import { CdpBrowser } from '../../vendor/edge/browser.js'
import * as P from '../../vendor/edge/pages.js'

export { P }

export function createBrowser() {
  return new CdpBrowser({
    host: process.env.GOOGLE_BROWSER_HOST ?? '127.0.0.1',
    port: Number(process.env.GOOGLE_BROWSER_PORT ?? 9333),
  })
}
