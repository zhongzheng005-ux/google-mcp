/**
 * GitHub REST API v3 的轻量只读封装（Node 内置 fetch，零第三方依赖）。
 *
 * 设计目标：把原 github-mcp（GitHub Copilot 托管 readonly 服务）的核心只读能力
 * 直接搬进 google-mcp，这样一个 MCP 同时覆盖 GitHub + Google Workspace + 浏览器。
 *
 * token 只从配置/环境变量读取，绝不出现在返回值、日志或错误里。
 */

const DEFAULT_BASE = 'https://api.github.com'
const SHORT_SHA = 12

function seg(value) {
  return encodeURIComponent(String(value ?? ''))
}

function repoPath(owner, repo, suffix = '') {
  return `/repos/${seg(owner)}/${seg(repo)}${suffix}`
}

function short(sha) {
  return sha ? String(sha).slice(0, SHORT_SHA) : null
}

function decodeBase64(content) {
  if (!content) return ''
  return Buffer.from(String(content).replace(/\s/g, ''), 'base64').toString('utf8')
}

// ---------- 精简映射：避免把 GitHub 的巨大原始 JSON 全塞进模型上下文 ----------
function mapRepo(r) {
  if (!r) return null
  return {
    full_name: r.full_name,
    description: r.description,
    html_url: r.html_url,
    homepage: r.homepage || null,
    language: r.language,
    stargazers_count: r.stargazers_count,
    forks_count: r.forks_count,
    open_issues_count: r.open_issues_count,
    default_branch: r.default_branch,
    private: r.private,
    archived: r.archived,
    updated_at: r.updated_at,
    pushed_at: r.pushed_at,
  }
}

function mapCommit(c) {
  if (!c) return null
  const commit = c.commit ?? {}
  return {
    sha: short(c.sha),
    full_sha: c.sha,
    message: (commit.message ?? '').split('\n')[0],
    author: commit.author?.name ?? c.author?.login ?? null,
    date: commit.author?.date ?? commit.committer?.date ?? null,
    html_url: c.html_url,
    files_changed: Array.isArray(c.files) ? c.files.length : null,
  }
}

function mapBranch(b) {
  return { name: b.name, sha: short(b.commit?.sha), protected: Boolean(b.protected) }
}

