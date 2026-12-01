/**
 * GitHub 只读工具集（把原 github-mcp 的能力融进 google-mcp）。
 * 全部是读工具，直接执行；没有任何写操作，因此不需要两步确认。
 * 依赖 ctx.github（createGitHubApi 实例）。
 */

function repoArgs(extra = {}) {
  return {
    type: 'object',
    properties: {
      owner: { type: 'string', description: '仓库所有者（用户或组织）' },
      repo: { type: 'string', description: '仓库名' },
      ...extra,
    },
    required: ['owner', 'repo'],
  }
}

const S = {
  github_status: { type: 'object', properties: {} },
  github_search_repositories: repoArgs({
    q: { type: 'string', description: '搜索关键词，可带 qualifier，如 "repo:owner/name" 或 "stars:>100"' },
    sort: { type: 'string', enum: ['stars', 'forks', 'help-wanted-issues', 'updated'] },
    order: { type: 'string', enum: ['asc', 'desc'] },
    per_page: { type: 'integer' },
    page: { type: 'integer' },
  }),
  github_get_repository: repoArgs(),
  github_list_branches: repoArgs({ per_page: { type: 'integer' }, page: { type: 'integer' } }),
  github_list_commits: repoArgs({
    sha: { type: 'string', description: '分支/标签/SHA，默认分支' },
    path: { type: 'string', description: '只看改动了这个文件的提交' },
    author: { type: 'string' },
    since: { type: 'string', description: 'ISO 时间' },
    until: { type: 'string' },
    per_page: { type: 'integer' },
    page: { type: 'integer' },
  }),
  github_get_commit: repoArgs({ ref: { type: 'string', description: 'SHA / 分支 / 标签' } }),
  github_get_file: repoArgs({
    path: { type: 'string', description: '仓库内文件路径' },
    ref: { type: 'string', description: '分支/标签/SHA，默认分支' },
  }),
  github_list_directory: repoArgs({
    path: { type: 'string', description: '目录路径，留空为根目录' },
    ref: { type: 'string' },
  }),
  github_get_readme: repoArgs({ ref: { type: 'string' } }),
  github_list_issues: repoArgs({
    state: { type: 'string', enum: ['open', 'closed', 'all'] },
    labels: { type: 'string' },
    sort: { type: 'string', enum: ['created', 'updated', 'comments'] },
    direction: { type: 'string', enum: ['asc', 'desc'] },
    since: { type: 'string' },
    per_page: { type: 'integer' },
    page: { type: 'integer' },
  }),
  github_get_issue: repoArgs({ number: { type: 'integer' } }),
  github_list_pulls: repoArgs({
    state: { type: 'string', enum: ['open', 'closed', 'all'] },
    head: { type: 'string' },
    base: { type: 'string' },
    sort: { type: 'string' },
    direction: { type: 'string' },
    per_page: { type: 'integer' },
    page: { type: 'integer' },
  }),
  github_get_pull: repoArgs({ number: { type: 'integer' } }),
  github_get_pull_diff: repoArgs({ number: { type: 'integer' } }),
  github_list_releases: repoArgs({ per_page: { type: 'integer' }, page: { type: 'integer' } }),
  github_list_tags: repoArgs({ per_page: { type: 'integer' }, page: { type: 'integer' } }),
  github_search_code: {
    type: 'object',
    properties: {
      q: { type: 'string', description: '代码搜索语法，如 "repo:owner/name language:js TODO"' },
      per_page: { type: 'integer' },
      page: { type: 'integer' },
    },
    required: ['q'],
  },
  github_search_issues: {
    type: 'object',
    properties: {
      q: { type: 'string', description: 'Issue/PR 搜索语法，如 "repo:owner/name is:issue is:open"' },
      sort: { type: 'string' },
      order: { type: 'string' },
      per_page: { type: 'integer' },
      page: { type: 'integer' },
    },
    required: ['q'],
  },
  github_whoami: { type: 'object', properties: {} },
}

/** 要求 GitHub token 已配置。 */
function needGithub(ctx) {
  if (!ctx.github) throw new Error('GitHub API 未初始化（ctx.github 缺失）。')
  return ctx.github
}

