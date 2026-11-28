#!/usr/bin/env bash
# 在项目内安装 Bun（temp/tools/bun/bun），不修改用户主目录。幂等。
set -euo pipefail

BUN_VERSION="1.4.5"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/temp/tools/bun"
BIN="$DEST/bun"

if [[ -x "$BIN" ]] && [[ "$("$BIN" --version)" == "$BUN_VERSION" ]]; then
  echo "bun $BUN_VERSION already installed at $BIN"
  exit 0
fi

case "$(uname -m)" in
  arm64|aarch64) ARCH="aarch64" ;;
  x86_64) ARCH="x64" ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;;
esac

PKG="bun-darwin-$ARCH"
URL="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$PKG.zip"
TMP="$ROOT/temp/tools/.download"
rm -rf "$TMP" && mkdir -p "$TMP" "$DEST"
curl -fsSL "$URL" -o "$TMP/bun.zip"
unzip -q "$TMP/bun.zip" -d "$TMP"
mv "$TMP/$PKG/bun" "$BIN"
chmod +x "$BIN"
rm -rf "$TMP"
echo "installed bun $("$BIN" --version) at $BIN"
