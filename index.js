/**
 * dsh-github-first — GitHub 优先开发助手。
 *
 * 两件事：
 * 1) 往系统提示词里加一段流程约束：技术开发任务动手前先检索 GitHub，
 *    再在「复用 / 二开 / 自研」里选一条并说明理由。
 * 2) 提供四个工具：检索、单仓库核验、记录决策、读写配置。
 *
 * 不依赖 cordis Config schema 与任何 @deepseek-ai/* 运行时包：
 * 配置走 profile 数据目录下的 config.json，HTTP 走内置 fetch，
 * 这样升级 DSH 时插件不会因为 schema/依赖变化而加载失败。
 */

import { configPath, loadConfig, publicConfig, patchConfig, resetConfig, resolveToken } from './lib/config.js'
import { createClient, getReadme, getRecentCommits, getRepository, probeManifests, searchRepositories, GitHubError } from './lib/github.js'
import {
  buildQueries,
  daysSince,
  extractKeywords,
  formatCandidate,
  formatDecision,
  formatSearchReport,
  isAwesomeList,
  maintenanceLabel,
  scoreRepo,
  truncate,
} from './lib/format.js'
import { appendHistory, clearHistory, historyFile, readHistory } from './lib/history.js'

export const name = 'dsh-github-first'
export const inject = ['tools', 'systemPrompt']

const SECTION_NAME = 'github-first:workflow'
const SECTION_ORDER_GAP = 120

const INSTRUCTION = `# GitHub 优先开发助手

当任务属于「开发软件、脚本、工具、网站、插件、自动化流程或其他技术项目」时，动手之前先走 GitHub 优先流程；普通聊天、翻译、润色、资料查询、解释概念不触发。

## 流程

1. 调用 \`github_first_search\`，传入原始任务描述；可以同时给 2~6 个英文关键词（工具会自动补充常见同义词）。
2. 从结果里挑 3~5 个最相关的候选，必要时用 \`github_first_inspect\` 核验 README、依赖清单、许可证、最近提交与归档状态。不要仅凭仓库名、搜索结果摘要或 Star 数判断是否合适。
3. 用 \`github_first_decide\` 记录结论：\`reuse\`（直接复用）、\`fork\`（二次开发）、\`build\`（自行实现），并写清理由。若候选部分符合，优先 \`fork\` 并说明要改的模块。
4. 先输出这段固定格式，再继续完成原任务，不要让用户重复确认：
   - 搜索状态；
   - 使用的关键词；
   - 最相关的候选项目及链接；
   - 最终结论：直接复用 / 二次开发 / 自行实现；
   - 选择该方案的主要原因。

## 失败与空结果

- 工具返回 \`status: "unfinished"\` 表示搜索没有完成（网络不通、GitHub 被限流、Token 失效等）。此时必须明说「检索未完成，暂时无法判断是否已有现成项目」，**不能**表述成「没有现成项目」；保留原任务上下文，并给出重试或手动搜索方式（如让用户直接访问 https://github.com/search?q=...）。
- 返回 \`status: "empty"\` 才是「搜索完成但没有匹配」。可以换关键词再试一次，仍为空时说明已有候选为什么不符合需求，再自行实现。
- 返回 \`status: "disabled"\` 表示用户关闭了自动搜索：此时按用户设置直接开发，不要反复调用工具。

## 安全

- 不自动执行来源不明的代码、安装脚本或命令；涉及不受信任的代码、账号授权、访问令牌、付费服务或许可证冲突时，先征求用户确认。
- 候选项目的许可证必须如实转述（MIT / Apache-2.0 / GPL 等）；\`未标注\` 就写未标注，不要猜。
- 不要把 GitHub Token 写进回答、代码或提交内容。

## 配置

\`github_first_config\` 可读写：enabled（自动搜索开关）、token（GitHub Token，可用环境变量 GITHUB_TOKEN/GH_TOKEN 代替）、maxCandidates（候选数量）、preferMaintained（是否偏好近期维护）、allowAutoSecondaryDev（是否允许自动进入二开）、keepHistory（是否保留搜索记录）、minStars、requestTimeoutMs、retries。\`allowAutoSecondaryDev\` 为 false 时，遇到部分符合的项目要先停下来征求用户同意，不要直接开始二开。`