export function buildGitHubTools(ctx) {
  const G = () => needGithub(ctx)
  const tools = {
    github_status: {
      description: '查看 GitHub 只读桥接是否可用（是否配置 token）。只读，不返回 token 值。',
      inputSchema: S.github_status,
      async handler() {
        const configured = Boolean(ctx.config?.githubToken)
        return {
          configured,
          apiBase: ctx.config?.githubApiBase ?? 'https://api.github.com',
          tools: Object.keys(tools).length,
          note: configured ? 'GitHub 只读工具就绪。' : '未配置 GITHUB_TOKEN；设置环境变量或 config.json 的 githubToken 后可用。',
        }
      },
    },
    github_whoami: {
      description: '查看当前 GitHub token 对应的账号（只读）。',
      inputSchema: S.github_whoami,
      async handler() { return G().whoami() },
    },
    github_search_repositories: {
      description: '搜索 GitHub 仓库（只读）。',
      inputSchema: S.github_search_repositories,
      async handler(a) { return G().searchRepositories(a) },
    },
    github_get_repository: {
      description: '读取一个仓库的元数据（只读）。',
      inputSchema: S.github_get_repository,
      async handler(a) { return G().getRepository(a) },
    },
    github_list_branches: {
      description: '列出仓库分支（只读）。',
      inputSchema: S.github_list_branches,
      async handler(a) { return G().listBranches(a) },
    },
    github_list_commits: {
      description: '列出提交历史（只读，支持 sha/path/author/since/until 过滤）。',
      inputSchema: S.github_list_commits,
      async handler(a) { return G().listCommits(a) },
    },
    github_get_commit: {
      description: '读取单个提交详情（只读）。',
      inputSchema: S.github_get_commit,
      async handler(a) { return G().getCommit(a) },
    },
    github_get_file: {
      description: '读取仓库中一个文件的内容（只读，二进制会提示）。',
      inputSchema: S.github_get_file,
      async handler(a) { return G().getFile(a) },
    },
    github_list_directory: {
      description: '列出仓库中一个目录的内容（只读）。',
      inputSchema: S.github_list_directory,
      async handler(a) { return G().listDirectory(a) },
    },
    github_get_readme: {
      description: '读取仓库 README（只读）。',
      inputSchema: S.github_get_readme,
      async handler(a) { return G().getReadme(a) },
    },
    github_list_issues: {
      description: '列出仓库 Issue（只读，不含 PR）。',
      inputSchema: S.github_list_issues,
      async handler(a) { return G().listIssues(a) },
    },
    github_get_issue: {
      description: '读取单个 Issue（只读）。',
      inputSchema: S.github_get_issue,
      async handler(a) { return G().getIssue(a) },
    },
    github_list_pulls: {
      description: '列出 Pull Request（只读）。',
      inputSchema: S.github_list_pulls,
      async handler(a) { return G().listPulls(a) },
    },
    github_get_pull: {
      description: '读取单个 Pull Request（只读）。',
      inputSchema: S.github_get_pull,
      async handler(a) { return G().getPull(a) },
    },
    github_get_pull_diff: {
      description: '读取 Pull Request 的 diff/patch（只读，截断到 30000 字符）。',
      inputSchema: S.github_get_pull_diff,
      async handler(a) { return G().getPullDiff(a) },
    },
    github_list_releases: {
      description: '列出 Release（只读）。',
      inputSchema: S.github_list_releases,
      async handler(a) { return G().listReleases(a) },
    },
    github_list_tags: {
      description: '列出 Tag（只读）。',
      inputSchema: S.github_list_tags,
      async handler(a) { return G().listTags(a) },
    },
    github_search_code: {
      description: '搜索代码（只读，需 GitHub 代码搜索权限）。',
      inputSchema: S.github_search_code,
      async handler(a) { return G().searchCode(a) },
    },
    github_search_issues: {
      description: '跨仓库搜索 Issue/PR（只读）。',
      inputSchema: S.github_search_issues,
      async handler(a) { return G().searchIssues(a) },
    },
  }
  return tools
}

export const GITHUB_TOOL_NAMES = buildGitHubTools({ config: {}, github: null })
