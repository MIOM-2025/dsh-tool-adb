/**
 * 调脚本用 mDNS 找 Android 无线调试的服务端点。
 *
 * 这里刻意不依赖 DSHA 自带的任何实现：只用 Python 的 zeroconf 这一个第三方库，
 * 插到别的 DSH 环境里同样能跑。取不到（没 python3、没装 zeroconf）时返回空列表，
 * 由调用方回退到端口探测，绝不抛错打断主流程。
 */
import { execFile } from 'node:child_process'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件根目录。 */
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 插件自带的 Python 包目录（zeroconf / ifaddr）。 */
const VENDOR_PYTHON = join(PLUGIN_ROOT, 'vendor', 'python')

/**
 * 给 python 子进程准备环境：把自带的包目录放在 PYTHONPATH 最前面。
 * @returns {NodeJS.ProcessEnv} 传给子进程的环境变量。
 */
function pythonEnv() {
  const env = { ...process.env }
  const current = env.PYTHONPATH ?? ''
  env.PYTHONPATH = current ? VENDOR_PYTHON + delimiter + current : VENDOR_PYTHON
  return env
}

/** 发现脚本路径。 */
const SCRIPT = join(PLUGIN_ROOT, 'scripts', 'discover.py')

/**
 * 发现某个 mDNS 服务类型的端点。
 * @param {string} service - 服务类型，例如 \`_adb-tls-pairing._tcp.local.\`
 * @param {object} [options] - 选项。
 * @param {number} [options.timeoutS] - 等待秒数。
 * @param {string[]} [options.hosts] - 只接受这些主机地址，避免连到别人的手机。
 * @param {string} [options.python] - Python 可执行文件，默认取 DSH_PYTHON 或 python3。
 * @returns {Promise<{endpoints: Array<{host: string, port: number}>, error: string | null}>} 端点与错误信息。
 */
export function discoverEndpoints(service, options = {}) {
  const { timeoutS = 5, hosts = [], python = process.env.DSH_PYTHON || 'python3' } = options
  const args = [SCRIPT, service, String(timeoutS), ...hosts]
  return new Promise((resolve) => {
    execFile(
      python,
      args,
      { timeout: (timeoutS + 8) * 1000, maxBuffer: 1024 * 1024, encoding: 'utf8', env: pythonEnv() },
      (error, stdout, stderr) => {
        if (error && !stdout) {
          return resolve({ endpoints: [], error: '无法运行发现脚本：' + (error.message || stderr || 'unknown') })
        }
        const line = String(stdout ?? '').trim().split(String.fromCharCode(10)).filter(Boolean).pop()
        if (!line) return resolve({ endpoints: [], error: '发现脚本没有输出' })
        try {
          const parsed = JSON.parse(line)
          const endpoints = Array.isArray(parsed.endpoints)
            ? parsed.endpoints.filter(
                (item) =>
                  item &&
                  typeof item.host === 'string' &&
                  Number.isInteger(item.port) &&
                  item.port > 0 &&
                  item.port <= 65535,
              )
            : []
          return resolve({ endpoints, error: parsed.error ?? null })
        } catch {
          return resolve({ endpoints: [], error: '发现脚本输出无法解析' })
        }
      },
    )
  })
}

/**
 * 检查发现能力是否可用（python3 + zeroconf）。
 * @returns {Promise<{ok: boolean, detail: string}>} 可用性。
 */
export function probeDiscovery() {
  return new Promise((resolve) => {
    const python = process.env.DSH_PYTHON || 'python3'
    execFile(
      python,
      ['-c', 'import zeroconf; print(zeroconf.__version__ if hasattr(zeroconf, "__version__") else "ok")'],
      { timeout: 15_000, encoding: 'utf8', env: pythonEnv() },
      (error, stdout) => {
        if (error) return resolve({ ok: false, detail: (error.message || '').slice(0, 200) })
        resolve({ ok: true, detail: String(stdout).trim() })
      },
    )
  })
}