/** 工具返回值统一形状：text 给模型，其余字段给程序。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '面向模型的 Markdown 结果' },
    status: { type: 'string', description: 'ok / empty / unfinished / disabled / blocked' },
  },
  required: ['text'],
  additionalProperties: true,
}

/**
 * 工具结果的渲染函数必须返回 content blocks（`[{ type: 'text', text }]`），
 * 与内置工具一致；直接返回字符串会让结果管线在 `.some()` 上崩溃。
 */
function render(args, value) {
  return [
    {
      type: 'text',
      text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2),
    },
  ]
}

function tool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render },
    execute,
  }
}

/** 由配置构造客户端；token 只进内存。 */
function clientFrom(config) {
  const { token } = resolveToken(config)
  return createClient({
    token,
    timeoutMs: config.requestTimeoutMs,
    retries: config.retries,
  })
}

function describeError(error) {
  if (!(error instanceof GitHubError)) return error instanceof Error ? error.message : String(error)
  switch (error.kind) {
    case 'rate_limited': {
      const reset = error.detail?.rateLimit?.resetAt
      const authed = error.detail?.authenticated
      return `GitHub API 限流${authed ? '' : '（当前未配置 Token，未认证请求每小时只有 60 次）'}${reset ? `，配额重置于 ${reset}` : ''}`
    }
    case 'auth':
      return 'GitHub Token 无效或已过期，请到 github_first_config 检查 token，或改用环境变量 GITHUB_TOKEN'
    case 'network':
      return `无法连接 GitHub（${error.message}）`
    case 'timeout':
      return `连接 GitHub 超时（${error.message}）`
    case 'not_found':
      return '仓库不存在，或它是私有仓库（当前凭据无权访问）'
    case 'forbidden':
      return 'GitHub 拒绝访问（403），可能是权限不足或触发了反滥用限制'
    default:
      return error.message
  }
}

/** 维护度与热度：相关度相同时用来打破平局。 */
function popularityScore(repo, preferMaintained) {
  return (() => {
    let value = 0
    if (repo.archived) value -= 1000
    const days = daysSince(repo.pushed_at)
    if (preferMaintained) {
      if (days <= 90) value += 300
      else if (days <= 365) value += 200
      else if (days <= 730) value += 50
      else value -= 100
    }
    value += Math.log10((repo.stargazers_count ?? 0) + 10) * 20
    if (repo.license) value += 10
    return value
  })()
}

/** 检索工具的实现。 */
async function runSearch(args) {
  const config = loadConfig()
  if (!config.enabled) {
    return {
      status: 'disabled',
      text: formatSearchReport({
        status: 'disabled',
        queries: [],
        keywords: [],
        candidates: [],
        note: '自动 GitHub 搜索已被用户关闭（config.enabled=false）。按用户设置直接开发；需要恢复时调用 github_first_config 把 enabled 设为 true。',
      }),
    }
  }

  const task = String(args?.task ?? '').trim()
  if (!task) throw new Error('task 不能为空：请传入原始开发需求描述')

  const extracted = extractKeywords(task, Array.isArray(args?.keywords) ? args.keywords : [])
  // strong 是领域词（模型给的短语 + 中文技术名词映射），weak 是宽泛 token。
  const keywords = extracted.strong.length > 0 ? extracted.strong : extracted.weak
  const scoringKeywords = [...extracted.strong, ...extracted.weak]
  const language = String(args?.language ?? '').trim()
  if (keywords.length === 0) {
    return {
      status: 'unfinished',
      text: formatSearchReport({
        status: 'unfinished',
        queries: [],
        keywords: [],
        candidates: [],
        note: '没能从任务描述里提取出可用关键词。请补充 2~6 个英文技术名词后重试（例如 "markdown editor"、"web crawler"），或直接说明允许自行实现。',
      }),
    }
  }

  const queries = buildQueries(keywords, { language, limit: 3 })
  const client = clientFrom(config)
  const limit = Math.max(1, Math.min(10, Number(args?.limit) || config.maxCandidates))
  const collected = new Map()
  const failures = []
  let rateLimit
  let totalCount

  for (const query of queries) {
    try {
      const result = await searchRepositories(client, query, { perPage: 10 })
      totalCount = Math.max(totalCount ?? 0, result.totalCount)
      if (result.rateLimit) rateLimit = result.rateLimit
      for (const item of result.items) {
        if (item?.full_name) collected.set(item.id ?? item.full_name, item)
      }
      if (collected.size >= limit * 4) break
    } catch (error) {
      failures.push({ query, error })
      if (error instanceof GitHubError && (error.kind === 'rate_limited' || error.kind === 'auth')) break
    }
  }

  const minStars = Number(config.minStars) || 0
  // 相关性门槛：至少覆盖 25% 的关键词，且至少有一次整段命中（score>=1）。
  const scored = []
  for (const repo of collected.values()) {
    if ((repo.stargazers_count ?? 0) < minStars) continue
    if (isAwesomeList(repo)) continue
    const match = scoreRepo(repo, scoringKeywords)
    if (match.score < 1 || match.ratio < 0.25) continue
    scored.push({ ...repo, __match: match })
  }
  const ranked = scored
    .sort((a, b) => {
      const ratioDiff = b.__match.ratio - a.__match.ratio
      if (Math.abs(ratioDiff) > 0.01) return ratioDiff
      return popularityScore(b, config.preferMaintained !== false) - popularityScore(a, config.preferMaintained !== false)
    })
    .slice(0, limit)

  const allFailed = failures.length === queries.length
  const status = allFailed ? 'unfinished' : ranked.length > 0 ? 'ok' : 'empty'
  const note = allFailed
    ? `${describeError(failures[0].error)}。本次检索未完成，不能据此判断「没有现成项目」。`
    : failures.length > 0
      ? `部分查询失败：${failures.map((entry) => describeError(entry.error)).join('；')}`
      : ranked.length === 0 && collected.size > 0
        ? `GitHub 上有 ${collected.size} 个含相关词的仓库，但没有一个在名称/描述/主题里覆盖足够多的关键词（可能是泛词命中）。建议换更具体的英文关键词（例如加上领域名、技术栈或产品名）后重试。`
        : undefined

  const text = formatSearchReport({
    status,
    queries,
    keywords,
    chinese: extracted.chinese,
    candidates: ranked,
    note,
    rateLimit,
    totalCount,
  })

  if (config.keepHistory !== false) {
    try {
      appendHistory({
        type: 'search',
        task: task.slice(0, 500),
        keywords,
        queries,
        status,
        error: allFailed ? describeError(failures[0].error) : undefined,
        candidates: ranked.map((repo) => repo.full_name),
      })
    } catch {
      /* 记录失败不影响检索结果 */
    }
  }

  return { status, text }
}

