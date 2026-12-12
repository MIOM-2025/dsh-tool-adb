/**
 * 无线调试的端口发现。
 *
 * Android 的「无线调试」把调试端口和配对端口分成两个随机高位端口，配对码只认配对端口。
 * 理想路径是 mDNS（_adb-tls-pairing._tcp），但在容器/受限网络里组播常常收不到，
 * 所以这里再提供一条兜底：对本机可达的 ports 区间做并发 TCP 探测，把开放端口全找出来，
 * 再由调用方用配对码逐个试。
 *
 * 只做 TCP connect，不发送任何数据，探测目标是用户自己指定/已连接的手机。
 */
import net from 'node:net'
import os from 'node:os'

/**
 * 探测单个端口是否接受 TCP 连接。
 * @param {string} host - 目标主机。
 * @param {number} port - 端口。
 * @param {number} timeoutMs - 连接超时。
 * @returns {Promise<boolean>} 可连接返回 true。
 */
function probe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    try {
      socket.connect(port, host)
    } catch {
      finish(false)
    }
  })
}

/**
 * 并发扫描一段端口，返回所有开放的端口。
 * @param {string} host - 目标主机。
 * @param {number} from - 起始端口（含）。
 * @param {number} to - 结束端口（含）。
 * @param {object} [options] - 扫描选项。
 * @param {number} [options.concurrency] - 并发数。
 * @param {number} [options.timeoutMs] - 单端口超时。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<number[]>} 升序的开放端口列表。
 */
export async function scanPorts(host, from, to, options = {}) {
  const { concurrency = 200, timeoutMs = 250, signal } = options
  const open = []
  let cursor = from
  let sinceYield = 0
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return
      const port = cursor
      cursor += 1
      if (port > to) return
      if (await probe(host, port, timeoutMs)) open.push(port)
      // 定期让出事件循环：扫描再急，也不能让同一进程里的 HTTP 请求饿死。
      if (++sinceYield % 32 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  return open.sort((a, b) => a - b)
}

/**
 * 从 adb 设备序列号里取出主机地址（序列号形如 192.168.2.168:37257）。
 * @param {Array<{serial: string}>} devices - 设备列表。
 * @returns {string} 主机地址；取不到时返回空串。
 */
export function hostFromDevices(devices) {
  for (const device of devices) {
    const at = String(device.serial).indexOf(':')
    if (at > 0) return String(device.serial).slice(0, at)
  }
  return ''
}

/** 不像手机局域网地址的网段前缀（回环、链路本地、容器虚拟网桥）。 */
const NOT_LAN_PREFIXES = ['127.', '169.254.', '172.17.', '172.18.', '172.19.']
/** 虚拟网卡名，排除掉以免把容器/虚拟机的地址当成手机。 */
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|tun|tap|lo)/i

/**
 * 识别本机在局域网里的 IPv4 地址。
 *
 * 这个插件跑在手机自己的容器里，容器与手机共享网络命名空间，
 * 所以 wlan0 的地址就是手机在 WiFi 里的地址 —— 不填 IP 时用它当默认目标最省事。
 * @returns {string[]} 候选地址，无线网卡在前，去重。
 */
export function detectLocalHosts() {
  const wireless = []
  const others = []
  const nets = os.networkInterfaces()
  for (const [name, list] of Object.entries(nets)) {
    if (VIRTUAL_IFACE.test(name)) continue
    for (const info of list || []) {
      const family = typeof info.family === 'string' ? info.family : String(info.family)
      if (family !== 'IPv4' && family !== '4') continue
      if (info.internal) continue
      const address = info.address
      if (NOT_LAN_PREFIXES.some((prefix) => address.startsWith(prefix))) continue
      if (/^wlan|^wifi|^ap/i.test(name)) wireless.push(address)
      else others.push(address)
    }
  }
  return [...new Set([...wireless, ...others])]
}
