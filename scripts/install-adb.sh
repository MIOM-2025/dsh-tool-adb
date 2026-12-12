#!/usr/bin/env bash
# 补齐或更新插件自带的 adb 可执行文件。
#
# 仓库里已经带了一份 arm64 Linux（Android 手机上的 Ubuntu 容器）用的 adb。
# 换到别的架构/系统时跑这个脚本，它会按当前平台重新取一份放进 bin/。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="$ROOT/bin"
mkdir -p "$BIN_DIR"

arch="$(uname -m)"
os="$(uname -s)"

echo "平台: $os / $arch"

if [ -x "$BIN_DIR/adb" ] && [ "${1:-}" != "--force" ]; then
  echo "bin/adb 已存在，跳过。要强制刷新请加 --force"
  "$BIN_DIR/adb" version | head -2
  exit 0
fi

case "$os-$arch" in
  Linux-x86_64)
    echo "从 Google 官方下载 platform-tools (linux-x86_64)…"
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/pt.zip" https://dl.google.com/android/repository/platform-tools-latest-linux.zip
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/pt.zip" "$tmp/out"
    cp "$tmp/out/platform-tools/adb" "$BIN_DIR/adb"
    rm -rf "$tmp"
    ;;
  Linux-aarch64|Linux-arm64)
    echo "Linux arm64 没有官方 platform-tools 构建，改用发行版打包的 adb…"
    if command -v apt-get >/dev/null 2>&1; then
      apt-get install -y adb >/dev/null
      cp -L "$(command -v adb)" "$BIN_DIR/adb"
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y android-tools >/dev/null
      cp -L "$(command -v adb)" "$BIN_DIR/adb"
    elif command -v pacman >/dev/null 2>&1; then
      pacman -S --noconfirm android-tools >/dev/null
      cp -L "$(command -v adb)" "$BIN_DIR/adb"
    else
      echo "没有可用的包管理器，请手动把 adb 放到 $BIN_DIR/adb" >&2
      exit 1
    fi
    ;;
  Darwin-*)
    echo "macOS 请从 https://developer.android.com/tools/releases/platform-tools 下载后自行放入 $BIN_DIR/adb" >&2
    exit 1
    ;;
  *)
    echo "未适配的平台 $os / $arch，请手动把 adb 放到 $BIN_DIR/adb" >&2
    exit 1
    ;;
esac

chmod +x "$BIN_DIR/adb"
echo "完成："
"$BIN_DIR/adb" version | head -2
