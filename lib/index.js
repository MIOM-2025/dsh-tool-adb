/**
 * dsh-tool-adb：把 adb（Android Debug Bridge）封装成 DSHA 原生工具。
 *
 * 插件自带一份 arm64 Linux 的 adb 二进制（bin/adb），所以插件本身就能"带着 adb 走"，
 * 目标机器没装 platform-tools 也能用；其他架构用 scripts/install-adb.sh 补齐。
 *
 * @module dsh-tool-adb
 */
import { readdirSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parseDevices, resolveAdb, resolveSerial, runAdb } from './adb.js'
import { autoPair } from './pair.js'
import { registerAdbPanel } from './panel.js'
import { logAdb, readState } from './state.js'

/** 插件名，同时作为 cordis 插件标识。 */
export const name = 'dsh-tool-adb'

/** 需要注入了工具注册表的上下文能力。 */
export const inject = ['tools']

/** 单条命令默认超时（毫秒）。 */
const DEFAULT_TIMEOUT = 60_000

/**
 * 把文本包成工具输出的内容块。
 * @param {string} text - 统一渲染结果。
 * @returns {Array<{type: string, text: string}>} 内容块数组。
 */
const textBlock = (text) => [{ type: 'text', text }]

/**
 * 开关检查：设置面板里停用后，工具一律拒绝执行，并指回面板。
 * @throws 停用时抛出可读错误。
 */
function ensureEnabled() {
  if (!readState().enabled) {
    throw new Error('adb 工具已在「设置 → ADB 管理」中停用，请先在那里重新启用。')
  }
}

/**
 * 执行一次带日志记录的动作：无论成败都写一条 adb.log，供设置面板展示。
 * @param {string} action - 动作名。
 * @param {string} detail - 简短说明（命令摘要）。
 * @param {() => Promise<any>} run - 真正的执行体。
 * @returns {Promise<any>} 执行体返回值。
 */
async function track(action, detail, run) {
  const started = Date.now()
  try {
    const value = await run()
    logAdb({ action, code: 0, ms: Date.now() - started, detail, output: summarize(value) })
    return value
  } catch (cause) {
    logAdb({
      action,
      code: 1,
      ms: Date.now() - started,
      detail,
      output: cause instanceof Error ? cause.message : String(cause),
    })
    throw cause
  }
}

/**
 * 从工具返回值里摘一段可读摘要写进日志。
 * @param {any} value - 工具返回值。
 * @returns {string} 摘要文本。
 */
function summarize(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.slice(0, 400)
  try {
    return JSON.stringify(value).slice(0, 400)
  } catch {
    return ''
  }
}

/**
 * 收集目录下的 APK 文件。
 * @param {string} target - APK 文件或目录路径。
 * @param {boolean} recursive - 目录是否递归查找。
 * @returns {string[]} APK 绝对路径列表。
 */
function collectApks(target, recursive) {
  const absolute = isAbsolute(target) ? target : resolvePath(target)
  const stats = statSync(absolute, { throwIfNoEntry: false })
  if (!stats) throw new Error('路径不存在：' + absolute)
  if (stats.isFile()) {
    if (!absolute.toLowerCase().endsWith('.apk')) throw new Error('不是 APK 文件：' + absolute)
    return [absolute]
  }
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (recursive) walk(full)
        continue
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.apk')) found.push(full)
    }
  }
  walk(absolute)
  found.sort()
  return found
}

/**
 * 给 adb 调用补上 -s 设备选择。
 * @param {string} serial - 设备序列号，空串表示交给 adb 自己决定。
 * @param {string[]} args - 其余参数。
 * @returns {string[]} 完整参数数组。
 */
const withSerial = (serial, args) => (serial ? ['-s', serial, ...args] : args)

/**
 * 注册全部 adb 工具。
 * @param {object} ctx - cordis 上下文，需已注入 tools。
 */
