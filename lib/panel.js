/**
 * adb 管理面板：宿主侧 HTTP 路由 + 一份自包含 HTML。
 * 路由挂在 /dsha-adb 下，由宿主 webServer 提供，与 Web GUI 同源，设置页 iframe 可直接嵌。
 *
 *   GET  /dsha-adb/panel        面板页面
 *   GET  /dsha-adb/api/status   设备与版本快照
 *   GET  /dsha-adb/api/log      调用日志
 *   POST /dsha-adb/api/toggle   启停插件工具
 *   POST /dsha-adb/api/action   执行 adb 动作
 */
import { parseDevices, resolveAdb, runAdb } from './adb.js'
import { LOG_PATH, readLog, readState, writeState } from './state.js'

/** 面板路由前缀。 */
export const ROUTE_PREFIX = '/dsha-adb'

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 64 * 1024) req.destroy()
    })
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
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

async function snapshot() {
  const state = readState()
  let adbPath = ''
  let version = ''
  let devices = []
  let error = ''
  try {
    adbPath = resolveAdb()
    const v = await runAdb(['version'], { adbPath, timeoutMs: 10_000 })
    version = (v.stdout || v.stderr).trim().split('\n').slice(0, 2).join(' · ')
    const d = await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })
    devices = parseDevices(d.stdout)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  return { enabled: state.enabled, adbPath, version, devices, error, logPath: LOG_PATH }
}

async function performAction(body) {
  const action = String(body.action ?? '')
  const adbPath = resolveAdb()
  if (action === 'server-restart') {
    await runAdb(['kill-server'], { adbPath, timeoutMs: 15_000 })
    const started = await runAdb(['start-server'], { adbPath, timeoutMs: 30_000 })
    return { ok: started.code === 0, output: (started.stdout + started.stderr).trim() || 'adb server 已重启' }
  }
  if (action === 'devices') {
    const listed = await runAdb(['devices', '-l'], { adbPath, timeoutMs: 15_000 })
    return { ok: listed.code === 0, output: listed.stdout.trim() }
  }
  if (action === 'pair') {
    const target = String(body.target ?? '')
    const code = String(body.code ?? '')
    if (!target || !code) return { ok: false, output: '配对需要 target（host:port）与 code（六位配对码）' }
    const paired = await runAdb(['pair', target, code], { adbPath, timeoutMs: 60_000 })
    return { ok: paired.code === 0, output: (paired.stdout + paired.stderr).trim() }
  }
  if (action === 'connect' || action === 'disconnect') {
    const target = String(body.target ?? '')
    if (!target) return { ok: false, output: '需要 target（host:port）' }
    const done = await runAdb([action, target], { adbPath, timeoutMs: 60_000 })
    return { ok: done.code === 0, output: (done.stdout + done.stderr).trim() }
  }
  return { ok: false, output: '未知动作：' + action }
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
      handler: (_req, res) => {
        const html = PANEL_HTML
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
        const body = await readJsonBody(req)
        sendJson(res, 200, writeState({ enabled: body.enabled !== false }))
      },
    },
    {
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/action',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' })
        const body = await readJsonBody(req)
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

