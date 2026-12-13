/**
 * 关键词生成与结果排版。
 *
 * 关键词生成只是「起手式」：模型仍应结合任务语义补充更贴切的英文术语，
 * 本文件负责把中文需求里能识别的技术名词映射成英文，再和模型给的关键词合并。
 */

/** 中文技术名词 → 英文检索词。只收高频、易误判的词，不追求全覆盖。 */
const ZH_TO_EN = {
  网站: ['website', 'web app'],
  网页: ['webpage', 'web ui'],
  前端: ['frontend'],
  后端: ['backend', 'api server'],
  全栈: ['fullstack'],
  爬虫: ['crawler', 'scraper'],
  抓取: ['scraper', 'crawl'],
  脚本: ['script', 'cli'],
  命令行: ['cli', 'command line'],
  工具: ['tool', 'cli'],
  插件: ['plugin', 'extension'],
  扩展: ['extension', 'plugin'],
  自动化: ['automation', 'workflow'],
  工作流: ['workflow', 'pipeline'],
  机器人: ['bot'],
  聊天机器人: ['chatbot', 'llm bot'],
  监控: ['monitor', 'monitoring'],
  下载: ['downloader', 'download'],
  下载器: ['downloader'],
  解析: ['parser', 'parse'],
  解析器: ['parser'],
  编辑器: ['editor'],
  数据库: ['database'],
  代理: ['proxy'],
  定时: ['scheduler', 'cron'],
  任务: ['task', 'job'],
  队列: ['queue'],
  搜索: ['search'],
  索引: ['index', 'indexing'],
  文档: ['documentation', 'docs'],
  转换: ['converter', 'convert'],
  压缩: ['compression', 'compress'],
  加密: ['encryption', 'crypto'],
  登录: ['login', 'auth'],
  鉴权: ['auth', 'authentication'],
  支付: ['payment'],
  电商: ['ecommerce'],
  博客: ['blog'],
  论坛: ['forum'],
  聊天: ['chat'],
  语音: ['speech', 'voice'],
  图像: ['image'],
  视频: ['video'],
  音频: ['audio'],
  游戏: ['game'],
  可视化: ['visualization'],
  图表: ['chart', 'graph'],
  报表: ['report'],
  表格: ['spreadsheet', 'table'],
  文件: ['file'],
  同步: ['sync'],
  备份: ['backup'],
  部署: ['deploy', 'deployment'],
  容器: ['container', 'docker'],
  测试: ['testing', 'test'],
  调试: ['debug'],
  重构: ['refactor'],
  代码生成: ['codegen', 'code generation'],
  代码: ['code'],
}

/** 泛词：单独出现没有区分度（谁都能挂上），只降级为补充词。 */
const GENERIC_TERMS = new Set([
  'plugin', 'extension', 'tool', 'toolkit', 'cli', 'script', 'automation', 'workflow',
  'web', 'website', 'app', 'api', 'bot', 'code', 'file', 'search', 'database', 'server',
  'frontend', 'backend', 'ui', 'desktop', 'monitor', 'parser', 'editor', 'downloader',
  'queue', 'task', 'job', 'sync', 'backup', 'deploy', 'container', 'test', 'debug',
  'report', 'chart', 'graph', 'image', 'video', 'audio', 'game', 'chat', 'docs',
])

/** 英文停用词：不作为检索词。 */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was', 'were',
  'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'may', 'might', 'must', 'not',
  'but', 'our', 'their', 'its', 'it', 'is', 'be', 'to', 'of', 'on', 'in', 'at', 'by', 'or', 'as',
  'an', 'a', 'we', 'i', 'me', 'my', 'they', 'them', 'he', 'she', 'his', 'her', 'do', 'does', 'did',
  'use', 'using', 'used', 'make', 'made', 'build', 'create', 'need', 'want', 'like', 'just', 'also',
  'more', 'most', 'some', 'any', 'all', 'each', 'every', 'which', 'what', 'when', 'where', 'how',
  '一个', '需要', '实现', '支持', '进行', '以及', '或者', '可以', '能够', '帮我', '我们', '他们',
])

/**
 * 把任务描述拆成两组关键词：
 * - strong：模型给的英文词 + 中文技术名词的英文映射（更贴领域，优先用于检索）；
 * - weak：任务里出现的其它英文 token（宽泛，只作补充）。
 * 分开是为了避免 "plugin" 这种泛词把 star 榜的 awesome-list 顶到最前面。
 */
