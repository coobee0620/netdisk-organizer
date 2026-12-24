'use strict';
// electron-builder afterPack 钩子：macOS 无 Developer ID 时做 ad-hoc 全量签名，
// 封住资源并绑定 Info.plist，保证 Apple 芯片上可启动（首次打开仍需右键“打开”以过 Gatekeeper）。
const { execSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename + '.app';
  const appPath = path.join(context.appOutDir, appName);
  try {
    execSync(`codesign --force --deep --sign - ${JSON.stringify(appPath)}`, { stdio: 'inherit' });
    console.log('  • ad-hoc signed   ' + appName);
  } catch (e) {
    console.warn('  • ad-hoc sign failed: ' + e.message);
  }
};