/** 自包含的管理面板页面（无外部资源、无构建）。 */
export const PANEL_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ADB 管理</title>
<style>
  :root { color-scheme: dark light; --bg:#0f1115; --card:#171a21; --line:#262b36; --fg:#e6e8ee; --dim:#8b93a5; --accent:#4f8cff; --ok:#38b26a; --bad:#e0555f; }
  @media (prefers-color-scheme: light) { :root { --bg:#f6f7fa; --card:#fff; --line:#e3e6ee; --fg:#1a1e28; --dim:#65708a; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:14px; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  h2 { font-size:15px; margin:0 0 10px; font-weight:600; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; margin-bottom:12px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:6px 0; }
  .row + .row { border-top:1px solid var(--line); }
  .k { color:var(--dim); font-size:12px; }
  .v { font-family:ui-monospace,Menlo,monospace; font-size:12px; word-break:break-all; text-align:right; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; font-size:11px; border:1px solid var(--line); }
  .pill.on { color:var(--ok); border-color:var(--ok); }
  .pill.off { color:var(--bad); border-color:var(--bad); }
  button { background:var(--accent); color:#fff; border:0; border-radius:9px; padding:9px 14px; font-size:13px; font-weight:600; }
  button.ghost { background:transparent; color:var(--fg); border:1px solid var(--line); }
  button:disabled { opacity:.5; }
  input { background:var(--bg); color:var(--fg); border:1px solid var(--line); border-radius:9px; padding:9px 10px; font-size:13px; width:100%; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .dev { display:flex; justify-content:space-between; gap:8px; padding:7px 0; border-top:1px solid var(--line); font-size:13px; }
  .dev:first-child { border-top:0; }
  .log { max-height:340px; overflow:auto; font-family:ui-monospace,Menlo,monospace; font-size:11px; line-height:1.45; }
  .log .e { padding:6px 0; border-top:1px solid var(--line); }
  .log .e:first-child { border-top:0; }
  .log .t { color:var(--dim); }
  .log .a { color:var(--accent); }
  .log .c0 { color:var(--ok); } .log .cx { color:var(--bad); }
  .log .o { color:var(--dim); white-space:pre-wrap; word-break:break-all; max-height:66px; overflow:hidden; margin-top:3px; }
  .empty { color:var(--dim); font-size:12px; padding:8px 0; }
  .bar { display:flex; gap:8px; align-items:center; margin-bottom:10px; }
</style>
</head>
<body>
<div class="card">
  <div class="row"><span class="k">插件状态</span><span id="statePill" class="pill">…</span></div>
  <div class="row"><span class="k">adb 路径</span><span id="adbPath" class="v">…</span></div>
  <div class="row"><span class="k">版本</span><span id="adbVer" class="v">…</span></div>
  <div class="row" style="padding-top:10px">
    <button id="toggleBtn" class="ghost">…</button>
    <button id="restartBtn" class="ghost">重启 adb server</button>
  </div>
</div>
<div class="card">
  <h2>设备</h2>
  <div id="devices"><div class="empty">读取中…</div></div>
</div>
<div class="card">
  <h2>无线连接</h2>
  <div style="display:grid;gap:8px">
    <input id="target" placeholder="host:port，例如 192.168.2.168:37257">
    <div class="grid">
      <button id="connectBtn" class="ghost">连接</button>
      <button id="disconnectBtn" class="ghost">断开</button>
    </div>
    <input id="pairTarget" placeholder="配对端口 host:port（与调试端口不同）">
    <input id="pairCode" placeholder="六位配对码" inputmode="numeric">
    <button id="pairBtn">配对</button>
  </div>
</div>
<div class="card">
  <h2>adb 日志</h2>
  <div class="bar"><button id="logRefresh" class="ghost">刷新</button><span class="k" id="logPath"></span></div>
  <div id="log" class="log"><div class="empty">暂无记录</div></div>
</div>
<script>
(function () {
  var API = '/dsha-adb';
  function el(id) { return document.getElementById(id); }
  function post(path, body) {
    return fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(function (r) { return r.json(); });
  }
  function getJson(path) { return fetch(API + path).then(function (r) { return r.json(); }); }
  function esc(s) { return String(s).replace(/[<>&]/g, function (c) { return c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;'; }); }

  function renderState(s) {
    var pill = el('statePill');
    pill.textContent = s.enabled ? '已启用' : '已停用';
    pill.className = 'pill ' + (s.enabled ? 'on' : 'off');
    el('toggleBtn').textContent = s.enabled ? '停用 adb 工具' : '启用 adb 工具';
    el('adbPath').textContent = s.adbPath || (s.error || '未找到');
    el('adbVer').textContent = s.version || '—';
    var box = el('devices');
    if (!s.devices || s.devices.length === 0) {
      box.innerHTML = '<div class="empty">' + esc(s.error ? '错误：' + s.error : '没有已连接的设备') + '</div>';
      return;
    }
    box.innerHTML = s.devices.map(function (d) {
      var ok = d.state === 'device';
      return '<div class="dev"><span>' + esc(d.model || d.device || '未知机型') + ' · ' + esc(d.serial) + '</span>' +
        '<span class="pill ' + (ok ? 'on' : 'off') + '">' + esc(d.state) + '</span></div>';
    }).join('');
  }

  function renderLog(data) {
    el('logPath').textContent = data.path || '';
    var box = el('log');
    if (!data.entries || data.entries.length === 0) { box.innerHTML = '<div class="empty">暂无记录</div>'; return; }
    box.innerHTML = data.entries.map(function (e) {
      var clock = e.ts ? new Date(e.ts).toLocaleTimeString() : '—';
      var cls = e.code === 0 ? 'c0' : 'cx';
      return '<div class="e"><span class="t">' + clock + '</span> <span class="a">' + esc(e.action) + '</span> ' +
        '<span class="' + cls + '">exit=' + e.code + '</span> <span class="t">' + e.ms + 'ms</span>' +
        (e.detail ? '<br><span class="t">' + esc(e.detail) + '</span>' : '') +
        (e.output ? '<div class="o">' + esc(e.output) + '</div>' : '') +
        '</div>';
    }).join('');
  }

  function refresh() {
    getJson('/api/status').then(renderState).catch(function (e) { el('adbPath').textContent = '读取失败：' + e; });
    getJson('/api/log?limit=200').then(renderLog).catch(function () {});
  }

  el('toggleBtn').onclick = function () {
    var willDisable = el('toggleBtn').textContent.indexOf('停用') === 0;
    post('/api/toggle', { enabled: !willDisable }).then(refresh);
  };
  el('restartBtn').onclick = function () {
    el('restartBtn').disabled = true;
    post('/api/action', { action: 'server-restart' }).then(function () { el('restartBtn').disabled = false; refresh(); });
  };
  el('connectBtn').onclick = function () { post('/api/action', { action: 'connect', target: el('target').value.trim() }).then(refresh); };
  el('disconnectBtn').onclick = function () { post('/api/action', { action: 'disconnect', target: el('target').value.trim() }).then(refresh); };
  el('pairBtn').onclick = function () { post('/api/action', { action: 'pair', target: el('pairTarget').value.trim(), code: el('pairCode').value.trim() }).then(refresh); };
  el('logRefresh').onclick = function () { getJson('/api/log?limit=200').then(renderLog); };

  refresh();
  setInterval(function () { getJson('/api/log?limit=200').then(renderLog).catch(function () {}); }, 5000);
})();
</script>
</body>
</html>`
