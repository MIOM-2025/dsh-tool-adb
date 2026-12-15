# dsh-tool-adb

把 **adb（Android Debug Bridge）** 集成进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：
装一个插件，就同时得到一份**自带的 adb 可执行文件**和一组**原生的 adb 工具**。
不用再单独装 platform-tools，不用在命令行里倒腾设备序列号。

> 插件自带 `bin/adb`（arm64 Linux）以及它依赖的共享库和 Python 包，
> 都躺在 `vendor/` 里。调用时优先用自带的这份，没有才回落到 PATH 里的 adb，
> 所以"带着插件走，adb 就跟着走"—— 换到没装 android 相关包的机器上也能用。

### 自带依赖（vendor/）

| 目录 | 内容 | 解决什么 |
| --- | --- | --- |
| `vendor/lib/` | `libbase.so.0`、`libcutils.so.0`、`liblog.so.0`、`libziparchive.so.0`、`libcrypto.so.0`、`libssl.so.0`、`libprotobuf.so.32`、`libusb-1.0.so.0` | 自带的 adb 是动态链接的，缺这些库会直接起不来（`error while loading shared libraries`） |
| `vendor/python/` | `zeroconf`、`ifaddr` | mDNS 发现配对端口用；没有它就只能退回端口探测 |

调用 adb 时把 `vendor/lib` 前置进 `LD_LIBRARY_PATH`，跑发现脚本时把 `vendor/python`
前置进 `PYTHONPATH` —— 都不改系统目录，也不要求环境里预先装好。

## 工具一览

| 工具 | 作用 |
| --- | --- |
| `adb_devices` | 列出设备与连接状态，同时报告用的是哪份 adb、什么版本 |
| `adb_connect` | 无线调试：`pair` 配对 / `connect` 连接 / `disconnect` 断开 |
| `adb_pair_auto` | **只给配对码**：自动找出配对端口、完成配对，并接上调试端口；不填 IP 时默认用本机地址 |
| `adb_install` | 安装单个 APK 或整个目录的 APK，支持覆盖、降级、装时授权 |
| `adb_uninstall` | 批量卸载应用包，可选择保留数据 |
| `adb_shell` | 在手机上执行 shell 命令，返回 stdout/stderr/退出码 |
| `adb_transfer` | 双向传文件：`push` 上传、`pull` 下载 |
| `adb_find_apks` | 扫描目录找 APK，列出大小与修改时间（只读，不安装） |

## 安装

### 1. 作为 DSHA 插件加载

把仓库放到插件目录（例如 `/root/dsha-tool-adb`），装好依赖解析，然后在
`~/.dsh/builtin-plugins.json` 的 `plugins` 数组里加一条：

```json
{
  "name": "dsh-tool-adb",
  "guestDirectory": "/root/dsha-tool-adb",
  "entrypoint": "lib/index.js",
  "internal": false
}
```

重启 Harness 后，会话里就能看到 `adb_*` 系列工具。

插件的 `node_modules` 需要能解析到 `@deepseek-ai/dsh-tools`：
本机做法是软链到 Harness 自身的依赖树，换环境时按 Harness 的安装位置调整：

```bash
ln -sfn /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules ./node_modules
```

### 2. 补齐 / 更换自带的 adb

仓库里带的是 **Linux arm64** 的 adb（Android 手机上的 Ubuntu 容器、以及 arm64 服务器都是这个）。
换到别的平台，跑一次脚本按当前平台重新取：

```bash
./scripts/install-adb.sh          # 缺失时才装
./scripts/install-adb.sh --force  # 强制刷新
```

也可以完全不依赖自带二进制，用环境变量指定：

```bash
export DSH_ADB_PATH=/usr/bin/adb
```

## 用法

### 只给配对码就能连

插件跑在手机自己的容器里、和手机共享网络命名空间，所以**本机无线网卡的地址就是这台手机的地址**。
不填 IP 时会自动识别它（优先已连接的设备，其次本机网卡），然后在这台手机的高位端口里逐个找配对服务：

```
adb_pair_auto(code="212806")                          # 不填 IP，默认就是本机
adb_pair_auto(code="212806", host="192.168.2.168")    # 也可以显式指定
```

识别顺序：显式 `host` → 已连接设备的地址 → 本机网卡 IPv4（`wlan0` 优先）。
返回值里的 `hostSource` 会告诉你这次用的是哪一个（参数指定 / 已连接设备 / 本机网卡）。

**端口怎么找**（两级）：

1. **mDNS（首选，约 5 秒）**：手机打开配对弹窗时会广播 `_adb-tls-pairing._tcp.local.`，
   广播里直接带着这次的配对端口；配对成功后再读 `_adb-tls-connect._tcp.local.` 拿调试端口。
   发现用的是自带的 `scripts/discover.py`，只依赖 Python 的 `zeroconf`，
   **不引用 DSHA 的任何脚本**，所以换个 DSH 环境照样能跑。
2. **端口探测（兜底）**：收不到广播时，对高位端口做并发 TCP 探测，用配对码逐个试。
   先扫 `32768-60999`（Android 默认临时端口段），没命中才补扫两侧。

