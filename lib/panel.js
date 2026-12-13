/**
 * adb 管理面板：宿主侧 HTTP 路由 + 服务端渲染的页面。
 *
 * 两条硬要求决定了这里的写法：
 *
 * 1) 不依赖浏览器 fetch —— 数据在服务端就渲染进 HTML，操作走普通表单 POST。
 * 2) **HTTP 请求绝不能挂着等 adb**。自动配对要走 mDNS、扫端口、多次配对尝试，
 *    几十秒都可能；如果让 POST 一直等结果，浏览器对同一域名的连接会被占满，
 *    表现为「界面还在但点什么都没反应，一刷新就卡死」。
 *    所以所有慢动作丢进后台任务，请求立刻 302 返回，页面靠 meta refresh 看进展。
 */
import { parseDevices, resolveAdb, runAdb } from './adb.js'
import { autoPair } from './pair.js'
import { LOG_PATH, readLog, readState, writeState } from './state.js'

/** 面板路由前缀。 */
export const ROUTE_PREFIX = '/dsha-adb'

/** 单次读取请求体的上限。 */
const MAX_BODY = 64 * 1024
/** 快照缓存有效期：避免每次刷新都去 fork 一次 adb。 */
const SNAPSHOT_TTL_MS = 2000
/** 快照整体超时：adb 万一卡住，也不能让请求跟着卡。 */
const SNAPSHOT_TIMEOUT_MS = 4000
/** 后台任务的保留时长。 */
const JOB_TTL_MS = 10 * 60 * 1000

function readBody(req, kind) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > MAX_BODY) req.destroy()
    })
    req.on('end', () => {
      if (kind === 'json') {
        try {
          const parsed = JSON.parse(raw || '{}')
          resolve(parsed && typeof parsed === 'object' ? parsed : {})
        } catch {
          resolve({})
        }
        return
      }
      try {
        const out = {}
        for (const [key, value] of new URLSearchParams(raw)) out[key] = value
        resolve(out)
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  })
  res.end(html)
}

function sendRedirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': 0 })
  res.end()
}

/** 给任意 Promise 套一个超时，超时返回兜底值而不是一直挂着。 */
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ])
}

/** 快照缓存。 */
let snapshotCache = { at: 0, value: null }

