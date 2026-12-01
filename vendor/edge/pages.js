/**
 * 页面级操作：导航、读取、定位、点击、输入、求值、截图、存储、网络。
 *
 * 所有「在页面里跑的脚本」都用工具无关的、自包含的纯字符串写，通过 Runtime.evaluate
 * 的 functionDeclaration 注入并 callFunctionOn 调用，避免字符串拼接注入问题。
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { CdpError } from './cdp.js'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const truncate = (text, max = 8000) => {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}\n…（已截断，共 ${value.length} 字符）`
}
export const compact = (text, max = 400) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/**
 * 把值作为 JS 字面量注入页面表达式：JSON.stringify 一次就够（字符串会带引号，
 * 到了页面里就是那个字符串本身）。**不要再套一层** —— 套两层会把 `"outline"`
 * 变成 `"\"outline\""`，页面收到的是带引号的字符串，是踩过的坑。
 */
const literal = (value) => JSON.stringify(value ?? null)

const NAV_ERRORS = new Set(['net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_TIMED_OUT', 'net::ERR_INTERNET_DISCONNECTED', 'net::ERR_SSL_PROTOCOL_ERROR', 'net::ERR_CERT_DATE_INVALID', 'net::ERR_ADDRESS_UNREACHABLE', 'net::ERR_EMPTY_RESPONSE', 'net::ERR_CONNECTION_RESET', 'net::ERR_ABORTED'])

/* ------------------------------------------------------------------ 基础求值 */

/**
 * 在页面里跑一段函数声明：注入 `(fn)(arg1, arg2, …)` 并调用它，返回结果值。
 * 参数一律走 literal() 转成 JSON 字符串字面量注入，不用 callFunctionOn，避免对象引用被打断。
 */
export async function evaluate(session, functionDeclaration, args = [], { timeoutMs = 30_000, returnByValue = true } = {}) {
  const source = `(${functionDeclaration})`
  const expression = args.length ? `${source}(${args.map(literal).join(', ')})` : `${source}()`
  if (process.env.EDGE_MCP_DEBUG_EVAL) console.error(`[eval] ${truncate(expression, 400)}`)
  const { result, exceptionDetails } = await session.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise: true,
      returnByValue,
      userGesture: true,
      timeout: timeoutMs,
    },
    { timeoutMs: timeoutMs + 5000 },
  )
  if (exceptionDetails) {
    const message = exceptionDetails.exception?.description ?? exceptionDetails.text ?? '页面脚本异常'
    throw new Error(compact(message, 600))
  }
  return result?.value
}

/** 跑一段表达式（不求值成函数）。 */
export async function evaluateExpression(session, expression, { timeoutMs = 30_000 } = {}) {
  const { result, exceptionDetails } = await session.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: true, timeout: timeoutMs },
    { timeoutMs: timeoutMs + 5000 },
  )
  if (exceptionDetails) {
    throw new Error(compact(exceptionDetails.exception?.description ?? exceptionDetails.text ?? '页面脚本异常', 600))
  }
  return result?.value
}

export async function readyState(session) {
  try {
    return await evaluateExpression(session, 'document.readyState')
  } catch {
    return null
  }
}

/**
 * 等页面稳定。三种语义：
 *   load             等 document.readyState === 'complete'
 *   domcontentloaded 等 'interactive' 以上
 *   networkidle      等 load + inflight 请求归零（最多 softTimeoutMs 就不等了，不算失败）
 */
export async function waitReady(session, mode = 'load', timeoutMs = 30_000) {
  if (!mode || mode === 'none') return { waited: false }

  const started = Date.now()
  const wantComplete = mode !== 'domcontentloaded'
  const deadline = started + timeoutMs

  // 先试 load 事件（已经在跑的导航），事件不来就退回轮询，别互相等死
  const eventWait = session.browser.client
    .waitForEvent('Page.loadEventFired', { sessionId: session.sessionId, timeoutMs: 1500 })
    .then(() => true)
    .catch(() => false)

  await eventWait

  let ready = null
  while (Date.now() < deadline) {
    ready = await readyState(session)
    if (ready === 'complete' || (!wantComplete && ready === 'interactive')) break
    await sleep(150)
  }
  if (ready !== 'complete' && wantComplete && Date.now() >= deadline) {
    return { waited: true, readyState: ready, timedOut: true, ms: Date.now() - started }
  }

  let inflight = null
  if (mode === 'networkidle') {
    const softDeadline = Date.now() + Math.min(5000, Math.max(1000, timeoutMs / 3))
    while (Date.now() < softDeadline) {
      inflight = session.network.filter((e) => e.kind === 'network-request' && !e.done).length
      if (inflight === 0) break
      await sleep(200)
    }
  }
  return { waited: true, readyState: ready, inflight, ms: Date.now() - started }
}

/* ------------------------------------------------------------------ 导航 */

const PROBE_ERROR_PAGE = function () {
  var text = document.body ? String(document.body.innerText || '') : ''
  var title = document.title || ''
  if (/ERR_[A-Z_]+/.test(title)) return title
  var m = text.match(/ERR_[A-Z_]+/)
  return m ? m[0] : null
}

export async function navigate(session, url, { waitUntil = 'load', timeoutMs = 30_000 } = {}) {
  await session.ensure('Page')
  let target = url
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) target = `https://${url}`

  const since = session.network.length
  const result = await session.send('Page.navigate', { url: target, transitionType: 'typed' }, { timeoutMs })
  if (result.errorText) {
    return { ok: false, error: `导航失败：${result.errorText}`, url: result.url ?? target, errorText: result.errorText }
  }
  const waited = await waitReady(session, waitUntil, timeoutMs)
  const errorPage = await evaluate(session, PROBE_ERROR_PAGE).catch(() => null)
  const title = await evaluateExpression(session, 'document.title').catch(() => null)

  return {
    ok: !errorPage && !waited.timedOut,
    url: result.url ?? target,
    title,
    loaderId: result.loaderId,
    wait: waited,
    errorPage: errorPage ?? undefined,
    requests: session.network.slice(since).filter((e) => e.kind === 'network-request').length,
  }
}

