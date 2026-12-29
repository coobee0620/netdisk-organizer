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
// 官方公共错误码（2026-12 核对）+ 实测：31034 命中接口频控、20003 应用接口限流、12/-33/20012 频控或限流。
const TRANSIENT_ERRNOS = [12, -33, 20003, 20012, 31034];
// HTTP 网关 502/503/504：实测 async=1 同步批次超时时返回 nginx HTML（非 JSON），errno 取 HTTP 状态码。
// 后台往往仍在继续删除，因此必须可重试，且删除失败后需再核实文件是否实际已不存在。
const GATEWAY_ERRNOS = [502, 503, 504];
// 111 是“有其他异步任务正在执行”，不是令牌失效，退避后重试即可。
const RETRYABLE_ERRNOS = [...TRANSIENT_ERRNOS, 111, ...GATEWAY_ERRNOS];
const TOKEN_ERRNOS = [110, -6, 20016, 20017, 31045, 20040];
// 异步任务超时未确认（非百度官方码，本地约定）：move/rename 不自动重试整批；delete 会核实网盘实际是否已删除。
const TASK_UNCONFIRMED_ERRNO = -1001;

function isRetryableErrno(errno) {
  return RETRYABLE_ERRNOS.includes(Number(errno));
}

function describeErrno(errno) {
  const map = {
    '-3': '文件或目录不存在', '-9': '文件或目录不存在', '-8': '目标已存在同名文件', '-7': '文件名非法或无权访问',
    '-6': '身份验证失败或无权访问', '-33': '操作失败，请稍后重试', '2': '参数错误', '12': '操作过于频繁，请稍后重试',
    '111': '有其他任务正在执行，请稍后重试', '502': '网盘服务器繁忙（HTTP 502），请稍后重试',
    '503': '网盘服务暂不可用（HTTP 503），请稍后重试', '504': '网盘服务器响应超时（HTTP 504）',
    '20003': '应用接口触发限流，请稍后重试', '20012': '访问次数超限，触发限流',
    '20013': '应用无接口权限', '20020': '路径不在授权访问范围内', '20022': '路径参数格式不正确',
    '31034': '操作过于频繁（命中接口频控），请稍后重试', '31062': '文件名无效',
    '-1001': '操作结果暂未确认',
  };
  return map[String(errno)] || `百度接口返回错误 ${errno}`;
}

function sourcePathOf(item) {
  return typeof item === 'string' ? item : item && item.path;
}

