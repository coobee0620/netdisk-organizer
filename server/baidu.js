'use strict';
/**
 * 百度网盘开放平台 API 客户端。
 * 所有端点与参数均按官方文档实现（2026-12 核对）：
 *  - 获取文件列表  GET  https://pan.baidu.com/rest/2.0/xpan/file?method=list
 *  - 管理文件      POST https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager
 *  - 创建文件夹    POST https://pan.baidu.com/rest/2.0/xpan/file?method=create
 *  - 容量信息      GET  https://pan.baidu.com/api/quota
 */

const UA = 'pan.baidu.com';
const BASE = 'https://pan.baidu.com';

class BaiduApiError extends Error {
  constructor(message, errno, extra) {
    super(message);
    this.name = 'BaiduApiError';
    this.errno = errno;
    this.extra = extra;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRANSIENT_ERRNOS = [12, -33, 20012]; // 频控/瞬时错误，可退避重试

/** 百度官方 category 编码 → 中文类别 */
const CATEGORY_NAMES = { 1: '视频', 2: '音频', 3: '图片', 4: '文档', 5: '应用', 6: '其他', 7: '种子' };

/** 扩展名归类表：当官方 category 为“其他”或需要细分时使用 */
const EXT_RULES = [
  ['视频', ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'rmvb', 'rm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp']],
  ['图片', ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff', 'svg', 'raw', 'cr2', 'nef', 'arw', 'dng', 'psd', 'ai']],
  ['音频', ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'ape', 'opus']],
  ['文档', ['doc', 'docx', 'pdf', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'md', 'rtf', 'odt', 'ods', 'odp', 'epub', 'mobi', 'csv', 'key', 'pages', 'numbers', 'djvu']],
  ['压缩包', ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'tgz', 'iso', 'cab']],
  ['安装包', ['exe', 'dmg', 'pkg', 'apk', 'ipa', 'msi', 'appimage', 'deb', 'rpm']],
  ['字体', ['ttf', 'otf', 'woff', 'woff2', 'ttc']],
  ['代码', ['js', 'ts', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'swift', 'kt', 'html', 'css', 'json', 'xml', 'yml', 'yaml', 'sh', 'sql']],
  ['种子', ['torrent']],
];

function extOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

/** 根据官方 category 和扩展名推断中文类别 */
function classify(category, name) {
  const ext = extOf(name);
  for (const [label, exts] of EXT_RULES) if (exts.includes(ext)) return label;
  return CATEGORY_NAMES[category] || '其他';
}

class BaiduClient {
  /**
   * @param {string} accessToken
   * @param {(client: BaiduClient) => Promise<void>} [onTokenExpired] 令牌失效时的回调（通常是刷新后重试）
   */
  constructor(accessToken, { onTokenExpired } = {}) {
    this.accessToken = accessToken;
    this.onTokenExpired = onTokenExpired;
    this.lastRequestAt = 0;
    // 自适应限速：相邻请求的最小间隔。遇到“操作过于频繁”类错误时自动拉长，连续成功后逐步缩短。
    this.gap = 40;
    this.minGap = 40;
    this.maxGap = 1500;
    this.okStreak = 0;
    this.onRateLimit = null;
  }

  setToken(token) {
    this.accessToken = token;
  }