function mapIssue(i) {
  if (!i) return null
  return {
    number: i.number,
    title: i.title,
    state: i.state,
    author: i.user?.login ?? null,
    labels: (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
    comments: i.comments,
    html_url: i.html_url,
    created_at: i.created_at,
    updated_at: i.updated_at,
    is_pull_request: Boolean(i.pull_request),
  }
}

function mapPull(p) {
  if (!p) return null
  return {
    number: p.number,
    title: p.title,
    state: p.state,
    author: p.user?.login ?? null,
    head: p.head?.ref ?? null,
    base: p.base?.ref ?? null,
    merged: Boolean(p.merged_at),
    merged_at: p.merged_at ?? null,
    draft: Boolean(p.draft),
    html_url: p.html_url,
    created_at: p.created_at,
  }
}

function mapRelease(r) {
  return {
    tag_name: r.tag_name,
    name: r.name,
    draft: Boolean(r.draft),
    prerelease: Boolean(r.prerelease),
    published_at: r.published_at,
    html_url: r.html_url,
    body: (r.body ?? '').slice(0, 2000),
  }
}

function mapTag(t) {
  return { name: t.name, sha: short(t.commit?.sha), zipball_url: t.zipball_url }
}

function mapTreeEntry(e) {
  return { name: e.name, path: e.path, type: e.type, size: e.size ?? null, sha: short(e.sha) }
}

function mapCodeHit(h) {
  return {
    name: h.name,
    path: h.path,
    repository: h.repository?.full_name ?? null,
    html_url: h.html_url,
  }
}

/**
 * @param {{getToken:()=>string|Promise<string>, fetchFn?:Function, baseUrl?:string}} opts
 */
export function createGitHubApi({ getToken, fetchFn = fetch, baseUrl = DEFAULT_BASE } = {}) {
  async function authToken() {
    const token = typeof getToken === 'function' ? await getToken() : getToken
    if (!token || !String(token).trim()) {
      throw new Error('缺 GitHub token：设置 GITHUB_TOKEN（或 config.json 的 githubToken），或用经典 PAT。')
    }
    return String(token).trim()
  }

  async function request(method, path, { query, body } = {}) {
    const url = new URL(path.startsWith('http') ? path : baseUrl + path)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue
        url.searchParams.set(k, String(v))
      }
    }
    const res = await fetchFn(url.toString(), {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${await authToken()}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'google-mcp-github-bridge',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let data
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    if (!res.ok) {
      const msg = (data && data.message) || (typeof data === 'string' ? data : '') || res.statusText
      throw new Error(`GitHub API ${res.status} ${method} ${path}：${msg}`)
    }
    return data
  }

  const get = (path, query) => request('GET', path, { query })

  return {
    request,
    configured: Boolean(getToken && (typeof getToken === 'function' ? getToken() : getToken)),

    async searchRepositories({ q, sort, order, per_page = 10, page }) {
      const data = await get('/search/repositories', { q, sort, order, per_page, page })
      return { total_count: data.total_count, items: (data.items ?? []).map(mapRepo) }
    },

    async getRepository({ owner, repo }) {
      return mapRepo(await get(repoPath(owner, repo)))
    },

    async listBranches({ owner, repo, per_page = 30, page }) {
      const data = await get(repoPath(owner, repo, '/branches'), { per_page, page })
      return (Array.isArray(data) ? data : []).map(mapBranch)
    },

    async listCommits({ owner, repo, sha, path: filePath, author, since, until, per_page = 10, page }) {
      const data = await get(repoPath(owner, repo, '/commits'), { sha, path: filePath, author, since, until, per_page, page })
      return (Array.isArray(data) ? data : []).map(mapCommit)
    },

    async getCommit({ owner, repo, ref }) {
      return mapCommit(await get(repoPath(owner, repo, `/commits/${seg(ref)}`)))
    },

    async getFile({ owner, repo, path: filePath, ref }) {
      const data = await get(repoPath(owner, repo, `/contents/${String(filePath).split('/').map(seg).join('/')}`), { ref })
      if (Array.isArray(data)) return { type: 'directory', entries: data.map(mapTreeEntry) }
      return {
        type: 'file',
        path: data.path,
        sha: short(data.sha),
        html_url: data.html_url,
        size: data.size,
        encoding: data.encoding,
        text: decodeBase64(data.content),
      }
    },

    async listDirectory({ owner, repo, path: filePath = '', ref }) {
      const suffix = filePath ? `/contents/${String(filePath).split('/').map(seg).join('/')}` : '/contents'
      const data = await get(repoPath(owner, repo, suffix), { ref })
      return (Array.isArray(data) ? data : [data]).map(mapTreeEntry)
    },

    async getReadme({ owner, repo, ref }) {
      const data = await get(repoPath(owner, repo, '/readme'), { ref })
      return { path: data.path, html_url: data.html_url, text: decodeBase64(data.content) }
    },

    async listIssues({ owner, repo, state = 'open', labels, sort, direction, since, per_page = 20, page }) {
      const data = await get(repoPath(owner, repo, '/issues'), { state, labels, sort, direction, since, per_page, page })
      return (Array.isArray(data) ? data : []).filter((i) => !i.pull_request).map(mapIssue)
    },

    async getIssue({ owner, repo, number }) {
      return mapIssue(await get(repoPath(owner, repo, `/issues/${seg(number)}`)))
    },

    async listPulls({ owner, repo, state = 'open', head, base, sort, direction, per_page = 20, page }) {
      const data = await get(repoPath(owner, repo, '/pulls'), { state, head, base, sort, direction, per_page, page })
      return (Array.isArray(data) ? data : []).map(mapPull)
    },

    async getPull({ owner, repo, number }) {
      return mapPull(await get(repoPath(owner, repo, `/pulls/${seg(number)}`)))
    },

    async getPullDiff({ owner, repo, number }) {
      const data = await request('GET', repoPath(owner, repo, `/pulls/${seg(number)}`), {}, )
      // 用 diff media type 单独取 patch（避免把上面 JSON 再取一遍）
      const url = new URL(baseUrl + repoPath(owner, repo, `/pulls/${seg(number)}`))
      const res = await fetchFn(url.toString(), {
        headers: {
          Accept: 'application/vnd.github.diff',
          Authorization: `Bearer ${await authToken()}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'google-mcp-github-bridge',
        },
      })
      const diff = await res.text()
      if (!res.ok) throw new Error(`GitHub API ${res.status} 取 PR diff 失败：${diff.slice(0, 300)}`)
      return {
        number: data.number,
        title: data.title,
        html_url: data.html_url,
        changed_files: data.changed_files,
        additions: data.additions,
        deletions: data.deletions,
        diff: diff.slice(0, 30000),
      }
    },

    async listReleases({ owner, repo, per_page = 10, page }) {
      const data = await get(repoPath(owner, repo, '/releases'), { per_page, page })
      return (Array.isArray(data) ? data : []).map(mapRelease)
    },

    async listTags({ owner, repo, per_page = 30, page }) {
      const data = await get(repoPath(owner, repo, '/tags'), { per_page, page })
      return (Array.isArray(data) ? data : []).map(mapTag)
    },

    async searchCode({ q, per_page = 10, page }) {
      const data = await get('/search/code', { q, per_page, page })
      return { total_count: data.total_count, items: (data.items ?? []).map(mapCodeHit) }
    },

    async searchIssues({ q, sort, order, per_page = 10, page }) {
      const data = await get('/search/issues', { q, sort, order, per_page, page })
      return {
        total_count: data.total_count,
        items: (data.items ?? []).map((i) => ({ ...mapIssue(i), repository_url: i.repository_url })),
      }
    },

    async whoami() {
      const u = await get('/user')
      return { login: u.login, name: u.name, html_url: u.html_url, type: u.type, public_repos: u.public_repos }
    },
  }
}