export async function goBack(session, { waitUntil = 'load', timeoutMs = 30_000 } = {}) {
  await session.ensure('Page')
  const { currentIndex, entries } = await session.send('Page.getNavigationHistory')
  if (currentIndex <= 0) return { ok: false, error: '没有可后退的历史' }
  const entry = entries[currentIndex - 1]
  await session.send('Page.navigateToHistoryEntry', { entryId: entry.id })
  const waited = await waitReady(session, waitUntil, timeoutMs)
  return { ok: true, url: entry.url, title: entry.title, wait: waited }
}

export async function goForward(session, { waitUntil = 'load', timeoutMs = 30_000 } = {}) {
  await session.ensure('Page')
  const { currentIndex, entries } = await session.send('Page.getNavigationHistory')
  if (currentIndex >= entries.length - 1) return { ok: false, error: '没有可前进的历史' }
  const entry = entries[currentIndex + 1]
  await session.send('Page.navigateToHistoryEntry', { entryId: entry.id })
  const waited = await waitReady(session, waitUntil, timeoutMs)
  return { ok: true, url: entry.url, title: entry.title, wait: waited }
}

export async function reload(session, { ignoreCache = false, waitUntil = 'load', timeoutMs = 30_000 } = {}) {
  await session.ensure('Page')
  await session.send('Page.reload', { ignoreCache })
  const waited = await waitReady(session, waitUntil, timeoutMs)
  const title = await evaluateExpression(session, 'document.title').catch(() => null)
  return { ok: true, url: await evaluateExpression(session, 'location.href').catch(() => null), title, wait: waited }
}

/* ------------------------------------------------------------------ 读取 */

const READ_FN = function (mode, optsJson) {
  var opts = JSON.parse(optsJson)
  var limit = opts.limit || 150

  function pick(selector) {
    if (!selector) return document.body || document.documentElement
    try {
      return document.querySelector(selector) || document.body
    } catch (e) {
      return null
    }
  }

  function visible(el) {
    if (!el || !el.getBoundingClientRect) return true
    var rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return false
    var style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden'
  }

  var root = pick(opts.selector)
  if (!root) return { ok: false, error: '选择器无效或匹配不到元素：' + opts.selector }

  if (mode === 'html') {
    return { ok: true, mode: 'html', selector: opts.selector || null, html: root.outerHTML }
  }

  if (mode === 'text') {
    var clone = root.cloneNode(true)
    var junk = clone.querySelectorAll('script,style,noscript,template,svg path,iframe')
    for (var i = 0; i < junk.length; i++) junk[i].remove()
    var text = String(clone.innerText || clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim()
    return { ok: true, mode: 'text', selector: opts.selector || null, title: document.title, url: location.href, text: text }
  }

  // mode === 'outline'：把「能点的」和地标元素列出来，附带可用的选择器与坐标
  if (mode === 'outline') {
    var count = 0
    var out = []

    function escCss(value) {
      if (window.CSS && CSS.escape) return CSS.escape(value)
      return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&')
    }
    function cssPath(el) {
      var parts = []
      var node = el
      while (node && node.nodeType === 1 && parts.length < 5) {
        if (node === document.body || node === document.documentElement) break
        var part = node.tagName.toLowerCase()
        if (node.id) {
          part = part + '#' + escCss(node.id)
          parts.unshift(part)
          break
        }
        var cls = String(node.className || '').split(/\s+/).filter(function (item) { return item && item.length < 30 })
        if (cls.length) part = part + '.' + cls.slice(0, 3).map(escCss).join('.')
        var parent = node.parentElement
        if (parent) {
          var same = Array.prototype.filter.call(parent.children, function (kid) { return kid.tagName === node.tagName })
          if (same.length > 1) part = part + ':nth-of-type(' + (same.indexOf(node) + 1) + ')'
        }
        parts.unshift(part)
        node = node.parentElement
      }
      return parts.join(' > ')
    }
    function bestSelector(el) {
      if (el.id) return '#' + escCss(el.id)
      var attr = el.getAttribute ? el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') : null
      if (attr) return '[data-testid="' + attr + '"]'
      var name = el.getAttribute ? el.getAttribute('name') : null
      if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]'
      var aria = el.getAttribute ? el.getAttribute('aria-label') : null
      if (aria && aria.length < 60) return el.tagName.toLowerCase() + '[aria-label="' + aria + '"]'
      return cssPath(el)
    }
    function roleOf(el) {
      var explicit = el.getAttribute ? el.getAttribute('role') : null
      if (explicit) return explicit
      var tag = el.tagName.toLowerCase()
      if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic'
      if (tag === 'button') return 'button'
      if (tag === 'select') return 'combobox'
      if (tag === 'textarea') return 'textbox'
      if (tag === 'input') {
        var type = (el.type || 'text').toLowerCase()
        if (type === 'submit' || type === 'button' || type === 'image' || type === 'reset') return 'button'
        if (type === 'checkbox') return 'checkbox'
        if (type === 'radio') return 'radio'
        if (type === 'search') return 'searchbox'
        return 'textbox'
      }
      if (/^h[1-6]$/.test(tag)) return 'heading'
      if (tag === 'img') return 'img'
      return tag === 'div' || tag === 'span' ? 'generic' : tag
    }
    function nameOf(el) {
      var text = el.getAttribute ? el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') : null
      if (!text) text = el.value && (el.tagName === 'INPUT') ? el.value : (el.innerText || el.textContent || '')
      if (el.tagName === 'INPUT' && el.type === 'password') text = ''
      return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 90)
    }

    var nodes = root.querySelectorAll(
      'a[href],button,input,select,textarea,[role],[onclick],[contenteditable="true"],h1,h2,h3,h4,h5,h6,img[alt],label,summary',
    )
    for (var n = 0; n < nodes.length && count < limit; n++) {
      var el = nodes[n]
      if (!visible(el)) continue
      var rect = el.getBoundingClientRect()
      count = count + 1
      out.push({
        i: count,
        role: roleOf(el),
        name: nameOf(el),
        selector: bestSelector(el),
        tag: el.tagName.toLowerCase(),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        disabled: el.disabled === true,
        value: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ? String(el.value ?? '').slice(0, 60) : undefined,
        checked: el.type === 'checkbox' || el.type === 'radio' ? Boolean(el.checked) : undefined,
      })
    }
    return {
      ok: true,
      mode: 'outline',
      url: location.href,
      title: document.title,
      viewport: { w: window.innerWidth, h: window.innerHeight, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) },
      count: out.length,
      elements: out,
    }
  }

  return { ok: false, error: '不支持的 mode：' + mode }
}

