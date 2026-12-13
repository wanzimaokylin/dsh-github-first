/**
 * 极小的 GitHub REST 客户端（只依赖 Node 内置 fetch）。
 *
 * 错误被分类而不是直接抛裸错：调用方要能区分「没搜到」「被限流」「网络不通」，
 * 这三者对用户的含义完全不同，尤其不能把「没搜到」说成「没有现成项目」。
 */

export const API = 'https://api.github.com'

export class GitHubError extends Error {
  /**
   * @param {'rate_limited'|'auth'|'network'|'timeout'|'not_found'|'http'|'forbidden'} kind
   * @param {string} message
   * @param {object} [detail]
   */
  constructor(kind, message, detail = {}) {
    super(message)
    this.name = 'GitHubError'
    this.kind = kind
    this.detail = detail
  }
}

export function createClient({ token = '', timeoutMs = 15000, retries = 2 } = {}) {
  return { token, timeoutMs, retries }
}

function headersFor(client, accept) {
  const headers = {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-github-first/0.1',
  }
  if (client.token) headers.Authorization = `Bearer ${client.token}`
  return headers
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 解析 x-ratelimit-*；缺失时返回 undefined。 */
function readRateLimit(headers) {
  const limit = headers.get('x-ratelimit-limit')
  const remaining = headers.get('x-ratelimit-remaining')
  const reset = headers.get('x-ratelimit-reset')
  const retryAfter = headers.get('retry-after')
  if (limit === null && remaining === null && reset === null && retryAfter === null) return undefined
  return {
    limit: limit === null ? undefined : Number(limit),
    remaining: remaining === null ? undefined : Number(remaining),
    resetAt: reset === null ? undefined : new Date(Number(reset) * 1000).toISOString(),
    retryAfterSec: retryAfter === null ? undefined : Number(retryAfter),
  }
}

/**
 * 发一个 GET；网络错误与 5xx 按次数重试，限流与鉴权错误立即失败。
 * @returns {Promise<{data: any, rateLimit?: object}>}
 */
export async function request(client, pathOrUrl, { accept = 'application/vnd.github+json' } = {}) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${API}${pathOrUrl}`
  let lastError
  for (let attempt = 0; attempt <= client.retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: headersFor(client, accept),
        signal: AbortSignal.timeout(client.timeoutMs),
        redirect: 'follow',
      })
      const rateLimit = readRateLimit(response.headers)
      if (response.ok) {
        const text = await response.text()
        if (accept.includes('raw')) return { data: text, rateLimit }
        let data
        try {
          data = text.length === 0 ? null : JSON.parse(text)
        } catch {
          throw new GitHubError('http', `GitHub 返回了无法解析的响应（${response.status}）`, {
            status: response.status,
            body: text.slice(0, 300),
          })
        }
        return { data, rateLimit }
      }
      const body = (await response.text()).slice(0, 500)
      const rateLimited = response.status === 429
        || (response.status === 403 && (rateLimit?.remaining === 0 || rateLimit?.retryAfterSec !== undefined))
      if (rateLimited) {
        throw new GitHubError('rate_limited', 'GitHub API 触发限流', {
          status: response.status,
          rateLimit,
          body,
          authenticated: Boolean(client.token),
        })
      }
      if (response.status === 401) {
        throw new GitHubError('auth', 'GitHub Token 无效或已过期（401）', { status: 401, body })
      }
      if (response.status === 404) {
        throw new GitHubError('not_found', '仓库或资源不存在（404）', { status: 404, body })
      }
      if (response.status === 403) {
        throw new GitHubError('forbidden', 'GitHub 拒绝访问（403），可能是权限不足或触发了反滥用限制', { status: 403, body })
      }
      if (response.status >= 500) {
        lastError = new GitHubError('http', `GitHub 服务端错误（${response.status}）`, { status: response.status, body })
        if (attempt < client.retries) {
          await sleep(400 * (attempt + 1) + Math.floor(Math.random() * 200))
          continue
        }
        throw lastError
      }
      throw new GitHubError('http', `GitHub 请求失败（${response.status}）`, { status: response.status, body })
    } catch (error) {
      if (error instanceof GitHubError) {
        if (error.kind === 'rate_limited' || error.kind === 'auth' || error.kind === 'not_found' || error.kind === 'forbidden') throw error
        if (error.kind === 'http' && attempt < client.retries) {
          lastError = error
          await sleep(400 * (attempt + 1) + Math.floor(Math.random() * 200))
          continue
        }
        throw error
      }
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      const kind = isTimeout ? 'timeout' : 'network'
      const message = isTimeout
        ? `连接 GitHub 超时（${client.timeoutMs}ms）`
        : `无法连接 GitHub：${error?.cause?.code || error?.message || String(error)}`
      lastError = new GitHubError(kind, message)
      if (attempt < client.retries) {
        await sleep(400 * (attempt + 1) + Math.floor(Math.random() * 200))
        continue
      }
      throw lastError
    }
  }
  throw lastError ?? new GitHubError('network', '无法连接 GitHub')
}

/** 搜索仓库。 */
export async function searchRepositories(client, query, { perPage = 10 } = {}) {
  // 不传 sort：GitHub 默认按 best match 排序，比 stars 更能反映与本查询的相关度。
  const params = new URLSearchParams({
    q: query,
    per_page: String(Math.min(30, Math.max(1, perPage))),
  })
  const { data, rateLimit } = await request(client, `/search/repositories?${params.toString()}`)
  return {
    totalCount: typeof data?.total_count === 'number' ? data.total_count : 0,
    items: Array.isArray(data?.items) ? data.items : [],
    rateLimit,
  }
}

export async function getRepository(client, fullName) {
  const { data, rateLimit } = await request(client, `/repos/${encodeFullName(fullName)}`)
  return { repo: data, rateLimit }
}

export async function getReadme(client, fullName, { maxBytes = 6000 } = {}) {
  try {
    const { data } = await request(client, `/repos/${encodeFullName(fullName)}/readme`, {
      accept: 'application/vnd.github.raw+json',
    })
    const text = typeof data === 'string' ? data : ''
    return { available: true, text: text.slice(0, maxBytes), truncated: text.length > maxBytes }
  } catch (error) {
    if (error instanceof GitHubError && (error.kind === 'not_found' || error.kind === 'forbidden' || error.kind === 'http')) {
      return { available: false, text: '', reason: error.message }
    }
    throw error
  }
}

export async function getRecentCommits(client, fullName, { perPage = 3 } = {}) {
  try {
    const { data } = await request(client, `/repos/${encodeFullName(fullName)}/commits?per_page=${perPage}`)
    if (!Array.isArray(data)) return []
    return data.map((entry) => ({
      sha: typeof entry?.sha === 'string' ? entry.sha.slice(0, 7) : '',
      date: entry?.commit?.author?.date ?? entry?.commit?.committer?.date ?? null,
      message: typeof entry?.commit?.message === 'string' ? entry.commit.message.split('\n')[0].slice(0, 120) : '',
    }))
  } catch {
    return []
  }
}

/** 探测常见依赖清单文件是否存在（只用一次 contents 请求拿目录名）。 */
export async function probeManifests(client, fullName) {
  const candidates = ['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'pom.xml', 'Gemfile', 'composer.json', 'Dockerfile', 'docker-compose.yml']
  try {
    const { data } = await request(client, `/repos/${encodeFullName(fullName)}/contents/`)
    if (!Array.isArray(data)) return []
    const names = new Set(data.map((entry) => entry?.name).filter((name) => typeof name === 'string'))
    return candidates.filter((name) => names.has(name))
  } catch {
    return []
  }
}

function encodeFullName(fullName) {
  const value = String(fullName || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  const parts = value.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new GitHubError('http', `仓库名需要 owner/name 形式，收到：${fullName}`)
  }
  return `${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`
}