/** 单仓库核验。 */
async function runInspect(args) {
  const fullName = String(args?.repo ?? '').trim()
  if (!fullName) throw new Error('repo 不能为空：需要 owner/name')
  const config = loadConfig()
  const client = clientFrom(config)

  let repo
  try {
    const result = await getRepository(client, fullName)
    repo = result.repo
  } catch (error) {
    const kind = error instanceof GitHubError && (error.kind === 'rate_limited' || error.kind === 'auth' || error.kind === 'network' || error.kind === 'timeout')
    return {
      status: kind ? 'unfinished' : 'blocked',
      text: `## 仓库核验：${fullName}\n\n- 状态：${kind ? '⚠️ 未完成' : '⛔ 失败'}\n- 原因：${describeError(error)}\n${kind ? '- 说明：本次核验没有完成，不能据此判断该仓库是否可用。\n' : ''}`,
    }
  }

  const [readme, commits, manifests] = await Promise.all([
    getReadme(client, fullName).catch(() => ({ available: false, text: '', reason: 'README 读取失败' })),
    getRecentCommits(client, fullName, { perPage: 3 }),
    probeManifests(client, fullName),
  ])

  const license = repo?.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : '未标注'
  const days = daysSince(repo?.pushed_at)
  const risks = []
  if (repo?.archived) risks.push('仓库已归档，上游不再接受修复')
  if (!repo?.license) risks.push('没有许可证，直接复用存在法律风险')
  if (days > 730) risks.push('超过 2 年没有推送，依赖可能已过期')
  if ((repo?.open_issues_count ?? 0) > 500) risks.push(`开放 issue 很多（${repo.open_issues_count}），维护压力可能较大`)

  const lines = [
    `## 仓库核验：${repo.full_name}`,
    '',
    `- 链接：${repo.html_url}`,
    `- 描述：${repo.description ? repo.description.replace(/\s+/g, ' ') : '（无）'}`,
    `- 语言：${repo.language ?? '未知'}；默认分支：${repo.default_branch ?? '未知'}`,
    `- Star：${repo.stargazers_count ?? 0}；Fork：${repo.forks_count ?? 0}；开放 issue：${repo.open_issues_count ?? 0}`,
    `- 创建：${repo.created_at ? repo.created_at.slice(0, 10) : '未知'}；最近推送：${repo.pushed_at ? `${repo.pushed_at.slice(0, 10)}（${maintenanceLabel(days)}）` : '未知'}`,
    `- 许可证：${license}${repo.archived ? '；⚠️ 已归档' : ''}`,
    `- 主题：${repo.topics?.length ? repo.topics.join(', ') : '（无）'}`,
    `- 依赖清单：${manifests.length > 0 ? manifests.join(', ') : '未在根目录发现常见清单文件'}`,
  ]
  if (commits.length > 0) {
    lines.push(`- 最近提交：${commits.map((entry) => `${entry.date ? entry.date.slice(0, 10) : '?'} ${entry.sha} ${entry.message}`).join('；')}`)
  }
  if (risks.length > 0) lines.push(`- 风险提示：${risks.join('；')}`)
  lines.push('')
  if (readme.available && readme.text.trim()) {
    lines.push('### README 节选', '', '```text', truncate(readme.text, 2400), '```')
    if (readme.truncated) lines.push('', '> README 已截断，完整内容请直接打开仓库链接。')
  } else {
    lines.push(`### README\n\n（读取失败：${readme.reason ?? '仓库没有 README'}）`)
  }
  lines.push('', '> 仍需人工确认：README 的功能描述是否覆盖需求、依赖是否可接受、许可证是否允许你的使用方式。')

  return { status: 'ok', text: lines.join('\n') }
}

