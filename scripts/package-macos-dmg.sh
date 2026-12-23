#!/bin/bash
# 把 chapbook 与 chapbook-launcher 打成 macOS 应用包与 DMG。
#
# --sign：使用 Developer ID Application 身份签名、公证并装订（需要 Apple 公证凭据）。
# --ad-hoc：只做 ad-hoc 签名，供本地验收；下载后的包仍会被 Gatekeeper 拦截。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR=""
OUTPUT=""
VERSION=""
MODE=""

usage() {
  echo "usage: $0 (--sign|--ad-hoc) --bin-dir DIR --output FILE.dmg --version VERSION" >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --bin-dir|--output|--version)
      [ $# -ge 2 ] && [ -n "$2" ] || { usage; exit 2; }
      case "$2" in -*) echo "missing value for $1" >&2; usage; exit 2 ;; esac
      case "$1" in
        --bin-dir) BIN_DIR="$2" ;;
        --output) OUTPUT="$2" ;;
        --version) VERSION="$2" ;;
      esac
      shift 2
      ;;
    --sign|--ad-hoc)
      next="${1#--}"
      if [ -n "$MODE" ] && [ "$MODE" != "$next" ]; then
        echo "only one of --sign and --ad-hoc may be used" >&2
        exit 2
      fi
      MODE="$next"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

[ -n "$MODE" ] || { usage; exit 2; }
[ -n "$BIN_DIR" ] && [ -n "$OUTPUT" ] && [ -n "$VERSION" ] || { usage; exit 2; }
[[ "$VERSION" =~ ^[0-9]+(\.[0-9]+)*$ ]] || { echo "invalid version: $VERSION" >&2; exit 2; }
[ -x "$BIN_DIR/chapbook" ] || { echo "missing executable: $BIN_DIR/chapbook" >&2; exit 1; }
[ -x "$BIN_DIR/chapbook-launcher" ] || { echo "missing executable: $BIN_DIR/chapbook-launcher" >&2; exit 1; }
ICON_SOURCE="$ROOT/docs/brand/AppIcon.icon"
[ -f "$ICON_SOURCE/icon.json" ] || { echo "missing Icon Composer source: $ICON_SOURCE" >&2; exit 1; }
[ -f "$ROOT/docs/brand/Chapbook-App.png" ] || { echo "missing legacy app icon PNG" >&2; exit 1; }
xcrun --find actool >/dev/null 2>&1 || {
  echo "actool not found; install full Xcode (Command Line Tools alone cannot compile Icon Composer icons)" >&2
  exit 1
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/chapbook-dmg.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

APP="$WORK/Chapbook.app"
CONTENTS="$APP/Contents"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
cp "$BIN_DIR/chapbook" "$CONTENTS/MacOS/chapbook"
cp "$BIN_DIR/chapbook-launcher" "$CONTENTS/MacOS/chapbook-launcher"
chmod 755 "$CONTENTS/MacOS/chapbook" "$CONTENTS/MacOS/chapbook-launcher"
printf 'APPL????' > "$CONTENTS/PkgInfo"
[ -f "$ROOT/LICENSE" ] && cp "$ROOT/LICENSE" "$CONTENTS/Resources/LICENSE"
[ -f "$ROOT/THIRD_PARTY_NOTICES.md" ] && cp "$ROOT/THIRD_PARTY_NOTICES.md" "$CONTENTS/Resources/THIRD_PARTY_NOTICES.md"

mkdir -p "$WORK/icon-out"
xcrun actool "$ICON_SOURCE" \
  --compile "$WORK/icon-out" \
  --platform macosx \
  --minimum-deployment-target 11.0 \
  --target-device mac \
  --app-icon AppIcon \
  --output-partial-info-plist "$WORK/icon-partial.plist" \
  --output-format human-readable-text
[ -f "$WORK/icon-out/Assets.car" ] || { echo "actool did not produce Assets.car" >&2; exit 1; }
cp "$WORK/icon-out/Assets.car" "$CONTENTS/Resources/Assets.car"

# 旧版 macOS 使用 .icns；保留透明圆角的完整尺寸图标集（macOS 26+ 读取 Assets.car）。
ICONSET="$WORK/AppIcon.iconset"
mkdir -p "$ICONSET"
for spec in \
  16:icon_16x16.png 32:icon_16x16@2x.png \
  32:icon_32x32.png 64:icon_32x32@2x.png \
  128:icon_128x128.png 256:icon_128x128@2x.png \
  256:icon_256x256.png 512:icon_256x256@2x.png \
  512:icon_512x512.png 1024:icon_512x512@2x.png
do
  size="${spec%%:*}"
  name="${spec#*:}"
  sips -z "$size" "$size" "$ROOT/docs/brand/Chapbook-App.png" --out "$ICONSET/$name" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$CONTENTS/Resources/AppIcon.icns"

cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>Chapbook</string>
  <key>CFBundleExecutable</key><string>chapbook-launcher</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIconName</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>org.weiwen.chapbook</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Chapbook</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST
plutil -lint "$CONTENTS/Info.plist" >/dev/null

resolve_identity() {
  if [ -n "${MACOS_SIGN_IDENTITY:-}" ]; then
    printf '%s\n' "$MACOS_SIGN_IDENTITY"
    return
  fi
  security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/^[[:space:]]*[0-9]*) [0-9A-F]* "\(Developer ID Application: .*\)"/\1/p' \
    | head -n 1 || true
}