export async function readPage(session, { mode = 'outline', selector, limit = 150 } = {}) {
  const data = await evaluate(session, READ_FN, [mode, JSON.stringify({ selector, limit })])
  if (!data || data.ok === false) throw new Error(data?.error ?? '读取页面失败')
  const filtered = {}
  for (const [key, value] of Object.entries(data)) {
    if (key === 'elements') continue
    filtered[key] = typeof value === 'string' ? truncate(value, 20000) : value
  }
  return { ...filtered, ...(data.elements ? { elements: data.elements } : {}) }
}

/* ------------------------------------------------------------------ 定位 */

export const FIND_FN = function (targetJson, optsJson) {
  var target = JSON.parse(targetJson)
  var opts = JSON.parse(optsJson)
  var max = opts.limit || 10

  function escCss(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value)
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&')
  }
  function cssPath(el) {
    var parts = []
    var node = el
    while (node && node.nodeType === 1 && parts.length < 5) {
      if (node === document.body || node === document.documentElement) break
      var part = node.tagName.toLowerCase()
      if (node.id) {
        part = part + '#' + escCss(node.id)
        parts.unshift(part)
        break
      }
      var cls = String(node.className || '').split(/\s+/).filter(function (item) { return item && item.length < 30 })
      if (cls.length) part = part + '.' + cls.slice(0, 3).map(escCss).join('.')
      var parent = node.parentElement
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (kid) { return kid.tagName === node.tagName })
        if (same.length > 1) part = part + ':nth-of-type(' + (same.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)
      node = node.parentElement
    }
    return parts.join(' > ')
  }
  function bestSelector(el) {
    if (el.id) return '#' + escCss(el.id)
    var attr = el.getAttribute ? el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') : null
    if (attr) return '[data-testid="' + attr + '"]'
    var name = el.getAttribute ? el.getAttribute('name') : null
    if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]'
    var aria = el.getAttribute ? el.getAttribute('aria-label') : null
    if (aria && aria.length < 60) return el.tagName.toLowerCase() + '[aria-label="' + aria + '"]'
    return cssPath(el)
  }
  function visible(el) {
    var rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return false
    var style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
  }
  function label(el) {
    var text = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'))) || ''
    if (!text) text = el.value && el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent || ''
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 90)
  }
  function rectOf(el) {
    var r = el.getBoundingClientRect()
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height),
      viewport: { w: window.innerWidth, h: window.innerHeight },
    }
  }
  function describeEl(el) {
    return {
      tag: el.tagName.toLowerCase(),
      role: (el.getAttribute && el.getAttribute('role')) || el.tagName.toLowerCase(),
      text: label(el),
      selector: bestSelector(el),
      coords: rectOf(el),
      disabled: el.disabled === true,
      visible: visible(el),
    }
  }

  function candidateList() {
    if (target.role) {
      var role = String(target.role).toLowerCase()
      var roleList = document.querySelectorAll('[role],a[href],button,input,select,textarea,h1,h2,h3,h4,h5,h6,img,summary,label')
      return Array.prototype.filter.call(roleList, function (el) {
        var elRole = ((el.getAttribute && el.getAttribute('role')) || el.tagName.toLowerCase()).toLowerCase()
        if (elRole !== role) return false
        if (!target.name) return true
        return label(el).toLowerCase().indexOf(String(target.name).toLowerCase()) >= 0
      })
    }
    if (target.xpath) {
      var snapshot = document.evaluate(target.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      var nodes = []
      for (var i = 0; i < snapshot.snapshotLength; i++) nodes.push(snapshot.snapshotItem(i))
      return nodes.filter(function (node) { return node && node.nodeType === 1 })
    }
    if (target.selector) {
      try {
        return Array.prototype.slice.call(document.querySelectorAll(target.selector))
      } catch (e) {
        throw new Error('选择器语法错误：' + target.selector + '（' + e.message + '）')
      }
    }
    if (target.text) {
      var query = String(target.text)
      var mode = opts.match || 'contains'
      var re = null
      if (mode === 'regex') {
        try {
          re = new RegExp(query, 'i')
        } catch (e) {
          mode = 'contains'
        }
      }
      var wanted = query.trim().toLowerCase()
      var all = document.querySelectorAll('a,button,input,select,textarea,label,summary,[role],li,td,th,h1,h2,h3,h4,h5,h6,p,span,div,option')
      var exact = []
      var partial = []
      for (var k = 0; k < all.length; k++) {
        var el = all[k]
        var text = label(el)
        if (!text) continue
        var hit = false
        if (re) hit = re.test(text)
        else if (mode === 'exact') hit = text.trim().toLowerCase() === wanted
        else hit = text.toLowerCase().indexOf(wanted) >= 0
        if (!hit) continue
        // 命中「最内层」元素：把包含同样文字的子元素记录丢掉
        var dominated = false
        if (!re) {
          var kids = el.querySelectorAll('*')
          for (var c = 0; c < kids.length; c++) {
            var kidText = label(kids[c]).toLowerCase()
            if (!kidText) continue
            if (mode === 'exact' ? kidText.trim() === wanted : kidText.indexOf(wanted) >= 0) {
              dominated = true
              break
            }
          }
        }
        if (dominated) continue
        if (mode === 'exact') exact.push(el)
        else partial.push(el)
      }
      return mode === 'exact' && exact.length ? exact : partial
    }
    throw new Error('没有给定位条件：selector / text / role(+name) / xpath 至少要有一个')
  }

  var candidates
  try {
    candidates = candidateList()
  } catch (e) {
    return { ok: false, error: e.message }
  }
  if (!candidates.length) {
    return { ok: false, error: '在当前页面找不到匹配元素', matched: 0 }
  }

  // 默认只报「看得到、点得到」的元素：display:none 之类的隐藏节点算进 matched 会骗到调用方
  // （真机踩过：dry_run 明明没点，#later 还是被 find 报成 matched=1，因为它是 display:none）。
  var seen = []
  var hidden = []
  for (var h = 0; h < candidates.length; h++) {
    if (visible(candidates[h])) seen.push(candidates[h])
    else hidden.push(candidates[h])
  }
  var pool = opts.includeHidden ? candidates : seen
  if (!pool.length) {
    return {
      ok: false,
      matched: 0,
      hidden: hidden.length,
      hiddenSelectors: hidden.slice(0, 5).map(bestSelector),
      error: '匹配到 ' + hidden.length + ' 个元素但都不可见（display:none / visibility:hidden / 0×0），点不到；要连隐藏的一起看就加 include_hidden: true',
    }
  }

  var matches = []
  for (var i = 0; i < pool.length && matches.length < max; i++) {
    var el = pool[i]
    var info = describeEl(el)
    info.index = i
    matches.push(info)
  }
  var best = matches[0]
  return {
    ok: true,
    matched: pool.length,
    hidden: hidden.length,
    returned: matches.length,
    matches: matches,
    target: best.selector,
    coords: best.coords,
    text: best.text,
    tag: best.tag,
  }
}

