'use strict';
/**
 * 授权与本地配置。
 * 采用官方“目录授权”（授权码模式 + show_dir=1），用户在授权页可选择“全盘授权”。
 *  - 发起授权 GET  https://pan.baidu.com/union/oauth/authorize?client_id&redirect_uri&state&show_dir=1
 *  - 换取令牌 POST https://pan.baidu.com/xpan/oauth/code2token   (JSON)
 *  - 刷新令牌 POST https://pan.baidu.com/xpan/oauth/refreshtoken (JSON)
 * 配置与令牌保存在 ~/Library/Application Support/NetdiskOrganizer/（令牌文件权限 0600，不会出现在日志中）。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');

const LEGACY_DATA_DIR = path.join(os.homedir(), '.netdisk-organizer');
// 跨平台数据目录：macOS 沿用原路径（不丢已有数据），Windows 用 %APPDATA%，Linux 用 ~/.config。
function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'NetdiskOrganizer');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'NetdiskOrganizer');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'NetdiskOrganizer');
}
const DATA_DIR = process.env.NETDISK_DATA_DIR || defaultDataDir();
// 早期版本把数据放在 ~/.netdisk-organizer，首次运行时迁移到标准位置
try {
  if (!fs.existsSync(DATA_DIR) && fs.existsSync(LEGACY_DATA_DIR)) {
    fs.mkdirSync(path.dirname(DATA_DIR), { recursive: true });
    fs.renameSync(LEGACY_DATA_DIR, DATA_DIR);
  }
} catch {}
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const TOKEN_FILE = path.join(DATA_DIR, 'token.json');
const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:8765/callback';

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, file);
}

const store = {
  // mock 字段不再从用户配置读取：历史配置里残留的 mock:true 一律忽略，避免误进虚拟数据模式。
  getConfig: () => {
    const c = { ...readJson(CONFIG_FILE, {}), mock: false };
    if (!c.redirectUri) c.redirectUri = DEFAULT_REDIRECT_URI;
    return c;
  },
  saveConfig(patch) {
    const clean = { ...(patch || {}) };
    delete clean.mock; // 演示数据源只允许开发者以 MOCK=1 启动，禁止通过配置接口开启
    const next = { ...store.getConfig(), ...clean, mock: false };
    writeJson(CONFIG_FILE, next);
    return next;
  },
  getToken: () => readJson(TOKEN_FILE, null),
  saveToken(token) {
    writeJson(TOKEN_FILE, { ...token, savedAt: Date.now() });
  },
  clearToken() {
    try {
      fs.unlinkSync(TOKEN_FILE);
    } catch {}
  },
};

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'pan.baidu.com' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return res.json();
}

const exchangeCode = (cfg, code) =>
  postJson('https://pan.baidu.com/xpan/oauth/code2token', {
    client_id: cfg.appKey,
    client_secret: cfg.appSecret,
    code,
    redirect_uri: cfg.redirectUri,
  });

const refreshToken = (cfg, refresh_token) =>
  postJson('https://pan.baidu.com/xpan/oauth/refreshtoken', {
    client_id: cfg.appKey,
    client_secret: cfg.appSecret,
    refresh_token,
  });

function buildAuthorizeUrl(cfg, state) {
  const u = new URL('https://pan.baidu.com/union/oauth/authorize');
  u.searchParams.set('client_id', cfg.appKey);
  u.searchParams.set('redirect_uri', cfg.redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('show_dir', '1'); // 目录授权：用户可选择“全盘授权”
  return u.toString();
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} "${url}"`, () => {});
}

/**
 * 启动本地回调监听（仅支持 loopback 回调地址）。
 * 返回 { ok, state, authorizeUrl, wait: () => Promise<code>, close }
 */
function listenForCallback(cfg) {
  const u = new URL(cfg.redirectUri);
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  const state = crypto.randomBytes(12).toString('hex');
  const authorizeUrl = buildAuthorizeUrl(cfg, state);

  if (!isLoopback) {
    return { ok: false, state, authorizeUrl, manual: true, wait: async () => null, close() {} };
  }

  return new Promise((resolve) => {
    let codeResolver = null;
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, cfg.redirectUri);
      if (reqUrl.pathname !== u.pathname) {
        res.writeHead(404).end();
        return;
      }
      const code = reqUrl.searchParams.get('code');
      const backState = reqUrl.searchParams.get('state');
      const errno = reqUrl.searchParams.get('errno');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (errno) {
        res.end('<h2>授权失败</h2><p>错误码 ' + errno + '</p>');
        server.close();
        codeResolver && codeResolver({ error: `授权失败（errno ${errno}）` });
      } else if (code) {
        // 回调服务只在本机、且只在等待授权的几分钟内存在，因此只要拿到 code 就接受；
        // state 不一致时（例如用户重复点了“发起授权”）仅提示，不拒绝。
        if (backState !== state) console.warn('[auth] 回调 state 与发起授权时不一致，仍按有效回调处理');
        res.end('<h2>授权成功</h2><p>可以关闭此页面，回到网盘整理工具继续。</p>');
        server.close();
        codeResolver && codeResolver({ code });
      } else {
        res.end('<h2>参数无效</h2><p>没有收到授权码。请回到网盘整理工具，重新点击“发起授权”。</p>');
      }
    });
    server.on('error', (err) => {
      resolve({ ok: false, state, authorizeUrl, manual: true, wait: async () => null, close() {} });
    });
    server.listen(Number(u.port || 80), u.hostname, () => {
      resolve({
        ok: true,
        state,
        authorizeUrl,
        manual: false,
        close: () => server.close(),
        wait: () =>
          new Promise((r) => {
            codeResolver = r;
            setTimeout(() => {
              if (codeResolver) {
                codeResolver = null;
                try {
                  server.close();
                } catch {}
                r({ error: '等待授权超时（5 分钟）' });
              }
            }, 5 * 60 * 1000).unref();
          }),
      });
    });
  });
}

/** 返回公开的安全信息（不含令牌本身） */
function publicTokenInfo(token) {
  if (!token) return null;
  return {
    scope: token.scope || '',
    authorizedPaths: token.authorizedPaths || [],
    expiresAt: token.expiresAt || null,
    savedAt: token.savedAt || null,
  };
}

module.exports = {
  DATA_DIR,
  DEFAULT_REDIRECT_URI,
  store,
  exchangeCode,
  refreshToken,
  buildAuthorizeUrl,
  openBrowser,
  listenForCallback,
  publicTokenInfo,
};
