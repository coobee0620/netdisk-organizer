#!/bin/bash
# 把项目打包成可双击启动的 macOS 应用（不依赖网络和额外的打包工具）。
# 用法：scripts/build-app.sh [输出路径]   默认输出到 ~/Applications/网盘整理.app
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="网盘整理"
BUNDLE_ID="local.netdisk-organizer.app"
OUT="${1:-$HOME/Applications/$APP_NAME.app}"
ELECTRON_DIST="$ROOT/node_modules/electron/dist/Electron.app"
PLIST="$OUT/Contents/Info.plist"

if [ ! -d "$ELECTRON_DIST" ]; then
  echo "未找到 Electron 运行时，请先在项目目录运行 npm install" >&2
  exit 1
fi

rm -rf "$OUT"
mkdir -p "$(dirname "$OUT")"
cp -R "$ELECTRON_DIST" "$OUT"

# 重命名主程序并写入应用信息
mv "$OUT/Contents/MacOS/Electron" "$OUT/Contents/MacOS/$APP_NAME"
PL="$PLIST"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable $APP_NAME" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleName $APP_NAME" "$PL"
/usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string $APP_NAME" "$PL" 2>/dev/null || /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName $APP_NAME" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $BUNDLE_ID" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleIconFile app" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString 1.0" "$PL"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion 1" "$PL"
/usr/libexec/PlistBuddy -c "Set :LSMinimumSystemVersion 11.0" "$PL"
/usr/libexec/PlistBuddy -c "Add :NSHumanReadableCopyright string 个人使用" "$PL" 2>/dev/null || true

# 图标与清理默认示例应用
cp "$ROOT/assets/app.icns" "$OUT/Contents/Resources/app.icns"
rm -f "$OUT/Contents/Resources/electron.icns" "$OUT/Contents/Resources/default_app.asar"

# 应用代码（只复制源码，不复制 node_modules）
APP_DIR="$OUT/Contents/Resources/app"
mkdir -p "$APP_DIR"
cp "$ROOT/package.json" "$APP_DIR/"
cp -R "$ROOT/server" "$ROOT/public" "$ROOT/electron" "$APP_DIR/"

# 本机自签名（Apple 芯片上修改过的应用需要重新签名才能启动）
codesign --force --deep --sign - "$OUT" >/dev/null 2>&1 || echo "提示：自动签名未完成，如无法打开请右键应用选择“打开”"

echo "已生成：$OUT"