/** 找元素（只找不点）。默认只报可见元素，includeHidden=true 连隐藏的一起报。 */
export async function findElements(session, target = {}, { match = 'contains', limit = 10, includeHidden = false } = {}) {
  return evaluate(session, FIND_FN, [JSON.stringify(target), JSON.stringify({ match, limit, includeHidden })])
}

/* ------------------------------------------------------------------ 点击 / 输入 / 按键 */

const FOCUS_FN = function (targetJson, optsJson) {
  var target = JSON.parse(targetJson)
  var opts = JSON.parse(optsJson)

  function label(el) {
    var text = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'))) || ''
    if (!text) text = el.value && el.tagName === 'INPUT' ? el.value : el.innerText || el.textContent || ''
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 90)
  }

  var el = null
  try {
    if (target.selector) {
      el = document.querySelector(target.selector)
    } else if (target.xpath) {
      el = document.evaluate(target.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    } else if (target.role || target.text) {
      var role = target.role ? String(target.role).toLowerCase() : null
      var wanted = target.name || target.text ? String(target.name || target.text).trim().toLowerCase() : null
      var scope = document.querySelectorAll('[role],a[href],button,input,select,textarea,label,summary,li,td,span,div,p,h1,h2,h3')
      var bestEl = null
      var bestScore = 1e9
      for (var i = 0; i < scope.length; i++) {
        var node = scope[i]
        if (role) {
          var nodeRole = ((node.getAttribute && node.getAttribute('role')) || node.tagName.toLowerCase()).toLowerCase()
          if (nodeRole !== role) continue
        }
        var text = label(node)
        if (wanted && text.toLowerCase().indexOf(wanted) < 0) continue
        if (!wanted && !role) continue
        var score = text.length + node.querySelectorAll('*').length * 40
        if (score < bestScore) {
          bestScore = score
          bestEl = node
        }
      }
      el = bestEl
    }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }

  if (!el) return { ok: false, error: '找不到元素（' + JSON.stringify(target) + '）' }
  if (el.disabled === true) return { ok: false, error: '元素被禁用了', selector: target.selector || null }

  var rect = el.getBoundingClientRect()
  var style = getComputedStyle(el)
  if ((rect.width === 0 && rect.height === 0) || style.display === 'none' || style.visibility === 'hidden') {
    return { ok: false, error: '元素不可见（宽高为 0 或 display/visibility 隐藏）', tag: el.tagName.toLowerCase(), text: label(el) }
  }

  if (opts.scroll !== false) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } catch (e) {
      el.scrollIntoView()
    }
    rect = el.getBoundingClientRect()
  }

  var inView = rect.top >= 0 && rect.left >= 0 && rect.bottom <= window.innerHeight + 1 && rect.right <= window.innerWidth + 1
  var coords = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), w: Math.round(rect.width), h: Math.round(rect.height) }
  if (coords.x < 0 || coords.y < 0) coords.y = Math.max(0, coords.y)

  if (opts.focus) {
    try {
      el.focus({ preventScroll: true })
    } catch (e) {
      el.focus()
    }
  } else {
    // 点击也要有焦点，否则输入框收不到键盘
    try {
      el.focus({ preventScroll: true })
    } catch (e) {}
  }

  var cleared = null
  if (opts.clear) {
    var tag = el.tagName.toLowerCase()
    if (tag === 'input' || tag === 'textarea') {
      var proto = tag === 'input' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
      var setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set
      if (setter) setter.call(el, '')
      else el.value = ''
      el.dispatchEvent(new Event('input', { bubbles: true }))
      cleared = true
    } else if (el.isContentEditable) {
      el.textContent = ''
      el.dispatchEvent(new InputEvent('input', { bubbles: true }))
      cleared = true
    }
  }

  var value = null
  if (opts.withValue) {
    value = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? String(el.value ?? '') : el.isContentEditable ? String(el.textContent ?? '') : null
  }

  return {
    ok: true,
    selector: el.id ? '#' + el.id : null,
    tag: el.tagName.toLowerCase(),
    text: label(el),
    coords: coords,
    inView: inView,
    cleared: cleared,
    value: value,
    editable: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true,
    checked: el.type === 'checkbox' || el.type === 'radio' ? Boolean(el.checked) : undefined,
    href: el.tagName === 'A' ? el.href : undefined,
  }
}

export async function resolveTarget(session, target, options = {}) {
  return evaluate(session, FOCUS_FN, [JSON.stringify(target ?? {}), JSON.stringify(options)])
}

/** 点击：先 scrollIntoView + 取中心坐标，再用真实鼠标事件点下去（元素默认处理、hover、React 都能吃到）。 */
export async function click(session, target = {}, { button = 'left', count = 1, delayMs = 0, dryRun = false, waitAfterMs = 0, clear, withValue, scroll } = {}) {
  const info = await resolveTarget(session, target, { focus: !dryRun, clear, withValue, scroll })
  if (info.ok === false) return { ok: false, error: info.error }
  if (dryRun) return { ok: true, dryRun: true, wouldClick: info }
  if (info.inView === false) return { ok: false, error: `元素滚动后仍在视口外（${info.coords?.x},${info.coords?.y}），页面可能禁止滚动`, element: info }

  const base = { x: info.coords.x, y: info.coords.y, button, clickCount: 1 }
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y })
  if (delayMs > 0) await sleep(delayMs)

  if (count >= 2) {
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, clickCount: 2 })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, clickCount: 2 })
  } else {
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  }

  if (waitAfterMs > 0) await sleep(waitAfterMs)
  const navigated = await evaluateExpression(session, 'location.href').catch(() => null)
  return { ok: true, clicked: info, navigatedTo: navigated && navigated !== info.href ? navigated : undefined }
}