  async _throttle() {
    const wait = this.lastRequestAt + this.gap - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  /** 根据接口返回调整限速间隔 */
  noteResult(errno) {
    if (errno && [12, -33, 20012].includes(errno)) {
      this.gap = Math.min(this.maxGap, this.gap * 2);
      this.okStreak = 0;
      if (this.onRateLimit) this.onRateLimit(errno);
    } else if (errno === 0) {
      this.okStreak++;
      if (this.okStreak >= 30 && this.gap > this.minGap) {
        this.gap = Math.max(this.minGap, Math.floor(this.gap * 0.8));
        this.okStreak = 0;
      }
    }
  }

  async _request(path, { method = 'GET', query = {}, form } = {}) {
    await this._throttle();
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, String(v));
    }
    const opts = { method, headers: { 'User-Agent': UA } };
    if (form) {
      opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opts.body = new URLSearchParams(form).toString();
    }
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new BaiduApiError(`百度接口返回了非 JSON 内容（HTTP ${res.status}）`, res.status, { text: text.slice(0, 200) });
    }
    if (json.errno !== 0) {
      this.noteResult(json.errno);
      throw new BaiduApiError(`百度接口错误 ${json.errno}${json.show_msg ? '：' + json.show_msg : ''}`, json.errno, json);
    }
    this.noteResult(0);
    return json;
  }

  /** 调用接口；若令牌失效则刷新后重试一次 */
  async _call(path, opts) {
    try {
      return await this._request(path, opts);
    } catch (e) {
      if (e instanceof BaiduApiError && [110, 111, -6, 20040].includes(e.errno) && this.onTokenExpired) {
        await this.onTokenExpired(this);
        return this._request(path, opts);
      }
      throw e;
    }
  }

  /**
   * 列出目录（单页）。docs: method=list, dir, start, limit(<=1000), web=1, order, desc
   * 返回条目字段：fs_id path server_filename size server_mtime server_ctime isdir category md5 empty dir_empty
   */
  async listPage(dir, { start = 0, limit = 1000, order = 'name', desc = 0 } = {}) {
    const json = await this._call('/rest/2.0/xpan/file', {
      query: { method: 'list', access_token: this.accessToken, dir, start, limit, web: 1, order, desc },
    });
    const list = Array.isArray(json.list) ? json.list : json.data && Array.isArray(json.data.list) ? json.data.list : [];
    return list.map(normalizeEntry);
  }

  /** 列出目录全部条目（自动分页） */
  async listAll(dir, opts = {}) {
    const limit = 1000;
    const out = [];
    const seen = new Set();
    for (let page = 0; page < 1000; page++) {
      const items = await this.listPage(dir, { ...opts, start: page * limit, limit });
      for (const it of items) {
        if (seen.has(it.fs_id)) continue;
        seen.add(it.fs_id);
        out.push(it);
      }
      if (items.length < limit) break;
    }
    return out;
  }

  async quota() {
    return this._call('/api/quota', { query: { access_token: this.accessToken, checkfree: 1, checkexpire: 1 } });
  }

  /**
   * 关键词搜索。docs: method=search, key, dir, num(<=500), page, recursion, web=1
   * 返回 { list, hasMore }。
   */
  async search(key, { dir = '/', page = 1, num = 200, recursion = 1 } = {}) {
    const json = await this._call('/rest/2.0/xpan/file', {
      query: { method: 'search', access_token: this.accessToken, key, dir, num, page, recursion, web: 1 },
    });
    const list = Array.isArray(json.list) ? json.list : [];
    return { list: list.map(normalizeEntry), hasMore: !!json.has_more };
  }

  /**
   * 文件管理：copy / move / rename / delete
   * @param {'copy'|'move'|'rename'|'delete'} opera
   * @param {Array} filelist  move/copy: [{path,dest,newname?}] rename: [{path,newname}] delete: [path]
   */
  async filemanager(opera, filelist, { ondup = 'fail' } = {}) {
    const form = { async: 1, filelist: JSON.stringify(filelist) };
    if (opera !== 'delete') form.ondup = ondup;
    const json = await this._call('/rest/2.0/xpan/file', {
      method: 'POST',
      query: { method: 'filemanager', access_token: this.accessToken, opera },
      form,
    });
    let info = Array.isArray(json.info) ? json.info : [];
    // 异步任务：轮询 taskquery 直到拿到结果
    if (json.taskid) info = (await this._waitTask(json.taskid)) || info;
    return { info, taskid: json.taskid || null, raw: json };
  }

  async _waitTask(taskid) {
    for (let i = 0; i < 60; i++) {
      await sleep(1500);
      try {
        const json = await this._request('/rest/2.0/xpan/file', {
          query: { method: 'taskquery', access_token: this.accessToken, taskid },
        });
        const info = json.info || (json.task && json.task.info);
        if (Array.isArray(info) && info.length) return info;
        if (json.task && json.task.status === 'failed') return [];
      } catch {
        return null; // 查询接口异常时不再阻塞，交由上层提示“已提交”
      }
    }
    return null;
  }

  /** 创建文件夹。rtype: 0 冲突失败 / 1 冲突自动改名 */
  async mkdir(path, rtype = 0) {
    return this._call('/rest/2.0/xpan/file', {
      method: 'POST',
      query: { method: 'create', access_token: this.accessToken },
      form: { path, isdir: '1', rtype: String(rtype) },
    });
  }

  /** 确保目录链存在（逐级创建），返回缺失并新建的目录列表 */
  async ensureDir(path, { onCreated } = {}) {
    const created = [];
    const parts = path.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      // 频控等瞬时错误退避重试：避免建目录时一次限流就中止整个整理任务。
      let settled = false;
      for (let attempt = 0; attempt <= 3 && !settled; attempt++) {
        try {
          await this.mkdir(cur, 0);
          created.push(cur);
          onCreated && onCreated(cur);
          settled = true;
        } catch (e) {
          if (e.errno === -8) { settled = true; break; } // 已存在
          if (TRANSIENT_ERRNOS.includes(e.errno) && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
          throw e;
        }
      }
    }
    return created;
  }
}

function normalizeEntry(raw) {
  const name = raw.server_filename;
  return {
    fs_id: String(raw.fs_id),
    path: raw.path,
    name,
    isdir: raw.isdir === 1,
    size: Number(raw.size) || 0,
    category: Number(raw.category) || 0,
    md5: raw.md5 || '',
    ctime: Number(raw.server_ctime || raw.local_ctime) || 0,
    mtime: Number(raw.server_mtime || raw.local_mtime) || 0,
    empty: raw.isdir === 1 ? (raw.empty === 1 || raw.dir_empty === 1) : undefined,
    thumbs: raw.thumbs || null,
  };
}

module.exports = { BaiduClient, BaiduApiError, classify, extOf, CATEGORY_NAMES };