export function extractKeywords(text, extra = []) {
  const source = String(text || '')
  const strong = []
  const weak = []
  const chinese = []
  for (const word of extra) {
    const value = String(word || '').trim()
    if (!value) continue
    // 模型给的短语原样保留（如 "dsh plugin"）；单词若是泛词则降级。
    if (value.includes(' ') || !GENERIC_TERMS.has(value.toLowerCase())) strong.push(value)
    else weak.push(value)
  }
  for (const [zh, words] of Object.entries(ZH_TO_EN)) {
    if (!source.includes(zh)) continue
    chinese.push(zh)
    for (const word of words) {
      if (GENERIC_TERMS.has(word)) weak.push(word)
      else strong.push(word)
    }
  }
  const latin = source.match(/[A-Za-z][A-Za-z0-9+#._-]{1,}/g) ?? []
  for (const word of latin) {
    const lowered = word.toLowerCase()
    if (lowered.length < 3) continue
    if (STOP_WORDS.has(lowered)) continue
    if (/^\d+$/.test(lowered)) continue
    weak.push(lowered)
  }
  const seen = new Set()
  const dedupe = (list) => list.filter((word) => {
    const key = word.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const strongOut = dedupe(strong).slice(0, 8)
  const weakOut = dedupe(weak).slice(0, 8)
  return { strong: strongOut, weak: weakOut, chinese, all: [...strongOut, ...weakOut] }
}

/**
 * 用关键词拼 GitHub 搜索表达式。
 * GitHub 的仓库搜索支持 in:name,description,readme 与语言限定。
 */
export function buildQueries(keywords, { language = '', limit = 3 } = {}) {
  const seen = new Set()
  const terms = []
  for (const keyword of keywords) {
    const value = String(keyword).trim()
    if (value.length <= 1) continue
    const variants = [value]
    // "dsh" 是 DeepSeek Harness 的常用缩写，展开一次能多召回一批仓库。
    if (/\bdsh\b/i.test(value)) variants.push(value.replace(/\bdsh\b/gi, 'deepseek harness'))
    for (const variant of variants) {
      const key = variant.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      terms.push(variant)
    }
  }
  if (terms.length === 0) return []
  const lang = String(language || '').trim()
  const langSuffix = lang ? ` language:${lang}` : ''
  const quoted = (word) => (/[\s/]/.test(word) ? `"${word}"` : word)
  const queries = []
  queries.push(`${terms.slice(0, 3).map(quoted).join(' ')} in:name,description${langSuffix}`)
  if (terms.length >= 2) {
    queries.push(`${quoted(terms[0])} ${terms[1]}${langSuffix}`)
  }
  // 功能词组：跳过最泛的第一个词，用后面的领域词去召回「同类软件」，
  // 否则结果会全是带平台名的周边仓库。
  if (terms.length >= 3) {
    queries.push(`${terms.slice(1, 4).join(' ')} in:name,description,readme${langSuffix}`)
  }
  return queries.slice(0, Math.max(1, Math.min(3, limit)))
}

/** awesome-list 之类的「清单仓库」不是可直接复用的软件，直接排除。 */
export function isAwesomeList(repo) {
  const name = String(repo?.full_name ?? '').toLowerCase()
  const topics = Array.isArray(repo?.topics) ? repo.topics.map((topic) => String(topic).toLowerCase()) : []
  const description = String(repo?.description ?? '').toLowerCase()
  return name.includes('/awesome-') || topics.includes('awesome-list') || description.startsWith('a curated list')
}

/**
 * 计算仓库与关键词的相关度：关键词命中多少个。
 * 名称、描述、主题都参与；词组关键词要求整段出现，或词组内所有词都出现。
 */
export function scoreRepo(repo, keywords) {
  const haystack = [
    String(repo?.full_name ?? ''),
    String(repo?.name ?? ''),
    String(repo?.description ?? ''),
    Array.isArray(repo?.topics) ? repo.topics.join(' ') : '',
  ].join(' ').toLowerCase()
  const hits = []
  let score = 0
  for (const keyword of keywords) {
    const value = String(keyword).toLowerCase().trim()
    if (!value) continue
    const parts = value.split(/[\s/]+/).filter(Boolean)
    if (haystack.includes(value)) {
      score += 1
      hits.push(keyword)
      continue
    }
    if (parts.length > 1) {
      const matched = parts.filter((part) => haystack.includes(part)).length
      if (matched / parts.length >= 0.6) {
        score += 0.5
        hits.push(keyword)
      }
    }
  }
  return {
    hits,
    score,
    total: keywords.length,
    ratio: keywords.length > 0 ? score / keywords.length : 0,
  }
}

/** 维护状态判定：天数。 */
export function daysSince(iso) {
  if (!iso) return Number.POSITIVE_INFINITY
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return Number.POSITIVE_INFINITY
  return Math.floor((Date.now() - time) / 86_400_000)
}

export function maintenanceLabel(days) {
  if (!Number.isFinite(days)) return '未知'
  if (days <= 90) return '活跃（近 3 个月有提交）'
  if (days <= 365) return '维护中（近 1 年有提交）'
  if (days <= 730) return '低频维护（1~2 年）'
  return '停滞（超过 2 年未更新）'
}

/** 单个候选的展示块。 */
export function formatCandidate(repo, index) {
  const license = repo?.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION'
    ? repo.license.spdx_id
    : '未标注'
  const days = daysSince(repo?.pushed_at)
  const flags = []
  if (repo?.archived) flags.push('已归档')
  if (!repo?.license) flags.push('无许可证')
  if (days > 730) flags.push('两年未更新')
  if ((repo?.stargazers_count ?? 0) < 20) flags.push('star 很少')
  const lines = [
    `${index}. [${repo?.full_name ?? '?'}](${repo?.html_url ?? '#'})`,
    `   - 语言：${repo?.language ?? '未知'}${repo?.topics?.length ? `；主题：${repo.topics.slice(0, 6).join(', ')}` : ''}`,
    `   - Star：${repo?.stargazers_count ?? 0}；Fork：${repo?.forks_count ?? 0}；开放 issue：${repo?.open_issues_count ?? 0}`,
    `   - 最近提交：${repo?.pushed_at ? `${repo.pushed_at.slice(0, 10)}（${maintenanceLabel(days)}）` : '未知'}`,
    `   - 许可证：${license}${repo?.archived ? '；⚠️ 仓库已归档' : ''}`,
    `   - 描述：${(repo?.description ?? '（无）').replace(/\s+/g, ' ').slice(0, 220)}`,
  ]
  if (repo?.__match && repo.__match.total > 0) {
    const ratio = repo.__match.hits.length / repo.__match.total
    const label = ratio >= 0.6 ? '高' : ratio >= 0.3 ? '中' : '低'
    lines.push(`   - 与需求匹配：${label}（命中 ${repo.__match.hits.length}/${repo.__match.total} 个关键词${repo.__match.hits.length > 0 ? `：${repo.__match.hits.slice(0, 6).join('、')}` : ''}）`)
  }
  if (flags.length > 0) lines.push(`   - 风险提示：${flags.join('、')}`)
  return lines.join('\n')
}

/** 固定格式的搜索结果报告。status 见调用处。 */
export function formatSearchReport({
  status,
  queries,
  keywords,
  chinese = [],
  candidates,
  note,
  rateLimit,
  totalCount,
}) {
  const lines = ['## GitHub 优先检索', '']
  const statusText = {
    ok: '✅ 搜索完成',
    empty: '✅ 搜索完成（无匹配结果）',
    unfinished: '⚠️ 搜索未完成',
    disabled: '⏸️ 自动搜索已关闭',
    blocked: '⛔ 搜索被拒绝',
  }[status] ?? status
  lines.push(`- 搜索状态：${statusText}`)
  const keywordText = [
    chinese.length > 0 ? `中文：${chinese.join('、')}` : '',
    keywords.length > 0 ? `英文：${keywords.join('、')}` : '',
  ].filter(Boolean).join('；')
  lines.push(`- 关键词：${keywordText || '（无）'}`)
  if (queries.length > 0) lines.push(`- 实际查询：${queries.map((query) => `\`${query}\``).join('；')}`)
  if (typeof totalCount === 'number') lines.push(`- 命中总数：${totalCount}`)
  if (rateLimit) {
    const parts = []
    if (typeof rateLimit.remaining === 'number' && typeof rateLimit.limit === 'number') parts.push(`剩余 ${rateLimit.remaining}/${rateLimit.limit}`)
    if (rateLimit.resetAt) parts.push(`重置于 ${rateLimit.resetAt}`)
    if (parts.length > 0) lines.push(`- API 限额：${parts.join('，')}`)
  }
  if (note) lines.push(`- 说明：${note}`)
  lines.push('')
  if (candidates.length > 0) {
    lines.push('### 候选项目')
    lines.push('')
    candidates.forEach((repo, index) => {
      lines.push(formatCandidate(repo, index + 1))
      lines.push('')
    })
    lines.push('> 以上仅基于 GitHub 元数据；star、名称与摘要不能单独作为选型依据，落地前用 `github_first_inspect` 看 README、依赖与许可证。')
  } else if (status === 'ok' || status === 'empty') {
    lines.push('（没有找到相关仓库。可以在 `github_first_search` 中补充英文关键词后重试，或直接说明「允许自行实现」。）')
  }
  return lines.join('\n')
}

/** 决策记录的固定格式。 */
export function formatDecision({ decision, reason, task, candidates }) {
  const label = {
    reuse: '直接复用',
    fork: '二次开发',
    build: '自行实现',
  }[decision] ?? decision
  const lines = [
    '## 实施路线',
    '',
    `- 结论：**${label}**`,
    `- 理由：${reason}`,
  ]
  if (candidates.length > 0) lines.push(`- 依据的候选：${candidates.join('、')}`)
  lines.push(`- 原始任务：${String(task || '').slice(0, 300)}`)
  return lines.join('\n')
}

export function truncate(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}