async function collectSnapshot() {
  const state = readState()
  let adbPath = ''
  let version = ''
  let devices = []
  let error = ''
  try {
    adbPath = resolveAdb()
    const v = await runAdb(['version'], { adbPath, timeoutMs: 4000 })
    version = (v.stdout || v.stderr).trim().split(String.fromCharCode(10)).slice(0, 2).join(' · ')
    const d = await runAdb(['devices', '-l'], { adbPath, timeoutMs: 5000 })
    devices = parseDevices(d.stdout)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  return { enabled: state.enabled, adbPath, version, devices, error, logPath: LOG_PATH }
}

/** 采集是否正在进行（单飞：同一时刻只允许一次，避免并发 fork 出一堆 adb）。 */
let collecting = false

/** 还没采到数据时的占位快照，页面据此显示「正在读取」并稍后自刷。 */
function placeholderSnapshot(reason) {
  return {
    enabled: readState().enabled,
    adbPath: '',
    version: '',
    devices: [],
    error: reason ?? '',
    stale: true,
    logPath: LOG_PATH,
  }
}

/** 后台采一次快照，绝不阻塞调用方。 */
function scheduleCollect() {
  if (collecting) return
  collecting = true
  collectSnapshot()
    .then((value) => {
      snapshotCache = { at: Date.now(), value }
    })
    .catch(() => {
      snapshotCache = { at: Date.now(), value: placeholderSnapshot('adb 响应超时') }
    })
    .finally(() => {
      collecting = false
    })
}

/**
 * 取一份设备快照。
 *
 * **默认路径永不等待 adb**：有缓存就用缓存，没缓存就触发一次后台采集并立刻返回占位。
 * 这是「网页能动但所有操作都在排队」的根治点 —— 只要面板请求一直挂着，
 * 浏览器对该域名的连接名额就被占住，发消息、写数据都得排在后面。
 * 只有显式的 JSON 接口才用 wait 模式同步拿真实数据。
 * @param {{skip?: boolean, wait?: boolean}} [options] - skip 不采集；wait 同步等待结果。
 * @returns {Promise<object>} 快照。
 */
async function snapshot(options = {}) {
  const now = Date.now()
  const cached = snapshotCache.value
  if (cached && now - snapshotCache.at < SNAPSHOT_TTL_MS) return cached

  if (options.wait) {
    const value = await withTimeout(collectSnapshot(), SNAPSHOT_TIMEOUT_MS, placeholderSnapshot('adb 响应超时'))
    snapshotCache = { at: Date.now(), value }
    return value
  }

  if (!options.skip) scheduleCollect()
  return cached ?? placeholderSnapshot('')
}

async function performAction(body) {
  const action = String(body.action ?? '')
  const adbPath = resolveAdb()
  if (action === 'server-restart') {
    await runAdb(['kill-server'], { adbPath, timeoutMs: 8000 })
    const started = await runAdb(['start-server'], { adbPath, timeoutMs: 15000 })
    return { ok: started.code === 0, output: (started.stdout + started.stderr).trim() || 'adb server 已重启' }
  }
  if (action === 'connect' || action === 'disconnect') {
    const target = String(body.target ?? '').trim()
    if (!target) return { ok: false, output: '需要 host:port' }
    const done = await runAdb([action, target], { adbPath, timeoutMs: 20000 })
    return { ok: done.code === 0, output: (done.stdout + done.stderr).trim() }
  }
  if (action === 'pair') {
    const target = String(body.target ?? '').trim()
    const code = String(body.code ?? '').trim()
    if (!target || !code) return { ok: false, output: '配对需要 host:port 和六位配对码' }
    const paired = await runAdb(['pair', target, code], { adbPath, timeoutMs: 20000 })
    const text = (paired.stdout + paired.stderr).trim()
    return { ok: /Successfully paired/i.test(text), output: text }
  }
  if (action === 'auto-pair') {
    const code = String(body.code ?? '').trim()
    const host = String(body.host ?? '').trim()
    const result = await autoPair(host ? { code, host } : { code })
    return { ok: result.ok, output: result.output }
  }
  return { ok: false, output: '未知动作：' + action }
}

/** 后台任务表：慢动作放这里跑，HTTP 立刻返回。 */
const jobs = new Map()
/** 当前在跑的任务（同时只允许一个，避免用户连点堆叠）。 */
let runningJob = null

const ACTION_LABELS = {
  'auto-pair': '自动查找并配对',
  pair: '配对',
  connect: '连接设备',
  disconnect: '断开连接',
  'server-restart': '重启 adb server',
}

function startJob(kind, runner) {
  const id = 'j' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36)
  const job = { id, kind, status: 'running', ok: false, message: '', startedAt: Date.now() }
  jobs.set(id, job)
  for (const [key, value] of jobs) {
    if (Date.now() - value.startedAt > JOB_TTL_MS) jobs.delete(key)
  }
  runningJob = job
  Promise.resolve()
    .then(runner)
    .then((result) => {
      job.status = 'done'
      job.ok = result.ok !== false
      job.message = String(result.output ?? '')
    })
    .catch((cause) => {
      job.status = 'done'
      job.ok = false
      job.message = cause instanceof Error ? cause.message : String(cause)
    })
    .finally(() => {
      job.finishedAt = Date.now()
      if (runningJob === job) runningJob = null
      snapshotCache = { at: 0, value: null }
    })
  return job
}

/** 面板样式从同级文件读入：样式很长，放在独立的 .css 里更好维护。 */
const PANEL_CSS = (await import('node:fs')).readFileSync(new URL('./panel.css', import.meta.url), 'utf8')

/** HTML 转义。 */
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * 服务端渲染整个面板。
 * @param {object} data - 快照。
 * @param {Array<object>} entries - 日志条目（新的在前）。
 * @param {{message: string, ok: boolean, auto: boolean, running: boolean}} opts - 提示与刷新选项。
 * @returns {string} 完整 HTML。
 */