export function apply(ctx) {
  // 面板走软注入：极简配置里 webServer 可能缺席，缺了也不该拖垮工具本身。
  ctx.inject(['webServer'], (webCtx) => {
    registerAdbPanel(webCtx)
  })

  ctx.tools.register(
    defineTool({
      name: 'adb_devices',
      description:
        '列出 adb 当前可见的 Android 设备及其连接状态（离线/未授权/已就绪）。同时报告本次使用的 adb 可执行文件与版本，' +
        '便于确认用的是插件自带的那份还是系统 PATH 里的那份。',
      parameters: {
        adbPath: {
          type: 'string',
          description: '可选：显式指定 adb 可执行文件路径，缺省按 插件 bin/adb → PATH 的顺序解析。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            adbPath: { type: 'string', required: true },
            version: { type: 'string', required: true },
            devices: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  serial: { type: 'string', required: true },
                  state: { type: 'string', required: true },
                  model: { type: 'string', required: true },
                  product: { type: 'string', required: true },
                  device: { type: 'string', required: true },
                  transportId: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const header = 'adb: ' + value.adbPath + '\n' + value.version
          if (value.devices.length === 0) {
            return textBlock(header + '\n\n没有已连接的设备。无线调试需先 adb_connect(action="pair") 配对，再 action="connect"。')
          }
          const lines = value.devices.map(
            (device) => '- ' + device.serial + '  [' + device.state + ']  ' + (device.model || device.device || '未知机型'),
          )
          return textBlock(header + '\n\n已发现 ' + value.devices.length + ' 台设备：\n' + lines.join('\n'))
        },
      },
      async execute(args) {
        ensureEnabled()
        return track('devices', 'adb devices -l', async () => {
          const adbPath = resolveAdb(args.adbPath)
          const versionResult = await runAdb(['version'], { adbPath, timeoutMs: 15_000 })
          const devicesResult = await runAdb(['devices', '-l'], { adbPath, timeoutMs: 20_000 })
          return {
            adbPath,
            version: versionResult.stdout.trim() || versionResult.stderr.trim() || 'unknown',
            devices: parseDevices(devicesResult.stdout),
          }
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'List adb devices', kind: 'read', rawInput: args }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_connect',
      description:
        '建立或解除 adb 连接。action="pair" 用配对码完成无线调试配对（Android 11+ 需在手机上打开「无线调试」，' +
        '拿到显示的配对码与配对端口）；action="connect" 连接调试主端口；action="disconnect" 断开。配对信息会被 adb 记住，' +
        '后续只需 connect。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['pair', 'connect', 'disconnect'],
          description: 'pair 用配对码配对；connect 建立连接；disconnect 断开。',
        },
        target: {
          type: 'string',
          required: true,
          description: 'host:port。配对用「IP 地址和端口」里的配对端口，连接用调试端口（两者端口不同）。',
        },
        code: {
          type: 'string',
          description: '六位配对码，仅 action="pair" 时必填。',
        },
        adbPath: {
          type: 'string',
          description: '可选：显式指定 adb 可执行文件路径。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            target: { type: 'string', required: true },
            output: { type: 'string', required: true },
          },
        },
        render: (_args, value) =>
          textBlock((value.ok ? '✓ ' : '✗ ') + value.action + ' ' + value.target + '\n' + value.output),
      },
      async execute(args) {
        ensureEnabled()
        return track(args.action, args.action + ' ' + args.target, async () => {
          const adbPath = resolveAdb(args.adbPath)
          if (args.action === 'pair' && !args.code) throw new Error('action="pair" 需要 code（手机上显示的六位配对码）')
          const argv = args.action === 'pair' ? ['pair', args.target, String(args.code)] : [args.action, args.target]
          const result = await runAdb(argv, { adbPath, timeoutMs: 60_000 })
          const combined = (result.stdout + result.stderr).trim()
          const ok = result.code === 0 && !/failed|cannot|error/i.test(combined)
          return { ok, action: args.action, target: args.target, output: combined || ('exit=' + result.code) }
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'adb ' + args.action, kind: 'other', rawInput: args.target }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_pair_auto',
      description:
        '只给六位配对码就能完成无线调试配对。手机会为配对临时开一个随机高位端口，配对码只认那个端口；' +
        '这个工具先问 mDNS，收不到就并发探测该手机的高位端口，用配对码逐个试，找到后完成配对，' +
        '并顺手把调试端口连上。不填 IP 时默认用本机无线网卡地址（就是这台手机），' +
        '所以通常只要给配对码就够了。',
      parameters: {
        code: {
          type: 'string',
          required: true,
          description: '手机上「使用配对码配对设备」显示的六位配对码。',
        },
        host: {
          type: 'string',
          description:
            '手机 IP，例如 192.168.2.168。省略时自动推断：优先用当前已连接的设备，取不到就用本机无线网卡的地址' +
            '（插件跑在手机自己的容器里，本机地址就是这台手机）。',
        },
        portFrom: {
          type: 'integer',
          description: '端口扫描起始值，默认 32768。',
        },
        portTo: {
          type: 'integer',
          description: '端口扫描结束值，默认 61000。',
        },
        concurrency: {
          type: 'integer',
          description: '扫描并发数，默认 600。网络差时可调低。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            paired: { type: 'boolean', required: true },
            connected: { type: 'boolean', required: true },
            serial: { type: 'string', required: true },
            target: { type: 'string', required: true },
            host: { type: 'string', required: true },
            hostSource: { type: 'string', required: true },
            discovery: { type: 'string', required: true },
            output: { type: 'string', required: true },
            openPorts: { type: 'array', required: true, items: { type: 'integer' } },
          },
        },
        render: (_args, value) =>
          textBlock(
            (value.ok ? '✓ ' : '✗ ') + value.output +
              (value.openPorts.length ? ' 发现的开放端口：' + value.openPorts.join(', ') : ''),
          ),
      },
      async execute(args) {
        ensureEnabled()
        return track('pair-auto', 'code=******', () => autoPair(args))
      },
      timeoutMs: 5 * 60_000,
      presentCall: (args) => ({ card: 'generic', title: 'ADB 自动配对', kind: 'other', rawInput: args.host ?? '' }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_install',
      description:
        '在手机上安装一个或多个 APK。path 既可以是单个 .apk 文件，也可以是目录（安装该目录下全部 APK，可选递归）。' +
        '默认覆盖安装（-r）；downgrade 允许版本降级；grantPermissions 安装时直接授予运行时权限。',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'APK 文件或存放 APK 的目录路径。',
        },
        serial: {
          type: 'string',
          description: '目标设备序列号；只有一台在线设备时可省略。',
        },
        replace: {
          type: 'boolean',
          description: '已存在同包名时覆盖安装（-r），默认 true。',
        },
        downgrade: {
          type: 'boolean',
          description: '允许降级安装（-d），默认 false。',
        },
        grantPermissions: {
          type: 'boolean',
          description: '安装时授予全部运行时权限（-g），默认 false。',
        },
        recursive: {
          type: 'boolean',
          description: 'path 是目录时是否递归子目录，默认 false。',
        },
        timeoutMs: {
          type: 'integer',
          description: '每个 APK 的安装超时毫秒数，默认 180000。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'integer', required: true },
            succeeded: { type: 'integer', required: true },
            failed: { type: 'integer', required: true },
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  apk: { type: 'string', required: true },
                  ok: { type: 'boolean', required: true },
                  message: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const lines = value.results.map(
            (item) => (item.ok ? '✓ ' : '✗ ') + basename(item.apk) + '  ' + item.message,
          )
          return textBlock('安装结果：成功 ' + value.succeeded + ' / 共 ' + value.total + '\n' + lines.join('\n'))
        },
      },
      async execute(args) {
        ensureEnabled()
        return track('install', args.path, async () => {
          const apks = collectApks(args.path, args.recursive === true)
          if (apks.length === 0) throw new Error('目录里没有找到任何 .apk 文件：' + args.path)
          const adbPath = resolveAdb()
          const serial = await resolveSerial(args.serial, { adbPath })
          const flags = []
          if (args.replace !== false) flags.push('-r')
          if (args.downgrade === true) flags.push('-d')
          if (args.grantPermissions === true) flags.push('-g')
          const timeoutMs = args.timeoutMs ?? 180_000
          const results = []
          for (const apk of apks) {
            const result = await runAdb(withSerial(serial, ['install', ...flags, apk]), { adbPath, timeoutMs })
            const combined = (result.stdout + result.stderr).trim()
            results.push({ apk, ok: result.code === 0 && /Success/i.test(combined), message: combined || ('exit=' + result.code) })
          }
          const succeeded = results.filter((item) => item.ok).length
          return { total: results.length, succeeded, failed: results.length - succeeded, results }
        })
      },
      timeoutMs: 30 * 60_000,
      presentCall: (args) => ({ card: 'generic', title: 'Install APK', kind: 'write', rawInput: args.path }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_uninstall',
      description: '卸载一个或多个应用包。keepData=true 时保留应用数据（adb uninstall -k）。',
      parameters: {
        packages: {
          type: 'array',
          required: true,
          description: '要卸载的包名列表，例如 ["com.example.app"]。',
          items: { type: 'string' },
        },
        serial: {
          type: 'string',
          description: '目标设备序列号；只有一台在线设备时可省略。',
        },
        keepData: {
          type: 'boolean',
          description: '保留应用数据与缓存（-k），默认 false。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  packageName: { type: 'string', required: true },
                  ok: { type: 'boolean', required: true },
                  message: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) =>
          textBlock(value.results.map((item) => (item.ok ? '✓ ' : '✗ ') + item.packageName + '  ' + item.message).join('\n')),
      },
      async execute(args) {
        ensureEnabled()
        return track('uninstall', args.packages.join(', '), async () => {
          const adbPath = resolveAdb()
          const serial = await resolveSerial(args.serial, { adbPath })
          const results = []
          for (const packageName of args.packages) {
            const flags = args.keepData === true ? ['-k'] : []
            const result = await runAdb(withSerial(serial, ['uninstall', ...flags, packageName]), { adbPath, timeoutMs: 120_000 })
            const combined = (result.stdout + result.stderr).trim()
            results.push({ packageName, ok: /Success/i.test(combined), message: combined || ('exit=' + result.code) })
          }
          return { results }
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'Uninstall apps', kind: 'write', rawInput: args.packages }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_shell',
      description:
        '在手机端执行一条 shell 命令并返回输出。权限身份取决于 adb 守护进程（通常是 uid=2000 shell，未 root 时）。' +
        '适合查包名、看日志、改设置、启停应用等；命令以字符串形式传入，例如 "pm list packages -3"。',
      parameters: {
        command: {
          type: 'string',
          required: true,
          description: '要在设备上执行的 shell 命令。',
        },
        serial: {
          type: 'string',
          description: '目标设备序列号；只有一台在线设备时可省略。',
        },
        timeoutMs: {
          type: 'integer',
          description: '超时毫秒数，默认 60000。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            command: { type: 'string', required: true },
            code: { type: 'integer', required: true },
            stdout: { type: 'string', required: true },
            stderr: { type: 'string', required: true },
          },
        },
        render: (_args, value) => {
          const body = [value.stdout.trim(), value.stderr.trim()].filter(Boolean).join('\n')
          return textBlock('$ adb shell ' + value.command + '\nexit=' + value.code + (body ? '\n' + body : '（无输出）'))
        },
      },
      async execute(args) {
        ensureEnabled()
        return track('shell', args.command, async () => {
          const adbPath = resolveAdb()
          const serial = await resolveSerial(args.serial, { adbPath })
          const result = await runAdb(withSerial(serial, ['shell', args.command]), {
            adbPath,
            timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT,
          })
          return {
            command: args.command,
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
          }
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'adb shell', kind: 'other', rawInput: args.command }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_transfer',
      description: '在电脑与手机之间搬运文件：direction="push" 上传（本地 → 手机），"pull" 下载（手机 → 本地）。',
      parameters: {
        direction: {
          type: 'string',
          required: true,
          enum: ['push', 'pull'],
          description: 'push 上传，pull 下载。',
        },
        local: {
          type: 'string',
          required: true,
          description: '本地侧的路径（工作区或手机共享存储挂载点）。',
        },
        remote: {
          type: 'string',
          required: true,
          description: '手机侧路径，例如 /sdcard/Download/app.apk。',
        },
        serial: {
          type: 'string',
          description: '目标设备序列号；只有一台在线设备时可省略。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            output: { type: 'string', required: true },
          },
        },
        render: (args, value) =>
          textBlock((value.ok ? '✓ ' : '✗ ') + args.direction + ' ' + args.local + ' ⇄ ' + args.remote + '\n' + value.output),
      },
      async execute(args) {
        ensureEnabled()
        return track(args.direction, args.local + ' ⇄ ' + args.remote, async () => {
          const adbPath = resolveAdb()
          const serial = await resolveSerial(args.serial, { adbPath })
          const argv =
            args.direction === 'push'
              ? withSerial(serial, ['push', args.local, args.remote])
              : withSerial(serial, ['pull', args.remote, args.local])
          const result = await runAdb(argv, { adbPath, timeoutMs: 10 * 60_000 })
          return { ok: result.code === 0, output: (result.stdout + result.stderr).trim() || ('exit=' + result.code) }
        })
      },
      timeoutMs: 12 * 60_000,
      presentCall: (args) => ({ card: 'generic', title: 'adb ' + args.direction, kind: 'other', rawInput: args.remote }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'adb_find_apks',
      description: '在指定目录里找出所有 APK 安装包，列出路径、大小和修改时间，方便决定接下来装哪个。不会做任何安装动作。',
      parameters: {
        directory: {
          type: 'string',
          required: true,
          description: '要扫描的目录，例如 /sdcard/Download。',
        },
        recursive: {
          type: 'boolean',
          description: '是否递归子目录，默认 false。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            directory: { type: 'string', required: true },
            apks: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  sizeBytes: { type: 'integer', required: true },
                  modifiedAt: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          if (value.apks.length === 0) return textBlock(value.directory + ' 下没有 APK 文件。')
          const lines = value.apks.map(
            (apk) => '- ' + apk.path + '  ' + (apk.sizeBytes / 1024 / 1024).toFixed(1) + ' MB  ' + apk.modifiedAt,
          )
          return textBlock('在 ' + value.directory + ' 找到 ' + value.apks.length + ' 个 APK：\n' + lines.join('\n'))
        },
      },
      async execute(args) {
        ensureEnabled()
        return track('find-apks', args.directory, async () => {
          const apks = collectApks(args.directory, args.recursive === true).map((path) => {
            const stats = statSync(path)
            return { path, sizeBytes: stats.size, modifiedAt: stats.mtime.toISOString() }
          })
          return { directory: args.directory, apks }
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'Find APKs', kind: 'read', rawInput: args.directory }),
    }),
  )
}