notarize() {
  local file="$1" result submission_id
  if ! result="$(xcrun notarytool submit "$file" \
    --apple-id "$APPLE_ID" \
    --team-id "$APPLE_TEAM_ID" \
    --password "$APPLE_APP_PASSWORD" \
    --wait --output-format json)"; then
    echo "notarization request failed for $file" >&2
    printf '%s\n' "$result" >&2 || true
    exit 1
  fi
  if ! grep -Eq '"status"[[:space:]]*:[[:space:]]*"Accepted"' <<<"$result"; then
    submission_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("id", ""))' <<<"$result" 2>/dev/null || true)"
    echo "notarization was not accepted for $file:" >&2
    printf '%s\n' "$result" >&2
    if [ -n "$submission_id" ]; then
      xcrun notarytool log "$submission_id" \
        --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD" >&2 || true
    fi
    exit 1
  fi
}

SIGNED=0
if [ "$MODE" = sign ]; then
  IDENTITY="$(resolve_identity)"
  [ -n "$IDENTITY" ] || { echo "no Developer ID Application identity found" >&2; exit 1; }
  : "${APPLE_ID:?APPLE_ID is required with --sign}"
  : "${APPLE_TEAM_ID:?APPLE_TEAM_ID is required with --sign}"
  : "${APPLE_APP_PASSWORD:?APPLE_APP_PASSWORD is required with --sign}"
  SIGNED=1
  echo "signing with: $IDENTITY"
  codesign --force --timestamp --options runtime --sign "$IDENTITY" "$CONTENTS/MacOS/chapbook"
  codesign --force --timestamp --options runtime --sign "$IDENTITY" "$CONTENTS/MacOS/chapbook-launcher"
  codesign --force --timestamp --options runtime --sign "$IDENTITY" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"

  ditto -c -k --keepParent "$APP" "$WORK/Chapbook-notarize.zip"
  notarize "$WORK/Chapbook-notarize.zip"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  spctl --assess --type execute --verbose=4 "$APP"
else
  echo "warning: building an ad-hoc signed, unnotarized DMG for local testing" >&2
  codesign --force --sign - "$CONTENTS/MacOS/chapbook"
  codesign --force --sign - "$CONTENTS/MacOS/chapbook-launcher"
  codesign --force --sign - "$APP"
  codesign --verify --deep --strict "$APP"
fi

STAGE="$WORK/stage"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/Chapbook.app"
ln -s /Applications "$STAGE/Applications"
mkdir -p "$(dirname "$OUTPUT")"
rm -f "$OUTPUT"
hdiutil create -volname "Chapbook" -srcfolder "$STAGE" -ov -format UDZO "$OUTPUT" >/dev/null

if [ "$SIGNED" = 1 ]; then
  codesign --force --timestamp --sign "$IDENTITY" "$OUTPUT"
  notarize "$OUTPUT"
  xcrun stapler staple "$OUTPUT"
  xcrun stapler validate "$OUTPUT"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$OUTPUT"
fi

hdiutil verify "$OUTPUT" >/dev/null
OUTDIR="$(cd "$(dirname "$OUTPUT")" && pwd)"
OUTNAME="$(basename "$OUTPUT")"
(cd "$OUTDIR" && shasum -a 256 "$OUTNAME" > "$OUTNAME.sha256")
printf 'built %s (signed=%s)\n' "$OUTPUT" "$SIGNED"