const KEY_MAP = {
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  Home: { keyCode: 36, code: 'Home' },
  End: { keyCode: 35, code: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  Space: { keyCode: 32, code: 'Space', text: ' ' },
}

export async function pressKey(session, key, { modifiers = {} } = {}) {
  const spec = KEY_MAP[key] ?? (/^F\d{1,2}$/.test(key) ? { keyCode: 111 + Number(key.slice(1)), code: key } : null)
  if (!spec) {
    throw new Error(`不认识的按键 ${key}。可用：${Object.keys(KEY_MAP).join(', ')}、F1–F12。要输入文字用 edge_type。`)
  }
  const modifierBits = (modifiers.alt ? 1 : 0) | (modifiers.ctrl ? 2 : 0) | (modifiers.meta ? 4 : 0) | (modifiers.shift ? 8 : 0)
  const common = { key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: modifierBits }
  await session.send('Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', ...common, ...(spec.text ? { text: spec.text } : {}) })
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
  return { ok: true, key, modifiers }
}

/** 输入文本：点/聚焦 → 可选清空 → InsertText → 回读值。 */
export async function typeText(session, { target, text = '', clear = false, submit = false, delayMs = 30, dryRun = false }) {
  let info = null
  if (target && Object.keys(target).length > 0) {
    info = await resolveTarget(session, target, { focus: true, clear, withValue: false })
    if (info.ok === false) return { ok: false, error: info.error }
    if (dryRun) return { ok: true, dryRun: true, wouldTypeInto: info }
    if (info.editable === false && !target.x) {
      return { ok: false, error: `目标不是可输入元素（<${info.tag}>），要发按键用 edge_key`, element: info }
    }
    if (!info.inView) {
      await click(session, target, { withValue: false })
    } else {
      await click(session, target, { clear, withValue: false })
    }
  }

  if (text) {
    if (delayMs > 0 && text.length > 1) {
      // 逐字插入：需要真实 keypress 的输入框（带掩码/自动完成）用得上
      for (const char of text) {
        await session.send('Input.insertText', { text: char })
        await sleep(delayMs)
      }
    } else {
      await session.send('Input.insertText', { text })
    }
  }

  if (submit) await pressKey(session, 'Enter')

  const value = await evaluateExpression(
    session,
    '(()=>{const el=document.activeElement;if(!el)return null;return (el.tagName==="INPUT"||el.tagName==="TEXTAREA")?String(el.value??""):el.isContentEditable?String(el.textContent??""):null})()',
  ).catch(() => null)

  const beforeSubmit = !submit
  return { ok: true, typed: truncate(text, 200), into: info, value, note: beforeSubmit ? undefined : '已回车提交' }
}

/* ------------------------------------------------------------------ 滚动 / 截图 */

export async function scroll(session, { deltaY = 600, deltaX = 0, selector } = {}) {
  if (selector) {
    const info = await resolveTarget(session, { selector }, { focus: false })
    if (info.ok === false) return { ok: false, error: info.error }
    await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: info.coords.x, y: info.coords.y, deltaX, deltaY })
  } else {
    const viewport = await evaluateExpression(session, '({w: innerWidth, h: innerHeight})')
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(viewport.w / 2),
      y: Math.round(viewport.h / 2),
      deltaX,
      deltaY,
    })
  }
  await sleep(150)
  const pos = await evaluateExpression(session, '({y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight - innerHeight)})')
  return { ok: true, scrolled: true, deltaY, ...pos }
}

const EXPAND_FN = function () {
  var height = Math.max(
    document.body ? document.body.scrollHeight : 0,
    document.documentElement ? document.documentElement.scrollHeight : 0,
    document.body ? document.body.offsetHeight : 0,
  )
  var wins = document.querySelectorAll('div,main,section,article')
  for (var i = 0; i < wins.length; i++) {
    var el = wins[i]
    var style = getComputedStyle(el)
    if (!/auto|scroll/.test(style.overflowY)) continue
    if (el.scrollHeight > el.clientHeight + 40) el.style.height = el.scrollHeight + 'px'
  }
  return { layoutHeight: height, viewportHeight: innerHeight, width: Math.max(document.documentElement.scrollWidth, innerWidth) }
}

export async function screenshot(session, { fullPage = false, format = 'jpeg', quality = 70, saveAs, clip, dir } = {}) {
  await session.ensure('Page')
  let metrics = null
  if (fullPage) metrics = await evaluate(session, EXPAND_FN).catch(() => null)

  const params = {
    format: format === 'png' ? 'png' : 'jpeg',
    captureBeyondViewport: Boolean(fullPage),
  }
  if (params.format === 'jpeg') params.quality = Math.min(95, Math.max(10, quality))
  if (clip) params.clip = { x: clip.x ?? 0, y: clip.y ?? 0, width: clip.width, height: clip.height, scale: clip.scale ?? 1 }

  const { data } = await session.send('Page.captureScreenshot', params, { timeoutMs: 60_000 })

  let savedTo = null
  let bytes = null
  if (data) bytes = Math.floor((data.length * 3) / 4)
  if (saveAs && data) {
    const target = path.isAbsolute(saveAs) ? saveAs : path.join(dir ?? process.cwd(), saveAs)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, Buffer.from(data, 'base64'))
    savedTo = target
  }

  return {
    ok: true,
    base64: data,
    mimeType: params.format === 'png' ? 'image/png' : 'image/jpeg',
    bytes,
    savedTo,
    fullPage: Boolean(fullPage),
    layoutHeight: metrics?.layoutHeight,
    viewportHeight: metrics?.viewportHeight,
  }
}

/* ------------------------------------------------------------------ 求值 */

