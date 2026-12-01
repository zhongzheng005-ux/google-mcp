/**
 * google-mcp 的浏览器式工具集（对标 edge-mcp）。
 *
 * 复用 edge-mcp 的 CDP 引擎，但以 google_* 命名、跑在独立端口/独立 profile，
 * 提供：连接/启动、标签、导航、读页、查找、点击、输入、按键、滚动、截图、
 * eval、存储/cookie、console、network、CDP 模拟、等待、弹窗。
 */

import path from 'node:path'
import { P } from './lib/browser.js'

const SHOT_DIR = process.env.GOOGLE_SHOT_DIR ?? path.join(process.cwd(), 'shots')

export function buildBrowserTools(ctx) {
  const S = (args) => ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
  const waitUntil = (args) => args.wait_until ?? 'load'

  return {
    google_browser: {
      description:
        '连接/启动/关闭 Google MCP 专用的 Chromium/Edge 浏览器（CDP 调试，默认独立端口 9333，与 edge-mcp 的 9222 不是同一个实例）。' +
        '第一次用先 op=connect（复用已开着的浏览器），连不上再 op=launch（本服务拉独立 profile）。op=status 看状态，op=login 打开 Google 登录页（先 google_auth 拿授权）。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['connect', 'launch', 'status', 'quit', 'login'], description: '默认 status' },
          port: { type: 'number', description: 'DevTools 端口，默认 9333（GOOGLE_BROWSER_PORT）' },
          host: { type: 'string', description: '默认 127.0.0.1' },
          headless: { type: 'boolean', description: 'launch 时无头，默认 false' },
          exe: { type: 'string', description: 'msedge.exe/chrome.exe 路径，默认自动探测' },
          user_data_dir: { type: 'string', description: 'launch 的 profile 目录' },
          profile_directory: { type: 'string', description: 'profile 名，如 Default' },
          start_url: { type: 'string', description: 'launch 的初始页面' },
          extra_args: { type: 'array', items: { type: 'string' } },
          kill: { type: 'boolean', description: 'quit 时是否杀掉本服务拉起的进程，默认 true' },
        },
      },
      handler: async (args) => {
        switch (args.op ?? 'status') {
          case 'status':
            return { ok: true, ...ctx.browser.status() }
          case 'connect':
            return { ok: true, ...(await ctx.browser.connect({ host: args.host, port: args.port })) }
          case 'launch':
            return {
              ok: true,
              ...(await ctx.browser.launch({
                host: args.host,
                port: args.port,
                exe: args.exe,
                headless: args.headless,
                userDataDir: args.user_data_dir,
                profileDirectory: args.profile_directory,
                startUrl: args.start_url,
                extraArgs: args.extra_args,
              })),
            }
          case 'quit':
            return { ok: true, ...(await ctx.browser.quit()) }
          case 'login': {
            const tab = await ctx.browser.newTab('https://accounts.google.com/')
            await P.navigate(tab, 'https://accounts.google.com/', { waitUntil: 'load', timeoutMs: 30_000 })
            return { ok: true, note: '已打开 Google 登录页；授权 Google Workspace 请用 google_auth（loopback+PKCE）。', tab: tab.targetId }
          }
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    google_tabs: {
      description:
        '标签页：list（含 id/title/url）、open、switch、activate、close。tab_id 为 CDP targetId，其它 google_* 工具可用它精确定位。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['list', 'open', 'switch', 'close', 'activate'], description: '默认 list' },
          url: { type: 'string' },
          tab_id: { type: 'string' },
          tab_index: { type: 'number' },
        },
      },
      handler: async (args) => {
        switch (args.op ?? 'list') {
          case 'list':
            return { ok: true, tabs: await ctx.browser.listTabs(), activeTab: ctx.browser.activeTargetId }
          case 'open': {
            const tab = await ctx.browser.newTab(args.url ?? 'about:blank')
            if (args.url && args.url !== 'about:blank') {
              const nav = await P.navigate(tab, args.url, { waitUntil: 'load', timeoutMs: 30_000 }).catch((e) => ({ ok: false, error: e.message }))
              return { ok: true, tab: { id: tab.targetId, url: args.url }, navigation: nav }
            }
            return { ok: true, tab: { id: tab.targetId, url: 'about:blank' } }
          }
          case 'switch':
          case 'activate': {
            const tab = await ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
            await ctx.browser.activateTab(tab.targetId)
            return { ok: true, activeTab: tab.targetId, url: tab.info?.url }
          }
          case 'close': {
            const tab = await ctx.browser.resolveTab({ targetId: args.tab_id, tabIndex: args.tab_index })
            await ctx.browser.closeTab(tab.targetId)
            return { ok: true, closed: tab.targetId }
          }
          default:
            throw new Error(`不认识的 op：${args.op}`)
        }
      },
    },

    google_goto: {
      description: '导航：goto/back/forward/reload。默认等到 load；wait_until 可选 domcontentloaded/networkidle/none。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: '默认 goto' },
          url: { type: 'string' },
          wait_until: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'none'] },
          timeout_ms: { type: 'number' },
          ignore_cache: { type: 'boolean' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const op = args.op ?? 'goto'
        if (op === 'goto') {
          if (!args.url) throw new Error('op=goto 需要 url')
          return P.navigate(session, args.url, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        }
        if (op === 'back') return P.goBack(session, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        if (op === 'forward') return P.goForward(session, { waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        if (op === 'reload') return P.reload(session, { ignoreCache: Boolean(args.ignore_cache), waitUntil: waitUntil(args), timeoutMs: args.timeout_ms ?? 30_000 })
        throw new Error(`不认识的 op：${op}`)
      },
    },

    google_read: {
      description: '读页面：mode=outline（默认，可交互元素清单）/text/html/aria。selector 可限定容器。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['outline', 'text', 'html', 'aria'] },
          selector: { type: 'string' },
          limit: { type: 'number' },
          max_chars: { type: 'number' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const mode = args.mode ?? 'outline'
        if (mode === 'aria') {
          await session.send('Accessibility.enable').catch(() => {})
          const { nodes } = await session.send('Accessibility.getFullAXTree', {}, { timeoutMs: 20_000 })
          const lines = []
          for (const node of nodes ?? []) {
            const role = node.role?.value
            if (!role || ['none', 'generic', 'InlineTextBox', 'StaticText'].includes(role) || node.ignored) continue
            lines.push(`${role}${node.name?.value ? ` "${P.compact(node.name.value, 90)}"` : ''}`)
          }
          return { ok: true, lines: lines.slice(0, args.limit ?? 150) }
        }
        return P.readPage(session, { mode, selector: args.selector, limit: args.limit ?? 150 })
      },
    },

    google_find: {
      description: '在页面里找元素（selector/text/role+name/xpath），返回坐标与推荐选择器，点击前确认唯一性。',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          role: { type: 'string' },
          name: { type: 'string' },
          xpath: { type: 'string' },
          match: { type: 'string', enum: ['contains', 'exact', 'regex'] },
          limit: { type: 'number' },
          include_hidden: { type: 'boolean' },
          tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const target = args.selector ? { selector: args.selector } : args.xpath ? { xpath: args.xpath } : args.text ? { text: args.text } : { role: args.role, name: args.name }
        return P.findElements(session, target, { match: args.match, limit: args.limit ?? 10, includeHidden: Boolean(args.include_hidden) })
      },
    },

    google_click: {
      description: '真实鼠标点击（先 scrollIntoView）。clear=true 先清空输入框，count=2 双击，button=right 右键。',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string' }, text: { type: 'string' }, role: { type: 'string' }, name: { type: 'string' }, xpath: { type: 'string' },
          x: { type: 'number' }, y: { type: 'number' }, count: { type: 'number' }, button: { type: 'string' },
          dry_run: { type: 'boolean' }, clear: { type: 'boolean' }, wait_after_ms: { type: 'number' }, tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        const target = args.selector ? { selector: args.selector } : args.xpath ? { xpath: args.xpath } : args.text ? { text: args.text } : args.role ? { role: args.role, name: args.name } : { x: args.x, y: args.y }
        await P.click(session, target, { button: args.button, count: args.count, dryRun: args.dry_run, clear: args.clear, waitAfterMs: args.wait_after_ms })
        return { ok: true, clicked: target }
      },
    },

    google_type: {
      description: '向输入框输入文本（CDP insertText，支持中文）。clear=true 先清空，submit=true 回车。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' }, selector: { type: 'string' }, role: { type: 'string' }, name: { type: 'string' }, xpath: { type: 'string' },
          clear: { type: 'boolean' }, submit: { type: 'boolean' }, delay_ms: { type: 'number' }, tab_id: { type: 'string' },
        },
        required: ['text'],
      },
      handler: async (args) => {
        const session = await S(args)
        const target = args.selector ? { selector: args.selector } : args.xpath ? { xpath: args.xpath } : args.role ? { role: args.role, name: args.name } : undefined
        return P.typeText(session, { target, text: args.text, clear: args.clear, submit: args.submit, delayMs: args.delay_ms ?? 0 })
      },
    },

    google_key: {
      description: '按特殊键：Enter/Tab/Escape/Backspace/方向键/F1-F12，支持 ctrl/shift/alt/meta。',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' }, ctrl: { type: 'boolean' }, shift: { type: 'boolean' }, alt: { type: 'boolean' }, meta: { type: 'boolean' }, repeat: { type: 'number' }, tab_id: { type: 'string' },
        },
        required: ['key'],
      },
      handler: async (args) => {
        const session = await S(args)
        for (let i = 0; i < (args.repeat ?? 1); i++) {
          await P.pressKey(session, args.key, { modifiers: { ctrl: args.ctrl, shift: args.shift, alt: args.alt, meta: args.meta } })
        }
        return { ok: true, key: args.key }
      },
    },

    google_scroll: {
      description: '滚动页面（真实 mouseWheel），selector 可指定容器。',
      inputSchema: { type: 'object', properties: { delta_y: { type: 'number' }, delta_x: { type: 'number' }, selector: { type: 'string' }, tab_id: { type: 'string' } } },
      handler: async (args) => {
        const session = await S(args)
        await P.scroll(session, { deltaY: args.delta_y ?? 600, deltaX: args.delta_x ?? 0, selector: args.selector })
        return { ok: true, scrolled: args.delta_y ?? 600 }
      },
    },

    google_screenshot: {
      description: '截图并以图片返回（JPEG/PNG）。full_page=true 抓整页。',
      inputSchema: {
        type: 'object',
        properties: { full_page: { type: 'boolean' }, format: { type: 'string', enum: ['jpeg', 'png'] }, quality: { type: 'number' }, save_as: { type: 'string' }, tab_id: { type: 'string' } },
      },
      handler: async (args) => {
        const session = await S(args)
        return P.screenshot(session, { fullPage: args.full_page, format: args.format ?? 'jpeg', quality: args.quality ?? 70, saveAs: args.save_as, dir: SHOT_DIR })
      },
    },

    google_eval: {
      description: '在当前页面执行 JS（表达式/函数体，支持 await）。返回值走 JSON 序列化。',
      inputSchema: {
        type: 'object',
        properties: { script: { type: 'string' }, args: {}, timeout_ms: { type: 'number' }, tab_id: { type: 'string' } },
        required: ['script'],
      },
      handler: async (args) => {
        const session = await S(args)
        return P.evaluateUserScript(session, { script: args.script, args: args.args, timeoutMs: args.timeout_ms ?? 30_000 })
      },
    },

    google_storage: {
      description: '读写页面 localStorage/sessionStorage/cookie（cookie 的 httpOnly 字段是关键证据）。',
      inputSchema: {
        type: 'object',
        properties: {
          area: { type: 'string', enum: ['local', 'session', 'cookie'] }, op: { type: 'string', enum: ['dump', 'get', 'set', 'remove', 'clear'] },
          key: { type: 'string' }, name: { type: 'string' }, value: { type: 'string' }, url: { type: 'string' }, domain: { type: 'string' },
          http_only: { type: 'boolean' }, secure: { type: 'boolean' }, same_site: { type: 'string' }, tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if (args.area === 'cookie') return P.cookieAction(session, { op: args.op, url: args.url, name: args.name, value: args.value, domain: args.domain, httpOnly: args.http_only, secure: args.secure, sameSite: args.same_site })
        return P.storageAction(session, { area: args.area, op: args.op, key: args.key, value: args.value })
      },
    },

    google_console: {
      description: '读页面 console 输出与 JS 异常。',
      inputSchema: {
        type: 'object',
        properties: { level: { type: 'string' }, limit: { type: 'number' }, since: { type: 'string' }, clear: { type: 'boolean' }, tab_id: { type: 'string' } },
      },
      handler: async (args) => {
        const session = await S(args)
        return P.consoleLog(session, { level: args.level, limit: args.limit, since: args.since, clear: args.clear })
      },
    },

    google_network: {
      description: '查看网络流量（CDP Network），op=log/list/body/clear。抓 XHR 出入参先 log 拿 request_id 再 body。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['log', 'body', 'clear'] }, filter: { type: 'string' }, method: { type: 'string' }, status: { type: 'string' },
          limit: { type: 'number' }, details: { type: 'boolean' }, request_id: { type: 'string' }, url: { type: 'string' }, max_chars: { type: 'number' }, tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if (args.op === 'body') return P.networkBody(session, { requestId: args.request_id, url: args.url, max: args.max_chars })
        if (args.op === 'clear') return P.networkLog(session, { clear: true })
        return P.networkLog(session, { filter: args.filter, method: args.method, status: args.status, limit: args.limit, details: args.details })
      },
    },

    google_mock: {
      description: '拦截并伪造响应（CDP Fetch），用于调试前端如何响应服务端异常。op=set/status/off。',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['set', 'status', 'off'] }, patterns: { type: 'array', items: { type: 'string' } }, status: { type: 'number' },
          body: { type: 'string' }, content_type: { type: 'string' }, hit_count: { type: 'number' }, rules: { type: 'array' }, tab_id: { type: 'string' },
        },
      },
      handler: async (args) => {
        const session = await S(args)
        if (args.op === 'off') return { ok: true, note: '用 google_cdp 调用 Fetch.disable 关闭拦截' }
        if (args.op === 'status') return P.mockStatus(session)
        return P.setMock(session, { patterns: args.patterns, rules: args.rules, status: args.status, body: args.body, contentType: args.content_type, hitCount: args.hit_count })
      },
    },

    google_wait: {
      description: '等页面出现某段文字或某个元素（轮询 250ms），SPA 首屏渲染慢时用。',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' }, selector: { type: 'string' }, timeout_ms: { type: 'number' }, poll_ms: { type: 'number' }, tab_id: { type: 'string' } },
      },
      handler: async (args) => {
        const session = await S(args)
        return P.waitFor(session, { text: args.text, selector: args.selector, timeoutMs: args.timeout_ms ?? 15_000, pollMs: args.poll_ms ?? 250 })
      },
    },

    google_dialog: {
      description: '处理页面 JS 弹窗（alert/confirm/prompt/beforeunload）：accept=true 确定，false 取消。',
      inputSchema: {
        type: 'object',
        properties: { accept: { type: 'boolean' }, prompt_text: { type: 'string' }, wait_ms: { type: 'number' }, tab_id: { type: 'string' } },
      },
      handler: async (args) => {
        const session = await S(args)
        return P.handleDialog(session, { accept: args.accept ?? true, promptText: args.prompt_text, waitMs: args.wait_ms ?? 1500 })
      },
    },

    google_cdp: {
      description: '逃生舱：直接发一条 CDP 命令（scope=browser/page）。如 Page.captureScreenshot、Network.setUserAgentOverride。',
      inputSchema: {
        type: 'object',
        properties: { method: { type: 'string' }, params: { type: 'object' }, scope: { type: 'string', enum: ['page', 'browser'] }, timeout_ms: { type: 'number' }, tab_id: { type: 'string' } },
        required: ['method'],
      },
      handler: async (args) => {
        const session = await S(args)
        return P.rawCommand(session, { method: args.method, params: args.params, session_scope: args.scope, timeoutMs: args.timeout_ms ?? 30_000 })
      },
    },
  }
}