/** 记录决策。 */
async function runDecide(args) {
  const config = loadConfig()
  const decision = String(args?.decision ?? '').trim()
  const reason = String(args?.reason ?? '').trim()
  const task = String(args?.task ?? '').trim()
  const candidates = Array.isArray(args?.candidates) ? args.candidates.map((item) => String(item)) : []
  if (!['reuse', 'fork', 'build'].includes(decision)) {
    throw new Error('decision 必须是 reuse / fork / build 之一')
  }
  if (!reason) throw new Error('reason 不能为空：写清选择该路线的主要原因')

  let note
  let status = 'ok'
  if (decision === 'fork' && config.allowAutoSecondaryDev === false) {
    status = 'blocked'
    note = '配置不允许自动进入二次开发：把结论与理由告诉用户，等用户确认后再动手改代码。'
  }

  if (config.keepHistory !== false) {
    try {
      appendHistory({ type: 'decision', task: task.slice(0, 500), decision, reason: reason.slice(0, 1000), candidates })
    } catch {
      /* 记录失败不影响主流程 */
    }
  }

  const text = [formatDecision({ decision, reason, task, candidates }), note ? `\n> ${note}` : ''].join('\n')
  return { status, text, decision }
}

/** 配置读写。 */
async function runConfig(args) {
  const action = String(args?.action ?? 'get').trim()
  if (action === 'get') {
    const view = publicConfig(loadConfig())
    return {
      status: 'ok',
      text: ['## 当前配置', '', '```json', JSON.stringify(view, null, 2), '```', '', `配置文件：${configPath()}`, `记录文件：${historyFile()}`].join('\n'),
    }
  }
  if (action === 'set') {
    const { changed } = patchConfig(args?.patch)
    const view = publicConfig(loadConfig())
    return {
      status: 'ok',
      text: [`## 已更新配置：${changed.join('、') || '（无变化）'}`, '', '```json', JSON.stringify(view, null, 2), '```'].join('\n'),
    }
  }
  if (action === 'reset') {
    resetConfig()
    const view = publicConfig(loadConfig())
    return {
      status: 'ok',
      text: ['## 已恢复默认配置（保留 token）', '', '```json', JSON.stringify(view, null, 2), '```'].join('\n'),
    }
  }
  if (action === 'clear-history') {
    const ok = clearHistory()
    return { status: ok ? 'ok' : 'blocked', text: ok ? '已清空搜索与决策记录。' : '清空记录失败，请检查文件权限。' }
  }
  throw new Error(`不支持的 action：${action}（可用：get / set / reset / clear-history）`)
}