const EVAL_WRAPPER = function (body, argsJson) {
  var args = JSON.parse(argsJson)
  var page = { url: location.href, title: document.title, args: args }
  // 必须用 AsyncFunction：用户脚本里 await 很常见，new Function 会直接 SyntaxError
  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  var fn = new AsyncFunction('args', 'page', '"use strict";' + body)
  return fn(args, page)
}

export async function evaluateUserScript(session, { script, args, timeoutMs = 30_000, returnByValue = true }) {
  if (!script || !String(script).trim()) throw new Error('script 不能为空')
  const source = String(script)
  const looksLikeFunction = /^\s*(async\s+)?(function\b|\([^)]*\)\s*=>|async\s*\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(source)

  const { result, exceptionDetails } = await session.send(
    'Runtime.evaluate',
    {
      expression: looksLikeFunction ? `(${source})(${JSON.stringify(args ?? null)})` : `(${EVAL_WRAPPER})(${JSON.stringify(source)}, ${literal(args ?? null)})`,
      awaitPromise: true,
      returnByValue,
      userGesture: true,
      timeout: timeoutMs,
    },
    { timeoutMs: timeoutMs + 5000 },
  )

  if (exceptionDetails) {
    const message = exceptionDetails.exception?.description ?? exceptionDetails.text ?? '脚本异常'
    return { ok: false, error: compact(message, 800), stack: truncate(exceptionDetails.stackTrace ? JSON.stringify(exceptionDetails.stackTrace, null, 2) : '', 1500) }
  }
  return { ok: true, type: result?.type, value: result?.value, unserializable: result?.value === undefined ? result?.description : undefined }
}

/* ------------------------------------------------------------------ 存储 */

const STORAGE_TARGETS = { local: 'localStorage', session: 'sessionStorage' }

export async function storageAction(session, { area = 'local', op = 'dump', key, value, origin } = {}) {
  const store = STORAGE_TARGETS[area]
  if (!store) throw new Error(`area 只能是 local 或 session，收到 ${area}`)

  if (op === 'dump') {
    const data = await evaluateExpression(session, `(()=>{const out={};for(let i=0;i<${store}.length;i++){const k=${store}.key(i);out[k]=${store}.getItem(k)}return out})()`)
    const entries = Object.entries(data ?? {})
    return { ok: true, area, origin: await evaluateExpression(session, 'location.origin'), count: entries.length, items: entries.map(([k, v]) => ({ key: k, value: truncate(v, 500) })) }
  }
  if (op === 'get') {
    if (!key) throw new Error('get 需要 key')
    const data = await evaluateExpression(session, `${store}.getItem(${JSON.stringify(key)})`)
    return { ok: true, area, key, value: truncate(data, 4000), found: data !== null }
  }
  if (op === 'set') {
    if (!key) throw new Error('set 需要 key')
    await evaluateExpression(session, `${store}.setItem(${JSON.stringify(key)}, ${JSON.stringify(String(value ?? ''))})`)
    return { ok: true, area, key, value: truncate(String(value ?? ''), 500), set: true }
  }
  if (op === 'remove') {
    if (!key) throw new Error('remove 需要 key')
    await evaluateExpression(session, `${store}.removeItem(${JSON.stringify(key)})`)
    return { ok: true, area, key, removed: true }
  }
  if (op === 'clear') {
    await evaluateExpression(session, `${store}.clear()`)
    return { ok: true, area, cleared: true }
  }
  throw new Error(`不支持的 op：${op}（dump/get/set/remove/clear）`)
}

export async function cookieAction(session, { op = 'dump', url, name, value, domain, httpOnly = true, secure = false, sameSite = 'Lax', expires } = {}) {
  await session.ensure('Network')
  const currentUrl = await evaluateExpression(session, 'location.href').catch(() => undefined)

  if (op === 'dump') {
    const { cookies } = await session.send('Network.getCookies', url ? { urls: [url] } : currentUrl ? { urls: [currentUrl] } : {})
    return {
      ok: true,
      forUrl: url ?? currentUrl,
      count: cookies.length,
      cookies: cookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        value: truncate(c.value, 300),
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        session: c.session,
        expires: c.expires > 0 ? new Date(c.expires * 1000).toISOString() : undefined,
      })),
    }
  }
  if (op === 'set') {
    if (!name) throw new Error('set 需要 name')
    const targetUrl = url ?? currentUrl
    if (!targetUrl) throw new Error('set 需要 url（当前页面是 about:blank 之类时给不出来）')
    const result = await session.send('Network.setCookie', {
      name,
      value: String(value ?? ''),
      url: targetUrl,
      domain: domain || undefined,
      path: domain ? '/' : undefined,
      httpOnly: Boolean(httpOnly),
      secure: Boolean(secure),
      sameSite,
      ...(expires ? { expires: Math.floor(new Date(expires).getTime() / 1000) } : {}),
    })
    return { ok: Boolean(result.success), name, url: targetUrl, set: true, note: result.success ? undefined : '浏览器拒绝了这条 cookie（域/属性不匹配）' }
  }
  if (op === 'remove') {
    if (!name) throw new Error('remove 需要 name')
    await session.send('Network.deleteCookies', { name, url: url ?? currentUrl, domain: domain || undefined })
    return { ok: true, name, removed: true }
  }
  if (op === 'clear') {
    await session.send('Network.clearBrowserCookies')
    return { ok: true, cleared: true }
  }
  throw new Error(`不支持的 op：${op}（dump/set/remove/clear）`)
}

/* ------------------------------------------------------------------ 网络 / 控制台 / 性能 */

export async function consoleLog(session, { since, level, limit = 100, clear = false } = {}) {
  await session.ensure('Runtime')
  await session.ensure('Log')
  const all = session.console
  let slice = all
  if (since) {
    const at = new Date(since).getTime()
    slice = all.filter((e) => new Date(e.at).getTime() >= at)
  }
  if (level && level !== 'all') slice = slice.filter((e) => String(e.level).toLowerCase() === String(level).toLowerCase())
  slice = slice.slice(-limit)
  if (clear) session.console = []
  return { ok: true, count: slice.length, cleared: clear, messages: slice }
}