function renderPanel(data, entries, opts) {
  const statePill = data.enabled
    ? '<span class="pill on"><span class="dot"></span>已启用</span>'
    : '<span class="pill off"><span class="dot"></span>已停用</span>'

  let notice = ''
  if (opts.running) {
    notice =
      '<div class="notice busy"><span class="spin"></span><span class="notice-text">' +
      esc(opts.message || '正在执行…') + '（页面会自动刷新，完成前不用重复点击）</span></div>'
  } else if (data.stale) {
    notice =
      '<div class="notice busy"><span class="spin"></span><span class="notice-text">' +
      '正在读取设备信息…（页面稍后自动刷新，不影响 DSH 其它操作）</span></div>'
  } else if (opts.message) {
    notice = '<div class="notice ' + (opts.ok ? 'ok' : 'bad') + '"><span class="notice-text">' + esc(opts.message) + '</span></div>'
  } else if (data.error) {
    notice = '<div class="notice bad"><span class="notice-text">' + esc(data.error) + '</span></div>'
  }

  const busy = opts.running ? ' disabled' : ''

  const toggleForm =
    '<form method="post" action="' + ROUTE_PREFIX + '/do">' +
    '<input type="hidden" name="action" value="toggle">' +
    '<input type="hidden" name="enabled" value="' + (data.enabled ? '0' : '1') + '">' +
    '<button class="btn ' + (data.enabled ? 'outline' : 'primary') + '" type="submit">' +
    (data.enabled ? '停用 adb 工具' : '启用 adb 工具') + '</button></form>'

  const restartForm =
    '<form method="post" action="' + ROUTE_PREFIX + '/do">' +
    '<input type="hidden" name="action" value="server-restart">' +
    '<button class="btn outline" type="submit"' + busy + '>重启 adb server</button></form>'

  const refreshLink = '<a class="btn outline sm" href="' + ROUTE_PREFIX + '/panel">刷新</a>'
  const autoOn = opts.auto || opts.running
  const autoLink =
    '<a class="btn outline sm" href="' + ROUTE_PREFIX + '/panel?auto=' + (autoOn && !opts.running ? '0' : '1') + '">' +
    (autoOn && !opts.running ? '关闭自动刷新' : '开启自动刷新') + '</a>'

  const deviceRows = data.devices.length
    ? data.devices.map((d) =>
        '<div class="dev"><div><div class="dev-name">' + esc(d.model || d.device || '未知机型') + '</div>' +
        '<div class="dev-serial">' + esc(d.serial) + '</div></div>' +
        '<span class="pill ' + (d.state === 'device' ? 'on' : 'off') + '"><span class="dot"></span>' +
        esc(d.state) + '</span></div>').join('')
    : '<div class="empty">没有已连接的设备</div>'

  const logRows = entries.length
    ? entries.map((e) => {
        const clock = e.ts ? new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
        return '<div class="entry"><div class="entry-head">' +
          '<span class="entry-time">' + esc(clock) + '</span>' +
          '<span class="entry-act">' + esc(e.action) + '</span>' +
          '<span class="entry-code ' + (e.code === 0 ? 'ok' : 'bad') + '">exit=' + esc(e.code) + '</span>' +
          '<span class="entry-ms">' + esc(e.ms) + 'ms</span></div>' +
          (e.detail ? '<div class="entry-detail">' + esc(e.detail) + '</div>' : '') +
          (e.output ? '<div class="entry-out">' + esc(String(e.output).slice(0, 600)) + '</div>' : '') +
          '</div>'
      }).join('')
    : '<div class="empty">还没有记录</div>'

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>ADB 管理</title><style>' + PANEL_CSS + '</style>' +
    (opts.running || data.stale ? '<meta http-equiv="refresh" content="3">' : '') +
    '</head><body><div class="wrap">' +
    '<div class="head"><h1 class="title">ADB 管理</h1>' + statePill + '</div>' + notice +
    '<div class="card">' +
    '<div class="kv"><span class="k">adb 路径</span><span class="v">' + esc(data.adbPath || '未找到') + '</span></div>' +
    '<div class="kv"><span class="k">版本</span><span class="v">' + esc(data.version || '—') + '</span></div>' +
    '<div class="row" style="margin-top:12px">' + toggleForm + restartForm + refreshLink + autoLink + '</div>' +
    '</div>' +
    '<div class="card"><div class="card-title">设备</div>' + deviceRows + '</div>' +
    '<div class="card"><div class="card-title">自动配对</div>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack">' +
    '<input type="hidden" name="action" value="auto-pair">' +
    '<input type="text" name="code" placeholder="六位配对码（只填这个就行）" inputmode="numeric" autocomplete="off">' +
    '<input type="text" name="host" placeholder="手机 IP（可选，留空自动用本机地址）" autocomplete="off">' +
    '<button class="btn primary" type="submit"' + busy + '>自动查找并配对</button>' +
    '</form>' +
    '<div class="entry-detail" style="margin-top:8px">提交后本页立刻返回，配对在后台跑；' +
    '不填 IP 时用本机无线网卡地址，在它的高位端口里逐个找配对服务。</div>' +
    '</div>' +
    '<div class="card"><div class="card-title">手动连接</div>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack">' +
    '<input type="text" name="target" placeholder="host:port，例如 192.168.2.168:37257" autocomplete="off">' +
    '<div class="row"><button class="btn outline" name="action" value="connect" type="submit"' + busy + '>连接</button>' +
    '<button class="btn outline" name="action" value="disconnect" type="submit"' + busy + '>断开</button></div>' +
    '</form>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack" style="margin-top:10px">' +
    '<input type="text" name="target" placeholder="配对端口 host:port（已知端口时用）" autocomplete="off">' +
    '<input type="text" name="code" placeholder="六位配对码" inputmode="numeric" autocomplete="off">' +
    '<button class="btn outline" name="action" value="pair" type="submit"' + busy + '>按端口配对</button>' +
    '</form></div>' +
    '<div class="card"><div class="card-title">adb 日志</div>' + logRows + '</div>' +
    '</div></body></html>'
}

