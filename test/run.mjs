/**
 * 四个场景的离线测试：不访问真实 GitHub，用 fetch mock 覆盖
 * 「找到成品 / 找到可二开项目 / 无合适项目 / GitHub 无法访问」，
 * 外加限流与配置读写。运行方式见 README。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-github-first-test-'))
process.env.DSH_PROFILE_DIR = tmpProfile
// dataDir() 只在目录确实是一个 profile 根（含 package.json）时才用它。
fs.writeFileSync(path.join(tmpProfile, 'package.json'), '{"name":"dsh-github-first-test-profile"}\n', 'utf8')

const { apply } = await import('../index.js')
const { loadConfig, patchConfig } = await import('../lib/config.js')

const registered = []
const sections = []
const ctx = {
  tools: { register: (definition) => registered.push(definition) },
  systemPrompt: {
    section: (value) => sections.push(value),
    getSectionOrder: () => 1000,
  },
  effect: (factory) => factory(),
}
apply(ctx)

const byName = new Map(registered.map((definition) => [definition.name, definition]))
const search = byName.get('github_first_search')
const inspect = byName.get('github_first_inspect')
const decide = byName.get('github_first_decide')
const configTool = byName.get('github_first_config')
const historyTool = byName.get('github_first_history')

assert.ok(search && inspect && decide && configTool && historyTool, '五个工具都应注册')
assert.equal(sections.length, 1, '应注册一段系统提示词')
assert.match(sections[0].text, /GitHub 优先/, '提示词应包含 GitHub 优先流程')

/** 造一个最小 Response。 */
function response(data, { status = 200, headers = {} } = {}) {
  const normalized = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (key) => normalized.get(String(key).toLowerCase()) ?? null },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data)
    },
    async json() {
      return data
    },
  }
}

const repoA = {
  id: 1,
  full_name: 'acme/markdown-editor',
  html_url: 'https://github.com/acme/markdown-editor',
  description: 'A minimal markdown editor for the web',
  language: 'TypeScript',
  stargazers_count: 4200,
  forks_count: 320,
  open_issues_count: 12,
  pushed_at: new Date(Date.now() - 20 * 86_400_000).toISOString(),
  created_at: '2023-01-01T00:00:00Z',
  license: { spdx_id: 'MIT' },
  archived: false,
  topics: ['markdown', 'editor'],
  default_branch: 'main',
}

const repoB = {
  id: 2,
  full_name: 'old/half-tool',
  html_url: 'https://github.com/old/half-tool',
  description: 'An abandoned markdown parser that only implements the tokenizer',
  language: 'JavaScript',
  stargazers_count: 8,
  forks_count: 1,
  open_issues_count: 40,
  pushed_at: '2021-05-01T00:00:00Z',
  created_at: '2019-01-01T00:00:00Z',
  license: null,
  archived: true,
  topics: [],
  default_branch: 'master',
}

/** 场景 1：找到成品。 */
{
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/search/repositories') {
      return response({ total_count: 1, items: [repoA] }, { headers: { 'x-ratelimit-remaining': '59', 'x-ratelimit-limit': '60' } })
    }
    if (url.pathname === '/repos/acme/markdown-editor') return response(repoA)
    if (url.pathname.endsWith('/readme')) return response('# Markdown Editor\n\nA tiny editor.', { headers: { 'content-type': 'text/plain' } })
    if (url.pathname.endsWith('/commits')) return response([{ sha: 'abcdef1234567', commit: { author: { date: '2026-12-01T00:00:00Z' }, message: 'fix: caret' } }])
    if (url.pathname.endsWith('/contents/')) return response([{ name: 'package.json' }, { name: 'README.md' }])
    return response({ message: 'unexpected' }, { status: 404 })
  }

  const result = await search.execute({ task: '做一个网页版的 markdown 编辑器', keywords: ['markdown editor'] })
  assert.equal(result.status, 'ok')
  assert.match(result.text, /搜索完成/)
  assert.match(result.text, /https:\/\/github\.com\/acme\/markdown-editor/)
  assert.match(result.text, /MIT/)

  const detail = await inspect.execute({ repo: 'acme/markdown-editor' })
  assert.equal(detail.status, 'ok')
  assert.match(detail.text, /package\.json/)
  assert.match(detail.text, /README 节选/)

  const decision = await decide.execute({ task: 'markdown 编辑器', decision: 'reuse', reason: '功能与许可证都符合，直接安装即可', candidates: ['acme/markdown-editor'] })
  assert.equal(decision.status, 'ok')
  assert.match(decision.text, /直接复用/)
  console.log('PASS 场景1 找到成品 → reuse')
}