export async function networkLog(session, { since, filter, method, status, limit = 100, details = false, clear = false } = {}) {
  await session.ensure('Network')
  const filterRe = filter ? new RegExp(String(filter), 'i') : null
  let slice = session.network.filter((e) => e.kind === 'network-request')
  if (since) {
    const at = new Date(since).getTime()
    slice = slice.filter((e) => new Date(e.at).getTime() >= at)
  }
  if (filterRe) slice = slice.filter((e) => filterRe.test(e.url ?? ''))
  if (method) slice = slice.filter((e) => String(e.method).toUpperCase() === String(method).toUpperCase())
  if (status) slice = slice.filter((e) => String(e.status ?? '') === String(status) || (String(status).endsWith('xx') && String(e.status ?? '').startsWith(String(status)[0])))
  slice = slice.slice(-limit)
  if (clear) {
    session.network = session.network.filter((e) => e.kind !== 'network-request')
  }
  return {
    ok: true,
    count: slice.length,
    pending: session.network.filter((e) => e.kind === 'network-request' && !e.done).length,
    requests: slice.map((e) => ({
      requestId: e.requestId,
      method: e.method,
      url: truncate(e.url, 300),
      status: e.status,
      type: e.type,
      mimeType: e.mimeType,
      at: e.at,
      done: Boolean(e.done),
      ...(details
        ? {
            requestHeaders: e.headers,
            postData: truncate(e.postData, 2000),
            responseHeaders: e.responseHeaders,
            remoteAddress: e.remoteAddress,
            fromCache: e.fromCache,
          }
        : {}),
    })),
  }
}

export async function networkBody(session, { requestId, url, max = 20000 } = {}) {
  await session.ensure('Network')
  let id = requestId
  if (!id && url) {
    const hit = [...session.network].reverse().find((e) => e.kind === 'network-request' && String(e.url).includes(url))
    if (!hit) throw new Error(`网络记录里找不到匹配 ${url} 的请求，先 edge_network(op="log")`)
    id = hit.requestId
  }
  if (!id) throw new Error('要给 requestId 或者 url')
  const info = session.byRequestId.get(id)
  const { body, base64Encoded } = await session.send('Network.getResponseBody', { requestId: id }, { timeoutMs: 20_000 })
  const isText = !base64Encoded
  return {
    ok: true,
    requestId: id,
    url: truncate(info?.url, 300),
    status: info?.status,
    base64: base64Encoded,
    bytes: body?.length ?? 0,
    body: isText ? truncate(body, max) : undefined,
    note: isText ? undefined : '二进制响应（base64Encoded=true），需要原文请配合 edge_eval 或直接下载',
  }
}

export async function performanceMetrics(session) {
  const { metrics } = await session.send('Performance.enable').then(() => session.send('Performance.getMetrics')).catch(() => ({ metrics: [] }))
  const map = {}
  for (const metric of metrics ?? []) map[metric.name] = metric.value

  const heapBytes =
    map.JSHeapUsedSize ??
    map.JSHeapUsedSizeInBytes ??
    (await evaluateExpression(session, 'performance.memory ? performance.memory.usedJSHeapSize : null').catch(() => null))

  return {
    ok: true,
    heapUsed: typeof heapBytes === 'number' ? heapBytes : undefined,
    heapUsedText: typeof heapBytes === 'number' ? `${(heapBytes / 1048576).toFixed(1)} MB` : undefined,
    nodes: map.Nodes,
    documents: map.Documents,
    frames: map.Frames,
    layoutCount: map.LayoutCount,
    recalcStyleCount: map.RecalcStyleCount,
    listeners: map.JSEventListeners,
    uptime: map.Timestamp,
    metrics: map,
  }
}

export function listListeners(session) {
  return {
    ok: true,
    count: session.listeners.length,
    note: session.listeners.length ? '这些监听器只在当前 MCP 进程生命周期内有效，适合「跑一段脚本观察页面」' : '当前没有监听器',
  }
}

/**
 * 监听器。两种事件名都能用：
 *   - 原始 CDP 事件（Page.loadEventFired / Network.responseReceived / Runtime.consoleAPICalled …）
 *   - 或者别名：Console.message / Network.request / Page.navigated
 */
const EVENT_ALIASES = {
  'Console.message': 'Runtime.consoleAPICalled',
  'Network.request': 'Network.requestWillBeSent',
  'Page.navigated': 'Page.frameNavigated',
}

export function addListener(session, { event, match, limit = 50 } = {}) {
  if (!event || !/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(event)) throw new Error('event 形如 Network.responseReceived / Page.loadEventFired')
  const wanted = EVENT_ALIASES[event] ?? event
  const re = match ? new RegExp(String(match), 'i') : null
  const bucket = []
  const off = session.onEvent((evt) => {
    if (evt.method !== wanted) return
    const serialized = JSON.stringify(evt)
    if (re && !re.test(serialized)) return
    bucket.push({ at: evt.at, params: evt.params })
    if (bucket.length > limit) bucket.splice(0, bucket.length - limit)
  })
  session.listenerScopes = session.listenerScopes ?? new Map()
  const handle = `listener-${session.listenerScopes.size + 1}`
  session.listenerScopes.set(handle, { event: wanted, match, off, bucket, at: new Date().toISOString() })
  return { ok: true, handle, event: wanted, note: '用 edge_listen(op="read", handle=...) 取结果' }
}

export function readListener(session, { handle, history = 30 } = {}) {
  if (!session.listenerScopes?.size) return { ok: false, error: '当前没有监听器，先 edge_listen(op="add")' }
  const key = handle ?? [...session.listenerScopes.keys()][0]
  const entry = session.listenerScopes.get(key)
  if (!entry) return { ok: false, error: `找不到监听器 ${handle}` }
  return { ok: true, handle: key, event: entry.event, match: entry.match, count: entry.bucket.length, events: entry.bucket.slice(-history) }
}

export function removeListener(session, { handle } = {}) {
  if (!session.listenerScopes?.size) return { ok: false, error: '当前没有监听器' }
  const handle2 = handle ?? [...session.listenerScopes.keys()][0]
  const entry = session.listenerScopes.get(handle2)
  if (!entry) return { ok: false, error: `找不到监听器 ${handle2}` }
  entry.off()
  session.listenerScopes.delete(handle2)
  return { ok: true, removed: handle2 }
}

