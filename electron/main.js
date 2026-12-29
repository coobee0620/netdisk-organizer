'use strict';
const { app, BrowserWindow, shell, Menu, dialog } = require('electron');
const path = require('node:path');

const urlArg = process.argv.find((a) => a.startsWith('--url='));
const devUrl = urlArg ? urlArg.slice('--url='.length) : null;
let serverModule = null;
let allowQuit = false;

app.setName('网盘整理');
app.setAboutPanelOptions({
  applicationName: '网盘整理',
  applicationVersion: app.getVersion(),
  version: '',
  copyright: '百度网盘文件整理工具',
});
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// 打包后的应用由这里直接启动本地服务；开发时通过 --url= 由外部传入
async function resolveUrl() {
  if (devUrl) return devUrl;
  serverModule = require(path.join(__dirname, '..', 'server', 'index.js'));
  const { url } = await serverModule.startServer({ port: 0 });
  return url;
}

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 980,
    minHeight: 620,
    title: '网盘整理',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 16 },
    backgroundColor: '#ececef',
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => win.show());
  win.loadURL(url);
  // 所有新窗口（如外部链接）交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    shell.openExternal(u);
    return { action: 'deny' };
  });
  return win;
}

function buildMenu() {
  const template = [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }];
  if (!app.isPackaged) template.push({ role: 'viewMenu' });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  buildMenu();
  let url;
  try {
    url = await resolveUrl();
  } catch (e) {
    dialog.showErrorBox('网盘整理', '本地服务启动失败：' + e.message);
    app.quit();
    return;
  }
  const win = createWindow(url);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(url);
    else win.restore();
  });
});

app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) { win.restore(); win.focus(); }
});

app.on('window-all-closed', () => {
  // 任务运行中关窗不退出，让大任务继续；可从 Dock 重新打开窗口。
  if (serverModule && serverModule.isBusy()) return;
  app.quit();
});

app.on('before-quit', (e) => {
  if (allowQuit || !serverModule || !serverModule.isBusy()) return;
  e.preventDefault();
  dialog.showMessageBox({
    type: 'warning',
    title: '任务正在运行',
    message: '扫描或整理任务还在进行，现在退出会中断它。',
    detail: '建议等任务完成，或先在界面里停止任务，再退出。',
    buttons: ['继续运行', '仍要退出'],
    defaultId: 0,
    cancelId: 0,
  }).then(({ response }) => {
    if (response === 1) { allowQuit = true; app.quit(); }
  });
});