/** 场景 2：找到可二开的项目；关闭自动二开时拦下。 */
{
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/search/repositories') return response({ total_count: 1, items: [repoB] })
    if (url.pathname === '/repos/old/half-tool') return response(repoB)
    if (url.pathname.endsWith('/readme')) return response('# half-tool\n\nOnly implements the parser half.', { headers: { 'content-type': 'text/plain' } })
    if (url.pathname.endsWith('/commits')) return response([])
    if (url.pathname.endsWith('/contents/')) return response([{ name: 'requirements.txt' }])
    return response({ message: 'unexpected' }, { status: 404 })
  }

  patchConfig({ allowAutoSecondaryDev: false })
  const result = await search.execute({ task: '做一个 markdown 解析工具' })
  assert.equal(result.status, 'ok')
  assert.match(result.text, /风险提示/)

  const detail = await inspect.execute({ repo: 'old/half-tool' })
  assert.match(detail.text, /已归档/)
  assert.match(detail.text, /没有许可证/)

  const blocked = await decide.execute({ task: 'markdown 解析工具', decision: 'fork', reason: '解析部分可复用，补一个导出模块', candidates: ['old/half-tool'] })
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.text, /不允许自动进入二次开发/)

  patchConfig({ allowAutoSecondaryDev: true })
  const allowed = await decide.execute({ task: 'markdown 解析工具', decision: 'fork', reason: '解析部分可复用，补一个导出模块', candidates: ['old/half-tool'] })
  assert.equal(allowed.status, 'ok')
  assert.match(allowed.text, /二次开发/)
  console.log('PASS 场景2 可二开项目 → fork（含自动二开开关）')
}

/** 场景 3：搜索完成但没有合适项目。 */
{
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/search/repositories') return response({ total_count: 0, items: [] })
    return response({ message: 'unexpected' }, { status: 404 })
  }
  const result = await search.execute({ task: '写一个内部用的极简 csv 脱敏脚本' })
  assert.equal(result.status, 'empty')
  assert.match(result.text, /搜索完成（无匹配结果）/)
  const decision = await decide.execute({ task: 'csv 脱敏脚本', decision: 'build', reason: 'GitHub 上没有满足脱敏规则与离线要求的项目', candidates: [] })
  assert.match(decision.text, /自行实现/)
  console.log('PASS 场景3 无合适项目 → build')
}

/** 场景 4：GitHub 无法访问。 */
{
  globalThis.fetch = async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }
  const result = await search.execute({ task: '做一个 webhook 转发服务' })
  assert.equal(result.status, 'unfinished')
  assert.match(result.text, /搜索未完成/)
  assert.doesNotMatch(result.text, /没有找到相关仓库/)
  console.log('PASS 场景4 GitHub 不可达 → unfinished（不谎称没有成品）')
}

/** 附加：限流。 */
{
  globalThis.fetch = async () => response({ message: 'API rate limit exceeded' }, {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '60', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) },
  })
  const result = await search.execute({ task: '做一个 RSS 阅读器' })
  assert.equal(result.status, 'unfinished')
  assert.match(result.text, /限流/)
  console.log('PASS 附加场景 限流 → unfinished（带重置时间提示）')
}

/** 配置与记录。 */
{
  patchConfig({ enabled: true, maxCandidates: 3, token: 'ghp_secrettoken123456' })
  const view = await configTool.execute({ action: 'get' })
  assert.doesNotMatch(view.text, /ghp_secrettoken123456/, '配置输出不能泄漏 token 明文')
  assert.match(view.text, /tokenMasked/)
  assert.equal(loadConfig().maxCandidates, 3)

  const records = await historyTool.execute({ limit: 20 })
  assert.equal(records.status, 'ok')
  assert.match(records.text, /检索|决策/)
  console.log('PASS 配置读写与记录（token 已掩码）')
}

fs.rmSync(tmpProfile, { recursive: true, force: true })
console.log('\nALL TESTS PASSED')