/** 记录查看。 */
async function runHistory(args) {
  const limit = Math.max(1, Math.min(50, Number(args?.limit) || 10))
  const entries = readHistory(limit)
  if (entries.length === 0) {
    return { status: 'empty', text: `## 搜索记录\n\n（暂无记录。记录文件：${historyFile()}）` }
  }
  const lines = ['## 最近的搜索与决策记录', '']
  for (const entry of entries.reverse()) {
    const when = entry.at ? new Date(entry.at).toISOString().replace('T', ' ').slice(0, 19) : '?'
    if (entry.type === 'decision') {
      const label = { reuse: '直接复用', fork: '二次开发', build: '自行实现' }[entry.decision] ?? entry.decision
      lines.push(`- ${when} ｜ 决策：${label} ｜ ${truncate(entry.reason ?? '', 120)}`)
    } else {
      lines.push(`- ${when} ｜ 检索：${entry.status} ｜ 关键词：${(entry.keywords ?? []).join('、') || '（无）'} ｜ 候选：${(entry.candidates ?? []).join('、') || '（无）'}${entry.error ? ` ｜ 失败：${entry.error}` : ''}`)
    }
  }
  lines.push('', `记录文件：${historyFile()}`)
  return { status: 'ok', text: lines.join('\n') }
}

export function apply(ctx) {
  const relativeOrder = (() => {
    try {
      if (typeof ctx.systemPrompt?.getSectionOrder === 'function') {
        const base = ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')
        if (Number.isFinite(base)) return base - SECTION_ORDER_GAP
      }
    } catch {
      /* 宿主没有这个 section 时退回固定顺序 */
    }
    return 900
  })()

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: relativeOrder,
        text: INSTRUCTION,
        interpolate: false,
      }),
    'github-first.section()',
  )

  const tools = [
    tool(
      'github_first_search',
      '在开始任何技术开发任务（软件、脚本、工具、网站、插件、自动化流程等）之前先检索 GitHub 上是否已有可直接复用或二次开发的项目。'
        + '返回固定格式：搜索状态、关键词、实际查询、候选项目（链接/语言/star/最近提交/许可证/风险）、以及失败原因。'
        + 'status=unfinished 表示搜索没完成，绝不能当成「没有现成项目」；status=empty 才是搜索完成但无结果。',
      {
        type: 'object',
        properties: {
          task: { type: 'string', description: '原始开发需求描述，越具体越好（要做什么、用什么语言/平台/框架）' },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：补充的英文检索词（2~6 个），如 markdown editor、web crawler、cli tool',
          },
          language: { type: 'string', description: '可选：限定主要编程语言，如 Python、TypeScript、Go' },
          limit: { type: 'number', description: '可选：返回候选数量（1~10），默认取配置 maxCandidates' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      runSearch,
    ),
    tool(
      'github_first_inspect',
      '核验单个 GitHub 仓库是否适合复用或二次开发：读取元数据、README 节选、最近提交、依赖清单与许可证，并列出已知风险。'
        + '不要仅凭仓库名或摘要判断适配度，落地前应调用本工具。',
      {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'owner/name，例如 vercel/next.js' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      runInspect,
    ),
    tool(
      'github_first_decide',
      '在检索与评估之后记录本次实施路线：reuse（直接复用）/ fork（二次开发）/ build（自行实现），并写清理由。'
        + '若配置不允许自动二开，fork 会返回 blocked，此时需先征求用户同意。',
      {
        type: 'object',
        properties: {
          task: { type: 'string', description: '原始开发需求' },
          decision: { type: 'string', enum: ['reuse', 'fork', 'build'], description: '实施路线' },
          reason: { type: 'string', description: '选择该路线的主要原因（为什么合适/为什么不合适）' },
          candidates: {
            type: 'array',
            items: { type: 'string' },
            description: '依据的候选仓库，owner/name 列表',
          },
        },
        required: ['task', 'decision', 'reason'],
        additionalProperties: false,
      },
      runDecide,
    ),
    tool(
      'github_first_config',
      '读取或修改本插件配置：get / set / reset / clear-history。'
        + '可配置项：enabled、token、maxCandidates、preferMaintained、allowAutoSecondaryDev、keepHistory、minStars、requestTimeoutMs、retries。'
        + 'Token 也可以用环境变量 GITHUB_TOKEN 或 GH_TOKEN 提供，工具输出只显示掩码。',
      {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'reset', 'clear-history'], description: '操作类型，默认 get' },
          patch: {
            type: 'object',
            description: 'action=set 时要修改的字段，例如 {"enabled": true, "maxCandidates": 4}',
            additionalProperties: true,
          },
        },
        required: [],
        additionalProperties: false,
      },
      runConfig,
    ),
    tool(
      'github_first_history',
      '查看最近的 GitHub 检索与实施路线决策记录（默认 10 条）。',
      {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '条数，1~50，默认 10' },
        },
        required: [],
        additionalProperties: false,
      },
      runHistory,
    ),
  ]

  for (const definition of tools) {
    ctx.tools.register(definition)
  }
}
