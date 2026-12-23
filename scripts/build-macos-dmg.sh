#!/bin/bash
# 构建 macOS 发布二进制并打成 Chapbook.app / DMG。
#
# --sign：Developer ID 签名并公证；--ad-hoc：本地验收包（Gatekeeper 仍会拦截下载件）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE=""
VERSION=""
OUTPUT=""
TARGET="aarch64-apple-darwin"

usage() {
  echo "usage: $0 (--sign|--ad-hoc) [--version VERSION] [--output FILE.dmg]" >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --sign|--ad-hoc)
      next="${1#--}"
      if [ -n "$MODE" ] && [ "$MODE" != "$next" ]; then
        echo "only one of --sign and --ad-hoc may be used" >&2
        exit 2
      fi
      MODE="$next"
      shift
      ;;
    --version|--output)
      [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
      case "$2" in -*) echo "missing value for $1" >&2; usage; exit 2 ;; esac
      case "$1" in
        --version) VERSION="$2" ;;
        --output) OUTPUT="$2" ;;
      esac
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

[ -n "$MODE" ] || { usage; exit 2; }
if [ -z "$VERSION" ]; then
  VERSION="$(awk -F'"' '/^version = "/ { print $2; exit }' "$ROOT/Cargo.toml")"
fi
case "$VERSION" in
  ''|*[!0-9.]*|.*|*.|*..*) echo "invalid version: $VERSION" >&2; exit 2 ;;
esac
if [ -z "$OUTPUT" ]; then
  OUTPUT="$ROOT/dist/Chapbook-${VERSION}-macos-arm64.dmg"
else
  case "$OUTPUT" in
    /*) ;;
    *) OUTPUT="$(pwd)/$OUTPUT" ;;
  esac
fi

cd "$ROOT"
cargo build --release --locked --bins --features launcher --target "$TARGET"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
BIN_DIR="$TARGET_DIR/$TARGET/release"
[ -x "$BIN_DIR/chapbook" ] || { echo "missing built binary: $BIN_DIR/chapbook" >&2; exit 1; }
[ -x "$BIN_DIR/chapbook-launcher" ] || { echo "missing built binary: $BIN_DIR/chapbook-launcher" >&2; exit 1; }

"$ROOT/scripts/package-macos-dmg.sh" "--$MODE" \
  --bin-dir "$BIN_DIR" \
  --output "$OUTPUT" \
  --version "$VERSION"
