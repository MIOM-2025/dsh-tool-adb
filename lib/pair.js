/**
 * 只给配对码的自动配对。
 *
 * 手机打开「使用配对码配对设备」后会**新开一个随机高位端口**提供配对服务，
 * 配对码只认那个端口；同时「无线调试」本身还有一个不同的调试端口。
 * 用户通常只愿意看屏幕上那串六位数字，所以这里替他把端口找出来：
 *
 *   1. 先问 mDNS（_adb-tls-pairing._tcp）—— 最省事，但容器/受限网络常收不到广播；
 *   2. 收不到就对本机可达的高位端口区间做并发 TCP 探测，列出所有开放端口；
 *   3. 排除已知的调试端口后，用配对码逐个试，成功的那个就是配对端口；
 *   4. 配对成功再把调试端口接上，让设备直接变成可用状态。
 *
 * 只对调用方指定（或从已连接设备推断）的同一台手机操作。
 */
import { parseDevices, resolveAdb, runAdb } from './adb.js'
import { detectLocalHosts, hostFromDevices, scanPorts } from './scan.js'

/** 默认扫描区间：Android 的临时端口落在这一段。 */
const DEFAULT_PORT_FROM = 32768
const DEFAULT_PORT_TO = 61000

/**
 * 从 \`adb mdns services\` 输出里找配对服务。
 * @param {string} stdout - adb 原始输出。
 * @returns {{host: string, port: number} | null} 找到的配对服务地址。
 */
function pairingFromMdns(stdout) {
  for (const line of String(stdout).split(String.fromCharCode(10))) {
    if (!line.includes('_adb-tls-pairing')) continue
    const match = line.trim().match(/([0-9]{1,3}(?:\.[0-9]{1,3}){3}):([0-9]{2,5})/)
    if (match) return { host: match[1], port: Number(match[2]) }
  }
  return null
}

/**
 * 自动完成配对与连接。
 * @param {object} input - 输入参数。
 * @param {string} input.code - 六位配对码。
 * @param {string} [input.host] - 手机地址；缺省从已连接设备推断。
 * @param {number} [input.portFrom] - 扫描起始端口。
 * @param {number} [input.portTo] - 扫描结束端口。
 * @param {number} [input.concurrency] - 扫描并发数。
 * @param {AbortSignal} [input.signal] - 取消信号。
 * @returns {Promise<{ok: boolean, paired: boolean, connected: boolean, serial: string, target: string, output: string, openPorts: number[]}>} 结果。
 */
export async function autoPair(input) {
  const adbPath = resolveAdb()
  const code = String(input.code ?? '').trim()
  if (!/^[0-9]{6}$/.test(code)) throw new Error('配对码应当是六位数字，收到的是：' + (code || '空'))

  const before = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
  const explicitHost = String(input.host ?? '').trim()
  const fromDevices = hostFromDevices(before)
  const localHosts = explicitHost ? [] : detectLocalHosts()
  const host = explicitHost || fromDevices || localHosts[0] || ''
  if (!host) {
    throw new Error('识别不到要连的手机：请确认手机连着 WiFi，或用 host 参数给出手机 IP。')
  }
  const hostSource = explicitHost ? '参数指定' : fromDevices === host ? '已连接设备' : '本机网卡'

  const knownPorts = new Set(
    before
      .map((device) => String(device.serial).split(':')[1])
      .filter(Boolean)
      .map(Number),
  )

  // 1) mDNS 快路径
  let target = ''
  const mdns = await runAdb(['mdns', 'services'], { adbPath, timeoutMs: 12_000 })
  const found = pairingFromMdns(mdns.stdout)
  if (found && (!input.host || found.host === host)) target = found.host + ':' + found.port

  // 2) 端口探测兜底
  let openPorts = []
  if (!target) {
    // 不填 IP 时默认就是这台手机自己：容器与手机共享网络命名空间，wlan0 即手机局域网地址。
    openPorts = await scanPorts(
      host,
      Number(input.portFrom ?? DEFAULT_PORT_FROM),
      Number(input.portTo ?? DEFAULT_PORT_TO),
      { concurrency: Number(input.concurrency ?? 600), timeoutMs: 220, signal: input.signal },
    )
    const candidates = openPorts.filter((port) => !knownPorts.has(port))
    for (const port of candidates) {
      const attempt = host + ':' + port
      const paired = await runAdb(['pair', attempt, code], { adbPath, timeoutMs: 20_000 })
      const text = (paired.stdout + paired.stderr).trim()
      if (/Successfully paired/i.test(text)) {
        target = attempt
        break
      }
    }
  } else {
    const paired = await runAdb(['pair', target, code], { adbPath, timeoutMs: 20_000 })
    if (!/Successfully paired/i.test((paired.stdout + paired.stderr).trim())) target = ''
  }

  if (!target) {
    return {
      ok: false,
      paired: false,
      connected: false,
      serial: '',
      target: '',
      host,
      hostSource,
      output: openPorts.length
        ? '找到开放端口 ' + openPorts.join(', ') + '，但配对码在这些端口上都没通过。请确认配对界面仍开着、配对码没过期。'
        : '没有发现配对端口。请确认手机已打开「无线调试 → 使用配对码配对设备」，并且与电脑在同一网络。',
      openPorts,
    }
  }

  // 3) 配对成功后把调试端口接上
  const pairingHost = target.split(':')[0]
  const after = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
  let connected = after.some((device) => device.state === 'device')
  let serial = after.filter((device) => device.state === 'device').map((device) => device.serial).join(', ')

  if (!connected) {
    const debugCandidates = openPorts.filter((port) => !knownPorts.has(port) && target !== pairingHost + ':' + port)
    const retryPorts = [...new Set([...debugCandidates, ...knownPorts])]
    for (const port of retryPorts) {
      await runAdb(['connect', pairingHost + ':' + port], { adbPath, timeoutMs: 20_000 })
    }
    const settled = parseDevices((await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })).stdout)
    connected = settled.some((device) => device.state === 'device')
    serial = settled.filter((device) => device.state === 'device').map((device) => device.serial).join(', ')
  }

  return {
    ok: true,
    paired: true,
    connected,
    serial,
    target,
    host,
    hostSource,
    output:
      '已配对 ' + target + '（目标来自' + hostSource + '）' +
      (connected ? '，设备已就绪：' + serial : '；但调试端口还没连上，请在面板里用 host:port 连接一次。'),
    openPorts,
  }
}
