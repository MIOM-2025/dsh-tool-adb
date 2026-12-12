#!/usr/bin/env bash
# 准备「只给配对码自动配对」所需的第三方库。
#
# 插件本身只依赖 Node 内置模块；这一项是可选的加分能力：
# 有了 Python 的 zeroconf，配对端口靠 mDNS 广播直接拿到（约 5 秒）；
# 没有它也能用，只是要退回到端口探测（十几秒）。
set -euo pipefail

PYTHON=python3
if [ -n "${DSH_PYTHON:-}" ]; then PYTHON="$DSH_PYTHON"; fi

if ! command -v "$PYTHON" >/dev/null 2>&1; then
  echo "找不到 $PYTHON，请先安装 Python 3" >&2
  exit 1
fi

if "$PYTHON" -c 'import zeroconf' >/dev/null 2>&1; then
  echo "zeroconf 已就绪：$("$PYTHON" -c 'import zeroconf; print(getattr(zeroconf, "__version__", "unknown"))')"
  exit 0
fi

echo "正在安装 zeroconf…"
if "$PYTHON" -m pip install --quiet zeroconf 2>/dev/null \
  || "$PYTHON" -m pip install --quiet --break-system-packages zeroconf 2>/dev/null \
  || "$PYTHON" -m pip install --quiet --user zeroconf 2>/dev/null; then
  echo "安装完成"
  exit 0
fi

echo "自动安装失败。可以手动执行其一：" >&2
echo "  $PYTHON -m pip install zeroconf" >&2
echo "  apt-get install -y python3-zeroconf" >&2
exit 1
