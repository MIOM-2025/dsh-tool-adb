/**
 * 只给配对码的自动配对。
 *
 * 手机打开「使用配对码配对设备」后会广播一个 mDNS 服务
 * （_adb-tls-pairing._tcp.local.），它的端口就是这次的配对端口 —— 先问它，
 * 又快又准，不用猜。收不到广播（容器网络、某些 ROM）才退到端口探测。
 *
 * 配对成功后，调试端口的广播（_adb-tls-connect._tcp.local.）通常也在，
 * 拿它直接连上，让设备当场可用。
 *
 * 本模块自带发现能力（只依赖 Python 的 zeroconf），不引用 DSHA 的任何脚本，
 * 因此换个 DSH 环境同样能跑。
 */
import { parseDevices, resolveAdb, runAdb } from './adb.js'
import { discoverEndpoints } from './discover.js'
import { detectLocalHosts, hostFromDevices, scanPorts } from './scan.js'

/** 默认扫描区间：Android 的临时端口落在这一段。 */
const DEFAULT_PORT_FROM = 32768
const DEFAULT_PORT_TO = 61000

/**
 * 分阶段扫描区间（mDNS 失效时的兜底）。
 * Android 的临时端口默认来自 32768-60999，先扫这一段通常就够；
 * 有些 ROM 改过范围，才退到两侧补扫。
 */
const DEFAULT_STAGES = [
  [32768, 60999],
  [10000, 32767],
  [61000, 65535],
]

/** 配对服务的 mDNS 类型。 */
const PAIR_SERVICE = '_adb-tls-pairing._tcp.local.'
/** 调试服务的 mDNS 类型。 */
const CONNECT_SERVICE = '_adb-tls-connect._tcp.local.'

/**
 * 用配对码在一个端点完成配对。
 * @param {string} adbPath - adb 可执行文件。
 * @param {string} endpoint - host:port。
 * @param {string} code - 六位配对码。
 * @returns {Promise<boolean>} 是否配对成功。
 */
async function tryPair(adbPath, endpoint, code) {
  const paired = await runAdb(['pair', endpoint, code], { adbPath, timeoutMs: 15_000 })
  const text = (paired.stdout + paired.stderr).trim()
  return /Successfully paired/i.test(text)
}

/**
 * 自动完成配对与连接。
 * @param {object} input - 输入参数。
 * @param {string} input.code - 六位配对码。
 * @param {string} [input.host] - 手机地址；缺省时依次用已连接设备和本机网卡地址。
 * @param {number} [input.portFrom] - 指定扫描起始端口（给了就只扫这一段）。
 * @param {number} [input.portTo] - 指定扫描结束端口。
 * @param {number} [input.concurrency] - 扫描并发数。
 * @param {AbortSignal} [input.signal] - 取消信号。
 * @returns {Promise<object>} 结果。
 */
export async function autoPair(input) {
  const adbPath = resolveAdb()
  const code = String(input.code ?? '').trim()
  if (!/^[0-9]{6}$/.test(code)) throw new Error('配对码应当是六位数字，收到的是：' + (code || '空'))

  const before = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
  const explicitHost = String(input.host ?? '').trim()
  const fromDevices = hostFromDevices(before)
  const host = explicitHost || fromDevices || detectLocalHosts()[0] || ''
  if (!host) throw new Error('识别不到要连的手机：请确认手机连着 WiFi，或用 host 参数给出手机 IP。')
  const hostSource = explicitHost ? '参数指定' : fromDevices === host ? '已连接设备' : '本机网卡'

  const knownPorts = new Set(
    before
      .map((device) => String(device.serial).split(':')[1])
      .filter(Boolean)
      .map(Number),
  )

  let target = ''
  let discovery = ''

  // 1) mDNS：配对服务的广播里直接带着端口
  const mdnsPair = await discoverEndpoints(PAIR_SERVICE, { timeoutS: 5, hosts: [host] })
  if (mdnsPair.endpoints.length > 0) {
    discovery = 'mDNS 配对广播'
    for (const endpoint of mdnsPair.endpoints) {
      const attempt = endpoint.host + ':' + endpoint.port
      if (await tryPair(adbPath, attempt, code)) {
        target = attempt
        break
      }
    }
    if (!target) discovery = 'mDNS 找到广播但配对未通过'
  }

  // 2) 兜底：端口探测
  let openPorts = []
  if (!target) {
    const explicitRange = input.portFrom !== undefined || input.portTo !== undefined
    const stages = explicitRange
      ? [[Number(input.portFrom ?? DEFAULT_PORT_FROM), Number(input.portTo ?? DEFAULT_PORT_TO)]]
      : DEFAULT_STAGES
    for (const [from, to] of stages) {
      if (input.signal?.aborted) break
      const found = await scanPorts(host, from, to, {
        concurrency: Number(input.concurrency ?? 600),
        timeoutMs: 220,
        signal: input.signal,
      })
      if (found.length > 0) openPorts = [...new Set([...openPorts, ...found])].sort((a, b) => a - b)
      for (const port of found) {
        if (knownPorts.has(port)) continue
        if (await tryPair(adbPath, host + ':' + port, code)) {
          target = host + ':' + port
          discovery = discovery ? discovery + '；端口探测命中' : '端口探测'
          break
        }
      }
      if (target) break
    }
  }

  const base = { host, hostSource, serial: '', openPorts, discovery }

  if (!target) {
    return {
      ...base,
      ok: false,
      paired: false,
      connected: false,
      target: '',
      output:
        (openPorts.length
          ? '找到开放端口 ' + openPorts.join(', ') + '，但配对码在这些端口上都没通过。'
          : '没有发现配对服务。') +
        '请确认手机已打开「无线调试 → 使用配对码配对设备」并保持弹窗，且配对码没过期。',
    }
  }

  // 3) 配对成功：把调试端口接上
  const pairingHost = target.split(':')[0]
  let settled = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
  let connected = settled.some((device) => device.state === 'device')

  if (!connected) {
    const mdnsConnect = await discoverEndpoints(CONNECT_SERVICE, { timeoutS: 4, hosts: [pairingHost] })
    for (const endpoint of mdnsConnect.endpoints) {
      await runAdb(['connect', endpoint.host + ':' + endpoint.port], { adbPath, timeoutMs: 20_000 })
    }
    settled = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
    connected = settled.some((device) => device.state === 'device')

    if (!connected) {
      for (const port of [...new Set([...openPorts, ...knownPorts])]) {
        await runAdb(['connect', pairingHost + ':' + port], { adbPath, timeoutMs: 15_000 })
      }
      settled = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
      connected = settled.some((device) => device.state === 'device')
    }
  }

  const serial = settled
    .filter((device) => device.state === 'device')
    .map((device) => device.serial)
    .join(', ')

  return {
    ...base,
    serial,
    ok: true,
    paired: true,
    connected,
    target,
    output:
      '已配对 ' + target + '（' + discovery + '，目标来自' + hostSource + '）' +
      (connected
        ? '，设备已就绪：' + serial
        : '；但调试端口还没连上，请在面板里用 host:port 连接一次。'),
  }
}
