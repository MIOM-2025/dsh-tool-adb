/**
 * adb 可执行文件解析与进程调用封装。
 *
 * 解析顺序（先命中先用）：
 *   1. 显式传入的路径（插件配置项 adbPath）
 *   2. 环境变量 DSH_ADB_PATH
 *   3. 插件自带的 bin/adb（仓库随包携带，随插件一起搬走）
 *   4. PATH 中的 adb
 *
 * 本模块只依赖 Node 内置模块，不引入第三方运行时依赖。
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件仓库根目录（lib/ 的上一层）。 */
export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 当前平台的 adb 文件名。 */
const ADB_BIN = process.platform === 'win32' ? 'adb.exe' : 'adb'

/** 插件自带的共享库目录：adb 是动态链接的，这些库随插件一起走。 */
const VENDOR_LIB = join(PLUGIN_ROOT, 'vendor', 'lib')

/**
 * 给 adb 子进程准备环境：把自带的共享库目录放在 LD_LIBRARY_PATH 最前面。
 * 换到没装 android 相关包的机器上，自带的 adb 也能起来。
 * @returns {NodeJS.ProcessEnv} 传给子进程的环境变量。
 */
function adbEnv() {
  const env = { ...process.env }
  const current = env.LD_LIBRARY_PATH ?? ''
  env.LD_LIBRARY_PATH = current ? VENDOR_LIB + delimiter + current : VENDOR_LIB
  return env
}

/**
 * 判断路径是否是可执行文件。
 * @param {string} path - 候选路径。
 * @returns {boolean} 可执行返回 true。
 */
function isExecutable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 找到本次调用要用的 adb 可执行文件。
 * @param {string} [explicit] - 插件配置里指定的绝对或相对路径。
 * @returns {string} 可执行文件绝对路径。
 * @throws 所有候选都不存在时抛出，错误信息说明补救办法。
 */
export function resolveAdb(explicit) {
  const candidates = []
  if (explicit) candidates.push(isAbsolute(explicit) ? explicit : join(PLUGIN_ROOT, explicit))
  if (process.env.DSH_ADB_PATH) candidates.push(process.env.DSH_ADB_PATH)
  candidates.push(join(PLUGIN_ROOT, 'bin', ADB_BIN))
  for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, ADB_BIN))
  }
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate
  }
  throw new Error(
    '找不到 adb 可执行文件：插件自带 bin/' + ADB_BIN + ' 缺失，PATH 里也没有 adb。' +
      '请运行 scripts/install-adb.sh 下载对应架构的 platform-tools，或用配置项 adbPath / 环境变量 DSH_ADB_PATH 指定。',
  )
}

/**
 * 执行一次 adb 命令，永不抛出进程级异常，统一返回结果对象。
 * @param {string[]} args - 传给 adb 的参数数组。
 * @param {object} [options] - 调用选项。
 * @param {string} [options.adbPath] - 覆盖解析结果的可执行文件路径。
 * @param {number} [options.timeoutMs] - 超时毫秒数。
 * @param {number} [options.maxBuffer] - 单流输出上限字节数。
 * @returns {Promise<{bin: string, args: string[], code: number, timedOut: boolean, stdout: string, stderr: string}>} 进程结果。
 */
export function runAdb(args, options = {}) {
  const { adbPath, timeoutMs = 60_000, maxBuffer = 8 * 1024 * 1024 } = options
  const bin = resolveAdb(adbPath)
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer, encoding: 'utf8', windowsHide: true, env: adbEnv() }, (error, stdout, stderr) => {
      const numeric = typeof error?.code === 'number' ? error.code : error ? 1 : 0
      resolve({
        bin,
        args,
        code: numeric,
        timedOut: Boolean(error?.killed) && error?.signal === 'SIGTERM',
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      })
    })
  })
}

/**
 * 解析 `adb devices -l` 的输出。
 * @param {string} stdout - adb 原始输出。
 * @returns {Array<{serial: string, state: string, model: string, product: string, device: string, transportId: string}>} 设备列表。
 */
export function parseDevices(stdout) {
  const devices = []
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('*') || trimmed.startsWith('List of devices')) continue
    const parts = trimmed.split(/\s+/)
    const serial = parts[0]
    const state = parts[1]
    if (!serial || !state) continue
    const attrs = {}
    for (const token of parts.slice(2)) {
      const index = token.indexOf(':')
      if (index > 0) attrs[token.slice(0, index)] = token.slice(index + 1)
    }
    devices.push({
      serial,
      state,
      model: attrs.model ?? '',
      product: attrs.product ?? '',
      device: attrs.device ?? '',
      transportId: attrs.transport_id ?? '',
    })
  }
  return devices
}

/**
 * 确定本次命令作用的设备。只有一台在线设备时自动选中；多台时必须显式指定。
 * @param {string} [requested] - 调用方指定的序列号。
 * @param {object} [options] - 调用选项，透传给 runAdb。
 * @returns {Promise<string>} 选中的设备序列号；无在线设备时返回空串。
 * @throws 多台设备但未指定序列号时抛出。
 */
export async function resolveSerial(requested, options = {}) {
  if (requested) return requested
  const result = await runAdb(['devices'], options)
  const online = parseDevices(result.stdout).filter((device) => device.state === 'device')
  if (online.length === 1) return online[0].serial
  if (online.length === 0) return ''
  throw new Error(
    '当前有多台在线设备，请用 serial 参数指定目标：' + online.map((device) => device.serial).join('、'),
  )
}

/**
 * 把命令结果整理成模型可读的一段文本。
 * @param {object} result - runAdb 的返回值。
 * @param {string} [heading] - 可选的标题行。
 * @returns {string} 供工具渲染的文本。
 */
export function describeResult(result, heading) {
  const lines = []
  if (heading) lines.push(heading)
  lines.push('$ ' + result.bin + ' ' + result.args.join(' '))
  if (result.timedOut) lines.push('（命令超时被终止）')
  lines.push('exit=' + result.code)
  const out = result.stdout.trim()
  const err = result.stderr.trim()
  if (out) lines.push(out)
  if (err) lines.push('[stderr] ' + err)
  return lines.join('\n')
}
