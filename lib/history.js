/**
 * 搜索与决策记录：JSONL 追加写，读取时从尾部取。
 * 只落任务描述、关键词、候选名与决策，不落 token、不落 README 全文。
 */

import fs from 'node:fs'
import path from 'node:path'
import { dataDir, historyPath } from './config.js'

export function appendHistory(entry) {
  fs.mkdirSync(dataDir(), { recursive: true })
  const record = {
    at: new Date().toISOString(),
    ...entry,
  }
  fs.appendFileSync(historyPath(), `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

/** 读最近 limit 条，最新的在后。文件不存在时返回空数组。 */
export function readHistory(limit = 10) {
  let raw
  try {
    raw = fs.readFileSync(historyPath(), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const lines = raw.split('\n').filter((line) => line.trim().length > 0)
  const tail = lines.slice(-Math.max(1, Math.min(200, limit)))
  return tail.map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return { at: null, parseError: true, raw: line.slice(0, 200) }
    }
  })
}

export function clearHistory() {
  try {
    fs.rmSync(historyPath(), { force: true })
    return true
  } catch {
    return false
  }
}

export function historyFile() {
  return path.resolve(historyPath())
}
