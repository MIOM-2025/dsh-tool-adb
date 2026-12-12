/**
 * adb 管理面板：宿主侧 HTTP 路由 + 服务端渲染的页面。
 *
 * 设计上有意不依赖浏览器 fetch：页面数据在服务端就渲染进 HTML，所有操作走
 * 普通表单 POST（PRG：提交 → 302 → 回到面板），因此在任何 iframe / 严格 CSP /
 * 老浏览器里都同样能用。JSON 接口保留给工具与将来使用。
 *
 *   GET  /dsha-adb/panel        面板页面（?auto=1 开自动刷新，?msg= 显示提示）
 *   POST /dsha-adb/do           表单动作入口（PRG 重定向回面板）
 *   GET  /dsha-adb/api/status   设备与版本快照
 *   GET  /dsha-adb/api/log      调用日志
 *   POST /dsha-adb/api/toggle   启停插件工具
 *   POST /dsha-adb/api/action   执行 adb 动作
 */
import { parseDevices, resolveAdb, runAdb } from './adb.js'
import { autoPair } from './pair.js'
import { LOG_PATH, readLog, readState, writeState } from './state.js'

/** 面板路由前缀。 */
export const ROUTE_PREFIX = '/dsha-adb'

/** 单次读取请求体的上限。 */
const MAX_BODY = 64 * 1024

/**
 * 读取请求体并解析。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {'json'|'form'} kind - 解析方式。
 * @returns {Promise<Record<string, string>>} 字段表。
 */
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

/**
 * 发 JSON 响应。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - 状态码。
 * @param {unknown} body - 响应体。
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** HTML 转义。 */
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * 采集状态快照。
 * @returns {Promise<object>} 面板所需状态。
 */
async function snapshot() {
  const state = readState()
  let adbPath = ''
  let version = ''
  let devices = []
  let error = ''
  try {
    adbPath = resolveAdb()
    const v = await runAdb(['version'], { adbPath, timeoutMs: 10_000 })
    version = (v.stdout || v.stderr).trim().split(String.fromCharCode(10)).slice(0, 2).join(' · ')
    const d = await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })
    devices = parseDevices(d.stdout)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  return { enabled: state.enabled, adbPath, version, devices, error, logPath: LOG_PATH }
}

/**
 * 执行一次面板动作。
 * @param {Record<string, string>} body - 动作参数。
 * @returns {Promise<{ok: boolean, output: string}>} 结果。
 */