/** 断点 / 响应改写：拦 URL 模式（支持 * 通配），命中就按 rules 返回伪造响应。 */
export async function setMock(session, { patterns, rules = [], remove = false, hitCount = 3, status = 200, body = '', contentType = 'application/json', headers = [] } = {}) {
  if (remove) {
    session.mocks = []
    session.mockHits = 0
    if (session.mockWired) {
      try {
        await session.send('Fetch.disable')
      } catch {}
    }
    return { ok: true, disabled: true }
  }
  if (!patterns?.length) throw new Error('patterns 需要给至少一个 URL 模式，例如 ["*://api.example.com/v1/*"]')

  const normalized = rules.length ? rules : [{ urlPattern: patterns[0], status, body, contentType, headers }]
  const urlPatterns = []
  for (const rule of normalized) {
    const pattern = rule.urlPattern ?? patterns[0]
    urlPatterns.push(pattern.includes('://') ? pattern : `*${pattern.startsWith('/') ? '' : '*/'}${pattern}*`)
  }

  session.mocks = normalized.map((rule, index) => ({ ...rule, urlPattern: urlPatterns[index], hits: 0, maxHits: rule.maxHits ?? hitCount }))
  await wireMocks(session)
  await session.send('Fetch.enable', { patterns: urlPatterns.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })) })

  return {
    ok: true,
    patterns: urlPatterns,
    rules: session.mocks.map((r) => ({
      urlPattern: r.urlPattern,
      status: r.status ?? 200,
      maxHits: r.maxHits,
      bodyPreview: truncate(typeof r.body === 'function' ? '(函数生成的响应)' : String(r.body ?? ''), 200),
    })),
  }
}

/** 挂一次 Fetch.requestPaused 处理器，把命中的请求直接 fulfill。 */
async function wireMocks(session) {
  if (session.mockWired) return
  session.mockWired = true
  session.mockHits = 0
  session.onEvent(async (evt) => {
    if (evt.method !== 'Fetch.requestPaused') return
    const params = evt.params ?? {}
    const rule = matchMock(session, params.request?.url)
    if (!rule) {
      await session.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
      return
    }
    rule.hits += 1
    session.mockHits += 1
    const payload = typeof rule.body === 'function' ? rule.body(params.request) : rule.body
    const responseHeaders = [{ name: 'content-type', value: rule.contentType ?? 'application/json' }, ...(rule.headers ?? [])]
    await session
      .send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: rule.status ?? 200,
        responseHeaders,
        body: Buffer.from(String(payload ?? ''), 'utf8').toString('base64'),
      })
      .catch(() => {})
  })
  await session.ensure('Runtime')
}

/** 看看拦截器有没有真的命中。 */
export function mockStatus(session) {
  return {
    ok: true,
    enabled: Boolean(session.mockWired && session.mocks?.some((r) => r.hits < r.maxHits)),
    hits: session.mockHits ?? 0,
    rules: (session.mocks ?? []).map((r) => ({ urlPattern: r.urlPattern, hits: r.hits, maxHits: r.maxHits, status: r.status ?? 200 })),
  }
}

function matchMock(session, url) {
  if (!url) return null
  for (const rule of session.mocks) {
    if (rule.hits >= rule.maxHits) continue
    if (globMatch(rule.urlPattern, url)) return rule
  }
  return null
}

/** 极简 glob：* 匹配任意字符，? 匹配单字符。 */
export function globMatch(pattern, value) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  try {
    return new RegExp(`^${escaped}$`, 'i').test(value)
  } catch {
    return false
  }
}

/** 原始 CDP 命令。 */
export async function rawCommand(session, { method, params = {}, session_scope = 'page', timeoutMs = 30_000 }) {
  if (!method || !/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(method)) throw new Error('method 形如 Page.captureScreenshot / Target.getTargets')
  if (session_scope === 'browser') {
    return { ok: true, method, scope: 'browser', result: await session.browser.client.send(method, params, { timeoutMs }) }
  }
  return { ok: true, method, scope: 'page', result: await session.send(method, params, { timeoutMs }) }
}

/** 等页面出现文本（eval 之外的便利函数，内部就是轮询）。 */
export async function waitFor(session, { text, selector, timeoutMs = 15_000, pollMs = 250 } = {}) {
  if (!text && !selector) throw new Error('text 和 selector 至少给一个')
  const deadline = Date.now() + timeoutMs
  const started = Date.now()
  while (Date.now() < deadline) {
    const hit = await evaluate(
      session,
      function (needle, sel) {
        var body = document.body ? document.body.innerText || '' : ''
        var textHit = needle ? body.indexOf(needle) >= 0 : true
        var selHit = sel ? Boolean(document.querySelector(sel)) : true
        return { textHit: textHit, selHit: selHit }
      },
      [text ?? null, selector ?? null],
    ).catch(() => null)
    if (hit?.textHit && hit?.selHit) return { ok: true, matched: true, ms: Date.now() - started }
    await sleep(pollMs)
  }
  return { ok: false, matched: false, timedOut: true, ms: Date.now() - started, error: `等了 ${timeoutMs}ms 没等到` }
}

/**
 * 处理未决的 JS 弹窗（alert/confirm/prompt/beforeunload）。
 * 弹窗可能刚被页面 setTimeout 触发、事件还在路上，所以默认先等一小会（waitMs），别急着报「没有弹窗」。
 */
export async function handleDialog(session, { accept = true, promptText, waitMs = 1500 } = {}) {
  await session.ensure('Page')
  const deadline = Date.now() + Math.max(0, waitMs)
  while (!session.dialog && Date.now() < deadline) await sleep(100)

  if (!session.dialog) return { ok: false, error: `等了 ${waitMs}ms 也没有弹窗（页面可能还没触发，或已经被自动处理）` }

  const info = session.dialog
  await session.send('Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined ? { promptText } : {}) })
  // 事件回执（javascriptDialogClosed）也可能已经把 session.dialog 清掉，这里按抓到的快照返回
  if (session.dialog === info) session.dialog = null
  return { ok: true, handled: true, type: info.type, message: compact(info.message, 300), accepted: accept, promptText }
}

export { CdpError }