> 注：`adb mdns services` 在这类环境里经常是空的，那是 adb 自带 mDNS 实现的问题；
> `zeroconf` 能正常收到广播，实测直接拿到了 `37257` 与 `35427`。

装上可选依赖即可启用 mDNS：

```bash
./scripts/install-deps.sh     # 只装 zeroconf，装不上也不影响兜底路径
```

### 连手机（无线调试）

1. 手机上打开 设置 → 开发者选项 → 无线调试；
2. 点「使用配对码配对设备」，拿到**配对码**和**配对端口**（与调试端口不是同一个）；
3. 先配对，再连接：

```
adb_connect(action="pair",     target="192.168.2.168:39485", code="212806")
adb_connect(action="connect",  target="192.168.2.168:37257")
adb_devices()
```

配对信息由 adb 记住，之后只需 `connect`。手机重启或关过无线调试后端口会变，重连一次即可。

### 装应用

```
adb_find_apks(directory="/sdcard/Download")        # 先看看有什么
adb_install(path="/sdcard/Download/foo.apk")       # 装单个
adb_install(path="/sdcard/APKs", recursive=true)   # 装一整个目录
adb_install(path="app.apk", downgrade=true, grantPermissions=true)
```

### 查东西 / 改东西

```
adb_shell(command="pm list packages -3")
adb_shell(command="dumpsys battery | head -5")
adb_shell(command="am force-stop com.example.app")
```

### 传文件

```
adb_transfer(direction="push", local="./app.apk", remote="/sdcard/Download/app.apk")
adb_transfer(direction="pull", local="./shot.png", remote="/sdcard/Pictures/shot.png")
```

## 设置界面里的 ADB 管理面板

插件在 **设置 → ADB 管理** 里加一个分区，页面由宿主直接提供，不用前端构建：

| 区域 | 内容 |
| --- | --- |
| 状态 | 插件启用/停用、当前 adb 路径、版本 |
| 设备 | 在线设备列表与连接状态 |
| 自动配对 | 只填六位配对码，自动查找配对端口并接上调试端口 |
| 手动连接 | 已知 host:port 时直接连接 / 断开 / 按端口配对 |
| adb 日志 | 每次 adb 调用的时间、动作、退出码、耗时与输出尾部，5 秒自动刷新 |

对应宿主路由（与 Web GUI 同源）：

```
GET  /dsha-adb/panel         管理面板
GET  /dsha-adb/api/status    设备与版本快照
GET  /dsha-adb/api/log       调用日志
POST /dsha-adb/api/toggle    启停插件工具
POST /dsha-adb/api/action    执行动作（server-restart / connect / disconnect / pair）
```

面板也可以脱离设置页直接访问：<http://127.0.0.1:3080/dsha-adb/panel>。

开关语义：在面板里停用后，7 个 `adb_*` 工具会直接拒绝执行并指回面板，而不是静默失败。
状态与日志落在 `~/.dsh/dsh-tool-adb/`（`state.json` 与 `adb.log`，日志超过 256 KB 自动截半）。

设置分区本身只渲染一个 iframe，全部逻辑在宿主侧 —— 一段浏览器里的 UI 不应该有能力把工具搞挂。

### 为什么面板请求从不等待 adb

浏览器对同一个域名能同时发起的连接数是有限的。只要有一个请求挂着不返回，
名额就少一个；挂满之后，**整个 DSH 网页仍然能滚动、能点，但所有联网操作都在排队**，
要等那个慢请求结束才继续 —— 表现就是「网页能动，但发消息、写数据都卡住」。

所以面板的取数路径**永不等待 adb**：

- 有缓存直接用；没有缓存就触发一次后台采集，并立即返回一个「正在读取」的页面；
- 采集是单飞的，同一时刻只有一次 adb 调用，不会并发 fork 出一堆进程；
- 真正的同步等待只发生在显式的 JSON 接口上，那不是页面走的路。

实测把 adb 换成一个每条命令睡 3 秒的假程序：首次请求 0.19 秒、连打四次 0.02–0.06 秒，
后台采集完成后页面再自刷一次就显示真实数据。

### 为什么操作是异步的

自动配对要走 mDNS、扫端口、多次配对尝试，几十秒都可能。如果让表单 POST 一直等结果，
浏览器会把同一域名的连接占住 —— 表现就是**界面还在，但点什么都没反应，一刷新就卡死**。

所以：提交动作后服务端**立刻 302 返回**，真正的执行丢进后台任务，页面每 3 秒自刷一次看进展。
另外任务执行期间，面板不再去查 adb（那时的 adb server 正忙），直接复用上次快照，
保证页面始终秒开。实测任务运行中连续请求均为 0.01–0.07 秒。

## 设计说明

- **自带优先**：`bin/adb` → `PATH` 的顺序解析，插件在哪儿 adb 就在哪儿；
- **多设备保护**：只有一台在线设备时自动选中，多台时必须显式给 `serial`，不猜；
- **无隐式副作用**：`adb_find_apks` 只读；安装/卸载/传输是明确动作，失败逐条回报而不中断批次；
- **零运行时依赖**：只用 Node 内置模块，唯一的外部依赖是 Harness 自己的 `@deepseek-ai/dsh-tools`。

## 许可

MIT