async function performAction(body) {
  const action = String(body.action ?? '')
  const adbPath = resolveAdb()
  if (action === 'server-restart') {
    await runAdb(['kill-server'], { adbPath, timeoutMs: 15_000 })
    const started = await runAdb(['start-server'], { adbPath, timeoutMs: 30_000 })
    return { ok: started.code === 0, output: (started.stdout + started.stderr).trim() || 'adb server 已重启' }
  }
  if (action === 'connect' || action === 'disconnect') {
    const target = String(body.target ?? '').trim()
    if (!target) return { ok: false, output: '需要 host:port' }
    const done = await runAdb([action, target], { adbPath, timeoutMs: 60_000 })
    return { ok: done.code === 0, output: (done.stdout + done.stderr).trim() }
  }
  if (action === 'pair') {
    const target = String(body.target ?? '').trim()
    const code = String(body.code ?? '').trim()
    if (!target || !code) return { ok: false, output: '配对需要 host:port 和六位配对码' }
    const paired = await runAdb(['pair', target, code], { adbPath, timeoutMs: 60_000 })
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

/** 面板样式：取 DeepSeek Harness 的设计 token（bluish 中性阶 + deepseek 品牌色），亮暗双套。 */
const PANEL_CSS = `
:root {
  --dsw-bg-base: #ffffff;
  --dsw-bg-layer-1: #ffffff;
  --dsw-bg-layer-2: #f9fafb;
  --dsw-bg-layer-3: #f1f3f5;
  --dsw-label-primary: #0f1115;
  --dsw-label-secondary: #61666b;
  --dsw-label-tertiary: #81858c;
  --dsw-border-l1: #0000000a;
  --dsw-border-l2: #0000001a;
  --dsw-border-l3: #0000001f;
  --dsw-interactive-hover: #2631480f;
  --dsw-interactive-active: #2631481a;
  --dsw-brand: #4176e6;
  --dsw-success: #22c55e;
  --dsw-error: #ef4444;
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 8px;
  --dsw-radius-md: 12px;
  --dsw-radius-lg: 16px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --dsw-bg-base: #151517;
    --dsw-bg-layer-1: #232324;
    --dsw-bg-layer-2: #2c2c2e;
    --dsw-bg-layer-3: #353638;
    --dsw-label-primary: #f9fafb;
    --dsw-label-secondary: #cfd3d6;
    --dsw-label-tertiary: #adb2b8;
    --dsw-border-l1: #ffffff0f;
    --dsw-border-l2: #ffffff1f;
    --dsw-border-l3: #ffffff29;
    --dsw-interactive-hover: #ffffff14;
    --dsw-interactive-active: #ffffff24;
    --dsw-brand: #5686fe;
    --dsw-success: #4ed17e;
    --dsw-error: #f25a5a;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--dsw-bg-base);
  color: var(--dsw-label-primary);
  font: 14px/22px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.wrap { padding: 16px; max-width: 720px; }
.head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.title { font-size: 15px; font-weight: 600; margin: 0; letter-spacing: .01em; }
.card {
  background: var(--dsw-bg-layer-1);
  border: .5px solid var(--dsw-border-l2);
  border-radius: var(--dsw-radius-md);
  padding: 14px;
  margin-bottom: 12px;
}
.card-title { font-size: 13px; font-weight: 600; color: var(--dsw-label-secondary); margin: 0 0 10px; }
.kv { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 5px 0; }
.kv + .kv { border-top: .5px solid var(--dsw-border-l1); }
.k { color: var(--dsw-label-tertiary); font-size: 12px; white-space: nowrap; }
.v {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px; color: var(--dsw-label-secondary);
  text-align: right; word-break: break-all;
}
.pill {
  display: inline-flex; align-items: center; gap: 5px;
  height: 22px; padding: 0 9px; border-radius: 999px;
  font-size: 12px; border: .5px solid var(--dsw-border-l2); color: var(--dsw-label-secondary);
}
.pill .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-label-tertiary); }
.pill.on { color: var(--dsw-success); border-color: var(--dsw-success); }
.pill.on .dot { background: var(--dsw-success); }
.pill.off { color: var(--dsw-error); border-color: var(--dsw-error); }
.pill.off .dot { background: var(--dsw-error); }
.btn {
  box-sizing: border-box; height: 36px; padding: 0 14px;
  border: none; border-radius: var(--dsw-radius-md); cursor: pointer;
  font-size: 14px; font-family: inherit; line-height: 22px;
  background: transparent; color: var(--dsw-label-primary);
  transition: background .12s ease;
}
.btn:active { background: var(--dsw-interactive-active); }
.btn:disabled { opacity: .4; cursor: not-allowed; }
.btn.primary { background: var(--dsw-label-primary); color: var(--dsw-bg-base); font-weight: 500; }
.btn.outline { border: .5px solid var(--dsw-border-l3); }
.btn.sm { height: 28px; padding: 0 10px; font-size: 12px; border-radius: var(--dsw-radius-sm); }
@media (hover: hover) {
  .btn.outline:hover { background: var(--dsw-interactive-hover); }
  .btn.primary:hover:not(:disabled) { background: var(--dsw-bg-layer-3); }
}
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row.end { justify-content: flex-end; }
.stack { display: grid; gap: 8px; }
input[type=text] {
  box-sizing: border-box; width: 100%; height: 36px; padding: 0 12px;
  background: var(--dsw-bg-layer-2); color: var(--dsw-label-primary);
  border: .5px solid var(--dsw-border-l2); border-radius: var(--dsw-radius-md);
  font: 13px/22px inherit; outline: none;
}
input[type=text]:focus { border-color: var(--dsw-brand); }
input::placeholder { color: var(--dsw-label-tertiary); }
.dev { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 0; }
.dev + .dev { border-top: .5px solid var(--dsw-border-l1); }
.dev-name { font-size: 13px; }
.dev-serial { font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: var(--dsw-label-tertiary); }
.log { display: grid; gap: 0; }
.entry { padding: 8px 0; border-top: .5px solid var(--dsw-border-l1); }
.entry:first-child { border-top: none; }
.entry-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.entry-time { color: var(--dsw-label-tertiary); font-variant-numeric: tabular-nums; }
.entry-act { color: var(--dsw-brand); font-weight: 500; }
.entry-code.ok { color: var(--dsw-success); }
.entry-code.bad { color: var(--dsw-error); }
.entry-ms { color: var(--dsw-label-tertiary); }
.entry-detail { color: var(--dsw-label-tertiary); font-size: 11px; margin-top: 2px; word-break: break-all; }
.entry-out {
  margin-top: 4px; padding: 7px 9px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-bg-layer-2); color: var(--dsw-label-secondary);
  font-family: ui-monospace, Menlo, monospace; font-size: 11px; line-height: 1.5;
  white-space: pre-wrap; word-break: break-all; max-height: 84px; overflow: hidden;
}
.empty { color: var(--dsw-label-tertiary); font-size: 12px; padding: 10px 0; text-align: center; }
.notice {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 10px 12px; margin-bottom: 12px; border-radius: var(--dsw-radius-md);
  font-size: 13px; border: .5px solid var(--dsw-border-l2);
  background: var(--dsw-bg-layer-1); color: var(--dsw-label-secondary);
}
.notice.ok { border-color: var(--dsw-success); }
.notice.bad { border-color: var(--dsw-error); }
.notice-text { white-space: pre-wrap; word-break: break-all; }
.mono { font-family: ui-monospace, Menlo, monospace; }
`

/**
 * 服务端渲染整个面板。
 * @param {object} data - snapshot 的结果。
 * @param {Array<object>} entries - 日志条目（新的在前）。
 * @param {{message: string, ok: boolean, auto: boolean}} opts - 提示与刷新选项。
 * @returns {string} 完整 HTML。
 */
function renderPanel(data, entries, opts) {
  const statePill = data.enabled
    ? '<span class="pill on"><span class="dot"></span>已启用</span>'
    : '<span class="pill off"><span class="dot"></span>已停用</span>'

  const notice = opts.message
    ? '<div class="notice ' + (opts.ok ? 'ok' : 'bad') + '"><span class="notice-text">' + esc(opts.message) + '</span></div>'
    : data.error
      ? '<div class="notice bad"><span class="notice-text">' + esc(data.error) + '</span></div>'
      : ''

  const toggleForm =
    '<form method="post" action="' + ROUTE_PREFIX + '/do">' +
    '<input type="hidden" name="action" value="toggle">' +
    '<input type="hidden" name="enabled" value="' + (data.enabled ? '0' : '1') + '">' +
    '<button class="btn ' + (data.enabled ? 'outline' : 'primary') + '" type="submit">' +
    (data.enabled ? '停用 adb 工具' : '启用 adb 工具') +
    '</button></form>'

  const restartForm =
    '<form method="post" action="' + ROUTE_PREFIX + '/do">' +
    '<input type="hidden" name="action" value="server-restart">' +
    '<button class="btn outline" type="submit">重启 adb server</button></form>'

  const autoLabel = opts.auto ? '关闭自动刷新' : '开启自动刷新'
  const autoLink = ROUTE_PREFIX + '/panel?auto=' + (opts.auto ? '0' : '1')
  const refreshLink = '<a class="btn outline sm" href="' + ROUTE_PREFIX + '/panel' +
    (opts.auto ? '?auto=1' : '') + '" style="display:inline-flex;align-items:center;text-decoration:none">刷新</a>'
  const autoAnchor = '<a class="btn outline sm" href="' + autoLink +
    '" style="display:inline-flex;align-items:center;text-decoration:none">' + autoLabel + '</a>'

  const deviceRows = data.devices.length
    ? data.devices.map((d) =>
        '<div class="dev"><div>' +
        '<div class="dev-name">' + esc(d.model || d.device || '未知机型') + '</div>' +
        '<div class="dev-serial">' + esc(d.serial) + '</div>' +
        '</div><span class="pill ' + (d.state === 'device' ? 'on' : 'off') + '"><span class="dot"></span>' +
        esc(d.state) + '</span></div>').join('')
    : '<div class="empty">没有已连接的设备</div>'

  const logRows = entries.length
    ? entries.map((e) => {
        const clock = e.ts ? new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
        const okClass = e.code === 0 ? 'ok' : 'bad'
        return '<div class="entry"><div class="entry-head">' +
          '<span class="entry-time">' + esc(clock) + '</span>' +
          '<span class="entry-act">' + esc(e.action) + '</span>' +
          '<span class="entry-code ' + okClass + '">exit=' + esc(e.code) + '</span>' +
          '<span class="entry-ms">' + esc(e.ms) + 'ms</span></div>' +
          (e.detail ? '<div class="entry-detail">' + esc(e.detail) + '</div>' : '') +
          (e.output ? '<div class="entry-out">' + esc(String(e.output).slice(0, 600)) + '</div>' : '') +
          '</div>'
      }).join('')
    : '<div class="empty">还没有记录</div>'

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>ADB 管理</title><style>' + PANEL_CSS + '</style>' +
    (opts.auto ? '<meta http-equiv="refresh" content="5">' : '') +
    '</head><body><div class="wrap">' +
    '<div class="head"><h1 class="title">ADB 管理</h1>' + statePill + '</div>' +
    notice +
    '<div class="card">' +
    '<div class="kv"><span class="k">adb 路径</span><span class="v">' + esc(data.adbPath || '未找到') + '</span></div>' +
    '<div class="kv"><span class="k">版本</span><span class="v">' + esc(data.version || '—') + '</span></div>' +
    '<div class="row" style="margin-top:12px">' + toggleForm + restartForm + refreshLink + autoAnchor + '</div>' +
    '</div>' +
    '<div class="card"><div class="card-title">设备</div>' + deviceRows + '</div>' +
    '<div class="card"><div class="card-title">自动配对</div>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack">' +
    '<input type="hidden" name="action" value="auto-pair">' +
    '<input type="text" name="code" placeholder="六位配对码（只填这个就行）" inputmode="numeric" autocomplete="off">' +
    '<input type="text" name="host" placeholder="手机 IP（可选，留空自动用本机地址）" autocomplete="off">' +
    '<button class="btn primary" type="submit">自动查找并配对</button>' +
    '</form>' +
    '<div class="entry-detail" style="margin-top:8px">不填 IP 时直接用本机无线网卡地址（就是这台手机），在它的高位端口里逐个找配对服务，用配对码试通后自动接上调试端口，大约需要十几秒。</div>' +
    '</div>' +
    '<div class="card"><div class="card-title">手动连接</div>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack">' +
    '<input type="text" name="target" placeholder="host:port，例如 192.168.2.168:37257" autocomplete="off">' +
    '<div class="row"><button class="btn outline" name="action" value="connect" type="submit">连接</button>' +
    '<button class="btn outline" name="action" value="disconnect" type="submit">断开</button></div>' +
    '</form>' +
    '<form method="post" action="' + ROUTE_PREFIX + '/do" class="stack" style="margin-top:10px">' +
    '<input type="text" name="target" placeholder="配对端口 host:port（已知端口时用）" autocomplete="off">' +
    '<input type="text" name="code" placeholder="六位配对码" inputmode="numeric" autocomplete="off">' +
    '<button class="btn outline" name="action" value="pair" type="submit">按端口配对</button>' +
    '</form></div>' +
    '<div class="card"><div class="card-title">adb 日志</div><div class="log">' + logRows + '</div></div>' +
    '</div></body></html>'
}

/**
 * 把面板路由挂到宿主 webServer。
 * @param {object} ctx - 已注入 webServer 的上下文。
 */
export function registerAdbPanel(ctx) {
  const routes = [
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/panel',
      handler: async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const data = await snapshot()
        const html = renderPanel(data, readLog(120), {
          message: url.searchParams.get('msg') ?? '',
          ok: url.searchParams.get('ok') === '1',
          auto: url.searchParams.get('auto') === '1',
        })
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(html),
        })
        res.end(html)
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/do',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(302, { location: ROUTE_PREFIX + '/panel' })
          return res.end()
        }
        const body = await readBody(req, 'form')
        let result
        if (body.action === 'toggle') {
          const saved = writeState({ enabled: body.enabled === '1' })
          result = { ok: true, output: saved.enabled ? '已启用 adb 工具' : '已停用 adb 工具' }
        } else {
          try {
            result = await performAction(body)
          } catch (cause) {
            result = { ok: false, output: cause instanceof Error ? cause.message : String(cause) }
          }
        }
        const query = new URLSearchParams({ msg: String(result.output).slice(0, 500), ok: result.ok ? '1' : '0' })
        res.writeHead(302, { location: ROUTE_PREFIX + '/panel?' + query.toString() })
        res.end()
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/status',
      handler: async (_req, res) => {
        try { sendJson(res, 200, await snapshot()) } catch (cause) { sendJson(res, 500, { error: String(cause) }) }
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/log',
      handler: (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const limit = Number(url.searchParams.get('limit') ?? 200)
        sendJson(res, 200, { entries: readLog(Number.isFinite(limit) ? limit : 200), path: LOG_PATH })
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/toggle',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
        const body = await readBody(req, 'json')
        sendJson(res, 200, writeState({ enabled: body.enabled !== false }))
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/action',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
        const body = await readBody(req, 'json')
        try { sendJson(res, 200, await performAction(body)) } catch (cause) {
          sendJson(res, 500, { ok: false, output: cause instanceof Error ? cause.message : String(cause) })
        }
      },
    },
  ]
  for (const route of routes) {
    ctx.effect(() => ctx.webServer.register(route), 'dsh-tool-adb: ' + route.path)
  }
}
