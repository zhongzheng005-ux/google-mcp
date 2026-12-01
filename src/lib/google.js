/**
 * Google APIs 的薄 REST 封装（用内置 fetch，不引 googleapis 大包）。
 *
 * 所有请求都通过 createGoogleApi 注入的 getAccessToken 拿 token；token 过期由
 * OAuth 层自动刷新。响应非 2xx 时抛带状态与 Google error message 的 Error，
 * 让工具层能给出可读报错而不是一堆 stack。
 */

function trim(value, max) {
  if (typeof value !== 'string') return value
  return value.length > max ? value.slice(0, max) : value
}

export function createGoogleApi({ getAccessToken, fetchFn = fetch, userInfoUrl }) {
  /** 统一发请求，解析 JSON（有些端点返回空 body，返回 {}）。 */
  async function request(url, { method = 'GET', headers = {}, body, raw = false } = {}) {
    const token = await getAccessToken()
    const res = await fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body,
    })
    if (!res.ok) {
      let detail = ''
      try {
        const data = await res.json()
        detail = data?.error?.message ?? data?.error ?? ''
      } catch { /* ignore */ }
      throw new Error(`Google API ${res.status}：${trim(detail, 300)}`)
    }
    if (raw) return res
    const text = await res.text()
    if (!text) return {}
    try { return JSON.parse(text) } catch { return { raw: trim(text, 2000) } }
  }

  // ---------- Gmail ----------
  const gmail = {
    /** 搜邮件。q 用 Gmail 搜索语法（from:, subject:, after:, is:unread 等）。 */
    async search({ q = '', maxResults = 10, pageToken, labelIds }) {
      const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages')
      url.searchParams.set('maxResults', String(Math.min(Math.max(Number(maxResults) || 10, 1), 100)))
      if (q) url.searchParams.set('q', String(q))
      if (pageToken) url.searchParams.set('pageToken', String(pageToken))
      if (Array.isArray(labelIds)) for (const id of labelIds) url.searchParams.append('labelIds', String(id))
      const data = await request(url.toString())
      return {
        messages: (data.messages ?? []).map((m) => {
          const out = { id: m.id }
          if (m.threadId !== undefined) out.threadId = m.threadId
          return out
        }),
        nextPageToken: data.nextPageToken,
        resultSizeEstimate: data.resultSizeEstimate,
      }
    },

    /** 读一封邮件：元数据 + 正文（优先 text/plain，否则把 html 去标签）。 */
    async get({ id, format = 'full' }) {
      if (!id) throw new Error('缺邮件 id')
      const data = await request(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=${encodeURIComponent(format)}`,
      )
      const headers = {}
      for (const h of data.payload?.headers ?? []) headers[h.name] = h.value
      let body = ''
      let truncated = false
      const parts = []
      const walk = (p) => {
        if (!p) return
        if (p.parts?.length) p.parts.forEach(walk)
        else if (p.mimeType === 'text/plain' || p.mimeType === 'text/html') parts.push(p)
      }
      walk(data.payload)
      const plain = parts.find((p) => p.mimeType === 'text/plain')
      const chosen = plain ?? parts[0]
      if (chosen?.body?.data) {
        ({ text: body, truncated } = trim(decodeBase64Url(chosen.body.data), 50_000))
      }
      return {
        id: data.id,
        threadId: data.threadId,
        labelIds: data.labelIds ?? [],
        from: headers.From ?? headers.from,
        to: headers.To ?? headers.to,
        subject: headers.Subject ?? headers.subject,
        date: headers.Date ?? headers.date,
        body,
        bodyTruncated: truncated,
        snippet: data.snippet,
      }
    },

    /** 发邮件。raw 必须是 RFC2822 邮件的 base64url 编码。 */
    async send({ raw }) {
      if (!raw || typeof raw !== 'string') throw new Error('缺 raw（base64url 编码的 RFC2822 邮件）')
      const data = await request('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw }),
      })
      return { id: data.id, threadId: data.threadId, labelIds: data.labelIds ?? [] }
    },
  }

  // ---------- Drive ----------
  const drive = {
    /** 搜文件。query 用 Drive q 语法，例如 "name contains '报告' and mimeType != ..."。 */
    async search({ query = '', pageSize = 20, pageToken, fields }) {
      const url = new URL('https://www.googleapis.com/drive/v3/files')
      url.searchParams.set('pageSize', String(Math.min(Math.max(Number(pageSize) || 20, 1), 100)))
      url.searchParams.set('fields', fields ?? 'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,parents)')
      if (query) url.searchParams.set('q', String(query))
      if (pageToken) url.searchParams.set('pageToken', String(pageToken))
      const data = await request(url.toString())
      return { files: data.files ?? [], nextPageToken: data.nextPageToken }
    },

    /** 读文件元数据。 */
    async get({ fileId }) {
      if (!fileId) throw new Error('缺 fileId')
      const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`)
      url.searchParams.set('fields', 'id,name,mimeType,size,modifiedTime,createdTime,webViewLink,description,parents')
      return request(url.toString())
    },

    /** 导出 Google 原生文档为纯文本（Docs 导出 txt；Sheets 导出 csv）。 */
    async exportText({ fileId, mimeType = 'text/plain' }) {
      if (!fileId) throw new Error('缺 fileId')
      const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export`)
      url.searchParams.set('mimeType', mimeType)
      const res = await request(url.toString(), { raw: true })
      const text = await res.text()
      const { text: clipped, truncated } = trim(text, 60_000)
      return { text: clipped, truncated, mimeType }
    },
  }

  // ---------- Calendar ----------
  const calendar = {
    async list({ maxResults = 20, pageToken } = {}) {
      const url = new URL('https://www.googleapis.com/calendar/v3/users/me/calendarList')
      url.searchParams.set('maxResults', String(Math.min(Math.max(Number(maxResults) || 20, 1), 250)))
      if (pageToken) url.searchParams.set('pageToken', String(pageToken))
      const data = await request(url.toString())
      return {
        items: (data.items ?? []).map((c) => ({ id: c.id, summary: c.summary, description: c.description, timeZone: c.timeZone, accessRole: c.accessRole, primary: c.primary })),
        nextPageToken: data.nextPageToken,
      }
    },

    /** 列事件。timeMin/timeMax 用 RFC3339（如 2026-01-01T00:00:00Z）。 */
    async events({ calendarId = 'primary', timeMin, timeMax, maxResults = 20, pageToken, q, singleEvents = true, orderBy = 'startTime' }) {
      const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`)
      url.searchParams.set('maxResults', String(Math.min(Math.max(Number(maxResults) || 20, 1), 250)))
      url.searchParams.set('singleEvents', String(Boolean(singleEvents)))
      if (orderBy) url.searchParams.set('orderBy', orderBy)
      if (timeMin) url.searchParams.set('timeMin', timeMin)
      if (timeMax) url.searchParams.set('timeMax', timeMax)
      if (pageToken) url.searchParams.set('pageToken', String(pageToken))
      if (q) url.searchParams.set('q', String(q))
      const data = await request(url.toString())
      return {
        items: (data.items ?? []).map(summarizeEvent),
        nextPageToken: data.nextPageToken,
      }
    },

    async insert({ calendarId = 'primary', event }) {
      if (!event?.summary) throw new Error('事件缺 summary（标题）')
      if (!event?.start || !event?.end) throw new Error('事件缺 start / end（RFC3339 或 {date}）')
      return request(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      })
    },

    async patch({ calendarId = 'primary', eventId, changes }) {
      if (!eventId) throw new Error('缺 eventId')
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('changes 必须是对象')
      return request(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      })
    },

    async delete({ calendarId = 'primary', eventId }) {
      if (!eventId) throw new Error('缺 eventId')
      await request(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' })
      return { deleted: true, eventId }
    },
  }

  async function userInfo() {
    return request(userInfoUrl)
  }

  return { request, gmail, drive, calendar, userInfo }
}

function summarizeEvent(e) {
  return {
    id: e.id,
    summary: e.summary,
    description: e.description,
    location: e.location,
    status: e.status,
    start: e.start,
    end: e.end,
    htmlLink: e.htmlLink,
    attendees: e.attendees?.map((a) => a.email),
  }
}

/** Gmail 的 body.data 是 base64url。 */
export function decodeBase64Url(data) {
  if (!data) return ''
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  try {
    return Buffer.from(padded, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

/** 构造一封 RFC2822 邮件并返回 base64url（发给 Gmail API 的 raw 字段）。 */
export function buildRawMessage({ to, cc, bcc, subject, body, from }) {
  if (!to) throw new Error('缺收件人 to')
  if (!body) throw new Error('缺正文 body')
  const lines = [
    `To: ${to}`,
    cc ? `Cc: ${cc}` : null,
    bcc ? `Bcc: ${bcc}` : null,
    from ? `From: ${from}` : null,
    `Subject: ${String(subject ?? '').replace(/[\r\n]/g, ' ')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(body), 'utf8').toString('base64'),
  ].filter((x) => x !== null)
  const raw = lines.join('\r\n')
  return Buffer.from(raw, 'utf8').toString('base64url')
}
