/**
 * 插件配置：读写 profile 数据目录下的 config.json。
 *
 * 设计取舍：
 * - 不用 cordis 的 Config schema，也不依赖 @deepseek-ai/schemastery，
 *   这样插件在任意 0.3.x profile 里都能零依赖加载；配置项与读写逻辑
 *   由本文件完全掌握，升级 DSH 时不会因 schema 失效而读不到配置。
 * - GitHub Token 的解析顺序：环境变量 GITHUB_TOKEN / GH_TOKEN 优先，
 *   其次才是配置文件。配置文件权限尽量收紧（0600），且任何工具输出、
 *   日志、错误信息只给掩码，不回显明文。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PLUGIN_ID = 'dsh-github-first'

/** 默认配置。新增字段时同步改这里与 README 的配置表。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  token: '',
  maxCandidates: 5,
  preferMaintained: true,
  allowAutoSecondaryDev: true,
  keepHistory: true,
  minStars: 0,
  requestTimeoutMs: 15000,
  retries: 2,
})

/** 可写字段与类型，用于 set 时的校验。 */
const FIELD_TYPES = {
  enabled: 'boolean',
  token: 'string',
  maxCandidates: 'number',
  preferMaintained: 'boolean',
  allowAutoSecondaryDev: 'boolean',
  keepHistory: 'boolean',
  minStars: 'number',
  requestTimeoutMs: 'number',
  retries: 'number',
}

/**
 * 数据目录。
 *
 * 宿主进程里的 DSH_PROFILE_DIR 可能是启动器给的值，未必等于当前正在用的
 * profile（桌面版实际 profile 常是 desktop）。所以只在「该目录确实是一个
 * profile 根」（含 package.json）时才用它；否则退回 ~/.dsh/data/<插件>，
 * 这个位置跨 profile 稳定，且不会写进某个半成品目录。
 */
export function dataDir() {
  const profile = process.env.DSH_PROFILE_DIR
  if (profile && fs.existsSync(path.join(profile, 'package.json'))) {
    return path.join(profile, 'data', PLUGIN_ID)
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'data', PLUGIN_ID)
}

export function configPath() {
  return path.join(dataDir(), 'config.json')
}

export function historyPath() {
  return path.join(dataDir(), 'history.jsonl')
}

function ensureDir() {
  fs.mkdirSync(dataDir(), { recursive: true })
}

/** 读取配置；文件损坏时保留默认值并给出告警，不抛错（插件必须始终可用）。 */
export function loadConfig() {
  let stored = {}
  let warning
  try {
    const raw = fs.readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed
    else warning = 'config.json 不是对象，已忽略'
  } catch (error) {
    if (error && error.code !== 'ENOENT') warning = `config.json 读取失败：${error.message}`
  }
  const config = { ...DEFAULTS, ...stored }
  delete config.__warning
  if (warning) config.__warning = warning
  return config
}

export function saveConfig(config) {
  ensureDir()
  const plain = {}
  for (const key of Object.keys(DEFAULTS)) plain[key] = config[key]
  const tmp = `${configPath()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(plain, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, configPath())
  try {
    fs.chmodSync(configPath(), 0o600)
  } catch {
    /* Windows 上 chmod 语义有限，失败不影响可用性 */
  }
  return plain
}

/**
 * 按 patch 合并配置并落盘。
 * @returns {{config: object, changed: string[]}}
 */
export function patchConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('patch 必须是一个对象')
  }
  const current = loadConfig()
  delete current.__warning
  const changed = []
  for (const [key, value] of Object.entries(patch)) {
    const type = FIELD_TYPES[key]
    if (!type) throw new Error(`未知配置项：${key}（可用：${Object.keys(FIELD_TYPES).join('、')}）`)
    if (typeof value !== type) throw new Error(`配置项 ${key} 需要 ${type}，收到 ${typeof value}`)
    if (type === 'number' && (!Number.isFinite(value) || value < 0)) {
      throw new Error(`配置项 ${key} 需要非负有限数字`)
    }
    current[key] = value
    changed.push(key)
  }
  current.maxCandidates = clampInt(current.maxCandidates, 1, 10, DEFAULTS.maxCandidates)
  current.minStars = clampInt(current.minStars, 0, 1_000_000, 0)
  current.requestTimeoutMs = clampInt(current.requestTimeoutMs, 3000, 60000, DEFAULTS.requestTimeoutMs)
  current.retries = clampInt(current.retries, 0, 5, DEFAULTS.retries)
  saveConfig(current)
  return { config: current, changed }
}

export function resetConfig() {
  const { __warning, ...config } = loadConfig()
  saveConfig({ ...DEFAULTS, token: config.token })
  return loadConfig()
}

function clampInt(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Token 来源：env / file / none。env 优先级更高，便于用户不落盘。 */
export function resolveToken(config) {
  const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  if (env.trim()) return { token: env.trim(), source: 'env' }
  const file = typeof config?.token === 'string' ? config.token.trim() : ''
  if (file) return { token: file, source: 'file' }
  return { token: '', source: 'none' }
}

export function maskToken(token) {
  if (!token) return ''
  if (token.length <= 8) return '****'
  return `${token.slice(0, 4)}****${token.slice(-4)}`
}

/** 面向工具输出与界面的安全视图：永远不含 token 明文。 */
export function publicConfig(config) {
  const { token, __warning: warning, ...rest } = config
  const { source } = resolveToken(config)
  return {
    ...rest,
    tokenConfigured: Boolean(token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
    tokenSource: source,
    tokenMasked: maskToken(token),
    ...(warning ? { warning } : {}),
  }
}
