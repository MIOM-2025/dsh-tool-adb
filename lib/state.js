/**
 * adb 工具的状态与日志持久化。
 *
 * 状态目录默认 ~/.dsh/dsh-tool-adb：
 *   state.json  插件开关（enabled）
 *   adb.log     每次 adb 调用的记录，每行一条 JSON，超过上限自动截半
 *
 * 只依赖 Node 内置模块；所有写入都是尽力而为，失败不抛给调用方 ——
 * 日志坏了不能拖垮工具本身。
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 状态目录。 */
export const STATE_DIR = join(process.env.DSH_HOME || '/root/.dsh', 'dsh-tool-adb')
/** 开关文件。 */
const STATE_FILE = join(STATE_DIR, 'state.json')
/** 日志文件。 */
const LOG_FILE = join(STATE_DIR, 'adb.log')
/** 日志文件超过这个字节数就截断到后半段。 */
const LOG_MAX_BYTES = 256 * 1024
/** 面板默认展示的日志条数。 */
export const LOG_TAIL_DEFAULT = 200

/** 确保状态目录存在。 */
function ensureDir() {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
  } catch {
    /* 尽力而为 */
  }
}

/**
 * 读取插件开关状态。
 * @returns {{enabled: boolean}} 当前状态，缺省视为启用。
 */
export function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return { enabled: raw.enabled !== false }
  } catch {
    return { enabled: true }
  }
}

/**
 * 写入插件开关状态。
 * @param {{enabled: boolean}} next - 新状态。
 * @returns {{enabled: boolean}} 落盘后的状态。
 */
export function writeState(next) {
  ensureDir()
  const value = { enabled: next.enabled !== false }
  try {
    writeFileSync(STATE_FILE, JSON.stringify(value, null, 2) + '\n')
  } catch {
    /* 尽力而为 */
  }
  return value
}

/**
 * 记录一次 adb 调用。
 * @param {object} entry - 调用信息。
 * @param {string} entry.action - 动作名，例如 install / shell / devices。
 * @param {number} entry.code - 退出码。
 * @param {number} entry.ms - 耗时毫秒。
 * @param {string} [entry.detail] - 简短说明。
 * @param {string} [entry.output] - 输出尾部（会被截断）。
 */
export function logAdb(entry) {
  ensureDir()
  const record = {
    ts: new Date().toISOString(),
    action: entry.action,
    code: entry.code,
    ms: entry.ms,
    detail: entry.detail ?? '',
    output: String(entry.output ?? '').slice(0, 2000),
  }
  try {
    appendFileSync(LOG_FILE, JSON.stringify(record) + '\n')
    if (statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      const lines = readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean)
      writeFileSync(LOG_FILE, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n')
    }
  } catch {
    /* 尽力而为 */
  }
}

/**
 * 读取最近的日志记录（新的在后）。
 * @param {number} [limit] - 最多返回多少条。
 * @returns {Array<{ts: string, action: string, code: number, ms: number, detail: string, output: string}>} 日志记录。
 */
export function readLog(limit = LOG_TAIL_DEFAULT) {
  try {
    const lines = readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean)
    return lines
      .slice(-Math.max(1, Math.min(limit, 2000)))
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { ts: '', action: 'parse-error', code: -1, ms: 0, detail: line.slice(0, 200), output: '' }
        }
      })
      .reverse()
  } catch {
    return []
  }
}

/** 日志文件路径，供面板展示。 */
export const LOG_PATH = LOG_FILE
/** 状态文件路径，供面板展示。 */
export const STATE_PATH = STATE_FILE