/**
 * 把面板路由挂到宿主 webServer。
 *
 * 每个 handler 都保证有响应：慢动作一律走后台任务，请求本身永远在毫秒级返回。
 * @param {object} ctx - 已注入 webServer 的上下文。
 */
export function registerAdbPanel(ctx) {
  const routes = [
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/panel',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const jobId = url.searchParams.get('job') ?? ''
          const job = jobId ? jobs.get(jobId) : null
          const running = Boolean(job && job.status === 'running')
          // 操作执行中就别再抢 adb：页面必须保持秒开，这是之前「点哪都不响应」的根因。
          const data = await snapshot({ skip: running })
          const html = renderPanel(data, readLog(120), {
            running,
            message: running
              ? '正在执行：' + (ACTION_LABELS[job.kind] || job.kind) + '…'
              : job
                ? job.message
                : url.searchParams.get('msg') ?? '',
            ok: job ? job.ok : url.searchParams.get('ok') === '1',
            auto: url.searchParams.get('auto') === '1',
          })
          sendHtml(res, html)
        } catch (cause) {
          sendHtml(res, '<!doctype html><meta charset="utf-8"><body style="font:14px sans-serif;padding:16px">' +
            '面板渲染失败：' + esc(cause instanceof Error ? cause.message : String(cause)) +
            '<br><br><a href="' + ROUTE_PREFIX + '/panel">重试</a></body>')
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/do',
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') return sendRedirect(res, ROUTE_PREFIX + '/panel')
          const body = await readBody(req, 'form')

          if (body.action === 'toggle') {
            const saved = writeState({ enabled: body.enabled === '1' })
            return sendRedirect(
              res,
              ROUTE_PREFIX + '/panel?' + new URLSearchParams({
                msg: saved.enabled ? '已启用 adb 工具' : '已停用 adb 工具',
                ok: '1',
              }).toString(),
            )
          }

          if (runningJob !== null) {
            return sendRedirect(
              res,
              ROUTE_PREFIX + '/panel?' + new URLSearchParams({
                job: runningJob.id,
                msg: '已有操作在执行，请等它完成',
                ok: '0',
              }).toString(),
            )
          }

          const job = startJob(String(body.action ?? ''), () => performAction(body))
          sendRedirect(res, ROUTE_PREFIX + '/panel?job=' + job.id)
        } catch (cause) {
          sendRedirect(
            res,
            ROUTE_PREFIX + '/panel?' + new URLSearchParams({
              msg: '提交失败：' + (cause instanceof Error ? cause.message : String(cause)),
              ok: '0',
            }).toString(),
          )
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/status',
      handler: async (_req, res) => {
        try {
          sendJson(res, 200, await snapshot({ wait: true }))
        } catch (cause) {
          sendJson(res, 500, { error: String(cause) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/log',
      handler: (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const limit = Number(url.searchParams.get('limit') ?? 200)
          sendJson(res, 200, { entries: readLog(Number.isFinite(limit) ? limit : 200), path: LOG_PATH })
        } catch (cause) {
          sendJson(res, 500, { error: String(cause) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/toggle',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
        try {
          const body = await readBody(req, 'json')
          sendJson(res, 200, writeState({ enabled: body.enabled !== false }))
        } catch (cause) {
          sendJson(res, 500, { error: String(cause) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/action',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
        try {
          const body = await readBody(req, 'json')
          if (runningJob !== null) return sendJson(res, 429, { ok: false, output: '已有操作在执行' })
          const job = startJob(String(body.action ?? ''), () => performAction(body))
          sendJson(res, 202, { job: job.id, status: job.status })
        } catch (cause) {
          sendJson(res, 500, { ok: false, output: cause instanceof Error ? cause.message : String(cause) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/job',
      handler: (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const job = jobs.get(url.searchParams.get('id') ?? '')
          if (!job) return sendJson(res, 404, { error: 'no such job' })
          sendJson(res, 200, { id: job.id, kind: job.kind, status: job.status, ok: job.ok, message: job.message })
        } catch (cause) {
          sendJson(res, 500, { error: String(cause) })
        }
      },
    },
  ]
  for (const route of routes) {
    ctx.effect(() => ctx.webServer.register(route), 'dsh-tool-adb: ' + route.path)
  }
}