/** 把 filemanager 返回的 info 按原路径对齐到请求列表顺序；无 path 字段时退回下标对齐。 */
function alignInfo(filelist, rawInfo) {
  const arr = Array.isArray(rawInfo) ? rawInfo : [];
  const usePath = arr.length > 0 && arr.every((r) => r && typeof r.path === 'string');
  if (!usePath) return filelist.map((item, i) => arr[i] || { errno: -1, path: sourcePathOf(item) });
  const queues = new Map();
  for (const r of arr) {
    const q = queues.get(r.path) || [];
    q.push(r);
    queues.set(r.path, q);
  }
  return filelist.map((item) => {
    const p = sourcePathOf(item);
    const q = queues.get(p);
    return (q && q.length ? q.shift() : null) || { errno: -1, path: p };
  });
}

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
    if (errno && TRANSIENT_ERRNOS.includes(Number(errno))) {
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

  async _request(path, { method = 'GET', query = {}, form, allowPartialInfo = false } = {}) {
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
      const msg = GATEWAY_ERRNOS.includes(res.status)
        ? `网盘服务器繁忙或响应超时（HTTP ${res.status}）`
        : `百度接口返回了非 JSON 内容（HTTP ${res.status}）`;
      throw new BaiduApiError(msg, res.status, { text: text.slice(0, 200) });
    }
    const code = typeof json.errno === 'number' ? json.errno : typeof json.error_code === 'number' ? json.error_code : res.status === 200 ? (json.errno === undefined ? 0 : Number(json.errno)) : res.status;
    if (code !== 0) {
      // 实测：filemanager 部分子项失败时顶层会返回 errno=12 且带 newno 与逐项 info，
      // 不能当成“限流 12”整批丢弃，应交给上层按 info[i].errno 逐项处理。
      if (allowPartialInfo && Array.isArray(json.info) && json.info.length) {
        this.noteResult(0);
        return json;
      }
      this.noteResult(code);
      const detail = json.show_msg || json.errmsg || json.error_msg || '';
      throw new BaiduApiError(`百度接口错误 ${code}${detail ? '：' + detail : ''}`, code, json);
    }
    this.noteResult(0);
    return json;
  }

  /** 调用接口；若令牌失效则刷新后重试一次（111 为任务冲突，不在此列） */
  async _call(path, opts) {
    try {
      return await this._request(path, opts);
    } catch (e) {
      if (e instanceof BaiduApiError && TOKEN_ERRNOS.includes(e.errno) && this.onTokenExpired) {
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
   * 返回的 info 始终按 filelist 顺序对齐为 [{ errno, path }]，供上层直接逐项判定。
   */
  async filemanager(opera, filelist, { ondup = 'fail', asyncMode = 1 } = {}) {
    // 官方定义：async 0 同步、1 自适应、2 强制异步；最终以响应是否带 taskid 为准。
    const form = { async: String(asyncMode), filelist: JSON.stringify(filelist) };
    if (opera !== 'delete') form.ondup = ondup;
    const json = await this._call('/rest/2.0/xpan/file', {
      method: 'POST',
      query: { method: 'filemanager', access_token: this.accessToken, opera },
      form,
      allowPartialInfo: true,
    });
    if (json.taskid) {
      const info = await this._waitTask(json.taskid, filelist, opera);
      return { info, taskid: json.taskid, raw: json };
    }
    return { info: alignInfo(filelist, json.info), taskid: null, raw: json };
  }

  /**
   * 查询 filemanager 异步任务。实测（2026-12-28、2026-12-30 真实接口验证）：
   *  - 正确地址为 /share/taskquery，返回 { errno:0, status, task_errno, list, total }；
   *  - list 有最多 5 条的硬上限（page/num/start/limit 等分页参数均被忽略）；
   *  - move/rename：status='success' 时 list 为完成明细（含 from/to），未列出视为成功；
   *    status='failed' 时 list 只列失败项（from + error_code），不在 list 中的请求项实际已成功；
   *  - delete：即便全部未删成功也返回 status='success'！list 用 path 列「成功项」（不含 from/error_code），
   *    total 为成功条数；total < 请求数时未在 list 中出现的项无法仅凭 taskquery 判定，标 -1001 交由上层核实网盘实际存在性。
   */
  async _waitTask(taskid, filelist, opera) {
    const unconfirmed = () => filelist.map((it) => ({ errno: TASK_UNCONFIRMED_ERRNO, path: sourcePathOf(it) }));
    let pollErrors = 0;
    for (let i = 0; i < 90; i++) {
      const delay = this.taskPollMs != null ? this.taskPollMs : i < 5 ? 1000 : i < 20 ? 2000 : 3000;
      if (delay > 0) await sleep(delay);
      let json;
      try {
        json = await this._call('/share/taskquery', {
          query: { taskid, clienttype: 0, web: 1, access_token: this.accessToken },
        });
      } catch (e) {
        // 网络抖动、网关 502/503/504、频控等不立刻放弃轮询；连续异常超过 12 次或确认令牌失效才退出。
        if (e instanceof BaiduApiError && TOKEN_ERRNOS.includes(e.errno)) return unconfirmed();
        if (++pollErrors > 12) return unconfirmed();
        continue;
      }
      pollErrors = 0;
      const status = json.status || '';
      const list = Array.isArray(json.list) ? json.list : [];
      const keyOf = (e) => (e && (e.from || e.path)) || null;
      if (status === 'success') {
        if (opera === 'delete') {
          const total = Number(json.total);
          const totalKnown = json.total !== undefined && json.total !== null && Number.isFinite(total);
          if ((totalKnown && total >= filelist.length) || (!totalKnown && list.length >= filelist.length)) {
            return filelist.map((it) => ({ errno: 0, path: sourcePathOf(it) }));
          }
          const okPaths = new Set(list.map(keyOf).filter(Boolean));
          return filelist.map((it) => {
            const p = sourcePathOf(it);
            return { errno: okPaths.has(p) ? 0 : TASK_UNCONFIRMED_ERRNO, path: p };
          });
        }
        const byFrom = new Map(list.map((e) => [keyOf(e), Number(e.error_code ?? e.errno ?? 0) || 0]));
        return filelist.map((it) => { const p = sourcePathOf(it); return { errno: byFrom.get(p) ?? 0, path: p }; });
      }
      if (status === 'failed') {
        if (!list.length) {
          const taskErrno = Number(json.task_errno) || -1;
          if (isRetryableErrno(taskErrno)) throw new BaiduApiError(json.show_msg || json.errmsg || describeErrno(taskErrno), taskErrno, json);
          return filelist.map((it) => ({ errno: taskErrno, path: sourcePathOf(it) }));
        }
        const failMap = new Map();
        for (const e of list) {
          const ec = Number(e.error_code ?? e.errno ?? 0);
          if (ec && keyOf(e)) failMap.set(keyOf(e), ec);
        }
        return filelist.map((it) => { const p = sourcePathOf(it); return { errno: failMap.get(p) ?? 0, path: p }; });
      }
      // running / pending / 空状态：继续轮询
    }
    return unconfirmed();
  }

  /** 创建文件夹。rtype: 0 冲突失败 / 1 冲突自动改名 */
  async mkdir(path, rtype = 0) {
    return this._call('/rest/2.0/xpan/file', {
      method: 'POST',
      query: { method: 'create', access_token: this.accessToken },
      form: { path, isdir: '1', rtype: String(rtype) },
    });
  }

  /**
   * 确保目录存在，返回新建的目录列表。
   * 实测（2026-12-28）：百度 create(isdir=1) 原生支持一次创建多级目录；
   * 而对已存在的受保护根目录 /apps 调用 mkdir 会返回 errno=102（不是 -8），
   * 因此绝不能从 /apps 开始逐级 mkdir，直接创建完整目标路径即可。
   */
  async ensureDir(path, { onCreated } = {}) {
    const clean = path.replace(/\/+$/, '') || '/';
    if (clean === '/') return [];
    const created = [];
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        await this.mkdir(clean, 0);
        created.push(clean);
        onCreated && onCreated(clean);
        return created;
      } catch (e) {
        if (e.errno === -8 || e.errno === 31061) return created; // 目录已存在
        if (isRetryableErrno(e.errno) && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
        throw e;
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

module.exports = {
  BaiduClient, BaiduApiError, classify, extOf, CATEGORY_NAMES,
  TRANSIENT_ERRNOS, GATEWAY_ERRNOS, isRetryableErrno, describeErrno, alignInfo, sourcePathOf,
  TASK_UNCONFIRMED_ERRNO,
};
