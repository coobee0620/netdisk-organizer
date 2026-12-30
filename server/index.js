'use strict';
/**
 * 网盘整理工具 - 本地服务端
 * 职责：授权管理、全盘扫描（带进度）、分析（查重/空目录/空间）、执行整理计划、托管前端页面。
 * 所有对网盘的写操作都只在用户确认后由 /api/execute 执行。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { BaiduClient, BaiduApiError, classify, extOf, TRANSIENT_ERRNOS, GATEWAY_ERRNOS, isRetryableErrno, describeErrno, TASK_UNCONFIRMED_ERRNO } = require('./baidu');
const { MockClient } = require('./mock');
const auth = require('./auth');
const { AutomationEngine } = require('./automation');
const journal = require('./journal');
const { LlmClient, publicConfig: publicLlmConfig, mergeConfig: mergeLlmConfig, validBaseUrl } = require('./llm');
const { WORKSPACE_ROOT, LIBRARY_ROOT, QUARANTINE_ROOT, isUnder } = require('./templates');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const APP_VERSION = require('../package.json').version;
const SNAPSHOT_FILE = path.join(auth.DATA_DIR, 'snapshot.json');
const CONCURRENCY = 8;
const BATCH = 50;
// 去重详情一次返回的安全上限。真实 30 万文件网盘实测 1.7 万组 / 3.8 万行 / 约 10MB，
// 一次返回即可处理完；上限只为防止极端网盘把内存撑爆，超出时前端仍会提示剩余组数。
const DUP_MAX_GROUPS = 50000;
const DUP_MAX_ROWS = 200000;
const SAME_NAME_MAX_GROUPS = 2000;
const SAME_NAME_MAX_ROWS = 20000;
const SAME_NAME_MAX_PER_GROUP = 50;
// 手动任务可能一次提交上万项操作（实测全量去重 2 万项约 3.6MB），请求体上限留足余量。
const MAX_BODY_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

let mockClient = null;

function getClient() {
  const cfg = auth.store.getConfig();
  // 演示数据源仅供开发与离线测试（npm run mock / MOCK=1），不对普通用户开放配置开关。
  if (process.env.MOCK === '1') {
    mockClient = mockClient || new MockClient();
    return { client: mockClient, mock: true };
  }
  const token = auth.store.getToken();
  if (!token || !token.accessToken) {
    const err = new Error('尚未授权百度网盘');
    err.status = 401;
    err.needAuth = true;
    throw err;
  }
  const client = new BaiduClient(token.accessToken, {
    onTokenExpired: async (c) => {
      const json = await auth.refreshToken(cfg, token.refreshToken);
      if (json.errno !== 0 || !json.access_token) {
        auth.store.clearToken();
        const e = new Error('令牌已失效，请重新授权');
        e.status = 401;
        e.needAuth = true;
        throw e;
      }
      token.accessToken = json.access_token;
      token.refreshToken = json.refresh_token || token.refreshToken;
      token.expiresAt = Date.now() + (json.expires_in || 2592000) * 1000;
      auth.store.saveToken(token);
      c.setToken(token.accessToken);
    },
  });
  return { client, mock: false };
}

// ---------------------------------------------------------------------------
// 扫描
// ---------------------------------------------------------------------------

const scan = { running: false, cancel: false, done: 0, files: 0, dirs: 0, errors: [], startedAt: 0, root: '/', pending: 0, throttled: 0, resumed: false };
let snapshot = null;

/** 自动整理完成后，只替换主快照中的工作区部分，避免立即重扫整个网盘。 */
function mergeWorkspaceSnapshot(ctx, scopeRoot = LIBRARY_ROOT) {
  if (!snapshot || !ctx) return;
  const root = scopeRoot === '/' ? '/' : LIBRARY_ROOT;
  // 只替换本次整理范围；工作区里的其他目录和隔离区记录保持不动。
  snapshot.files = snapshot.files.filter((f) => !isUnder(f.path, root)).concat(ctx.files.filter((f) => isUnder(f.path, root)));
  const keptDirs = snapshot.dirs.filter((d) => !isUnder(d.path, root));
  const rootDirs = [root, WORKSPACE_ROOT, LIBRARY_ROOT, QUARANTINE_ROOT]
    .filter((p, i, list) => list.indexOf(p) === i)
    .filter((p) => !keptDirs.some((d) => d.path === p))
    .map((p) => ({ path: p, name: p.split('/').filter(Boolean).pop() || '/', parent: p.slice(0, p.lastIndexOf('/')) || '/', isdir: true, size: 0, fs_id: 'auto-root-' + p, ctime: 0, mtime: 0, empty: true }));
  snapshot.dirs = keptDirs.concat(rootDirs, ctx.dirs.filter((d) => isUnder(d.path, root)));
  snapshot.workspaceUpdatedAt = Date.now();
  invalidateAnalysis();
  saveSnapshot();
}

const automation = new AutomationEngine({
  getClient,
  getLlmConfig: () => auth.store.getConfig().llm || {},
  getSnapshot: () => snapshot,
  onWorkspaceChanged: mergeWorkspaceSnapshot,
  isScanRunning: () => scan.running,
  getAuthorizedPaths: () => { const t = auth.store.getToken(); return t && Array.isArray(t.authorizedPaths) ? t.authorizedPaths : []; },
  dataDir: auth.DATA_DIR,
});

function isMockMode() {
  return process.env.MOCK === '1';
}

function loadSnapshot() {
  try {
    const s = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
    // 演示数据与真实数据不混用
    snapshot = !!s.mock === isMockMode() ? s : null;
  } catch {
    snapshot = null;
  }
  invalidateAnalysis();
}

/**
 * 快照序列化：落盘时丢弃 thumbs。
 * thumbs 是百度签名的缩略图 URL（约 8 小时过期），在真实快照里占约 2/3 体积
 * （实测 30 万文件快照 388MB 中占 211.9MB，整份落盘 2.2s → 0.6s）。
 * 存下来的 URL 基本已经失效，前端加载失败会回退成类型图标，重新扫描后本会话内恢复缩略图。
 */
function serializeSnapshot(s) {
  return JSON.stringify(s, (k, v) => (k === 'thumbs' ? undefined : v));
}

function saveSnapshot() {
  fs.mkdirSync(auth.DATA_DIR, { recursive: true });
  fs.writeFileSync(SNAPSHOT_FILE + '.tmp', serializeSnapshot(snapshot));
  fs.renameSync(SNAPSHOT_FILE + '.tmp', SNAPSHOT_FILE);
}

function resetSnapshot() {
  snapshot = null;
  invalidateAnalysis();
  try {
    fs.unlinkSync(SNAPSHOT_FILE);
  } catch {}
  clearProgress();
}

const PROGRESS_FILE = SNAPSHOT_FILE + '.progress';

function readProgress(root) {
  try {
    const p = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    if (p && p.root === root && Array.isArray(p.queue) && Array.isArray(p.files)) return p;
  } catch {}
  return null;
}

function clearProgress() {
  try {
    fs.unlinkSync(PROGRESS_FILE);
  } catch {}
}

function listWithRetry(client, dir) {
  let attempt = 0;
  const run = async () => {
    try {
      return await client.listAll(dir);
    } catch (e) {
      attempt++;
      if (e instanceof BaiduApiError && TRANSIENT_ERRNOS.includes(e.errno) && attempt <= 3) {
        scan.throttled = (scan.throttled || 0) + 1;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        return run();
      }
      throw e;
    }
  };
  return run();
}

async function scanAll(root, { resume = true } = {}) {
  if (scan.running) throw new Error('扫描正在进行中');
  const { client } = getClient();
  if (typeof client.onRateLimit !== 'function') client.onRateLimit = () => { scan.throttled = (scan.throttled || 0) + 1; };
  const progressOn = !client.isMock || process.env.NETDISK_PROGRESS_IN_MOCK === "1";
  const prev = resume && progressOn ? readProgress(root) : null;
  if (!prev) clearProgress();
  Object.assign(scan, { running: true, cancel: false, done: prev ? prev.done : 0, files: 0, dirs: 0, errors: [], startedAt: Date.now(), root, pending: 0, throttled: 0, resumed: !!prev });
  const files = prev ? prev.files : [];
  const dirs = prev ? prev.dirs : [];
  scan.files = files.length;
  scan.dirs = dirs.length;
  const queue = prev ? prev.queue.slice() : [root];
  const inFlight = new Set();
  let lastSave = 0;

  const saveProgress = () => {
    try {
      fs.mkdirSync(auth.DATA_DIR, { recursive: true });
      const data = { root, done: scan.done, savedAt: Date.now(), files, dirs, queue: queue.concat([...inFlight]), errors: scan.errors };
      fs.writeFileSync(PROGRESS_FILE + '.tmp', JSON.stringify(data));
      fs.renameSync(PROGRESS_FILE + '.tmp', PROGRESS_FILE);
    } catch {}
  };

  const worker = async () => {
    while (queue.length && !scan.cancel) {
      const dir = queue.shift();
      inFlight.add(dir);
      try {
        const items = await listWithRetry(client, dir);
        for (const it of items) {
          it.parent = dir === '/' ? '/' : dir;
          it.label = classify(it.category, it.name);
          if (it.isdir) {
            dirs.push(it);
            scan.dirs++;
            queue.push(it.path);
          } else {
            files.push(it);
            scan.files++;
          }
        }
      } catch (e) {
        scan.errors.push({ path: dir, message: e.message });
      }
      inFlight.delete(dir);
      scan.done++;
      scan.pending = queue.length + inFlight.size;
      // 定期把进度写盘，应用中途退出后可以从中断处继续
      if (scan.done - lastSave >= 300 && progressOn) {
        lastSave = scan.done;
        saveProgress();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (!scan.cancel) {
      // 续扫时正在处理的文件夹会被重复列出，按 fs_id 去重
      const uniq = (arr) => { const s = new Set(); return arr.filter((x) => !s.has(x.fs_id) && s.add(x.fs_id)); };
      snapshot = { scannedAt: Date.now(), root, files: uniq(files), dirs: uniq(dirs), errors: scan.errors.slice(0, 50), mock: !!client.isMock };
      invalidateAnalysis();
      saveSnapshot();
      clearProgress();
    } else if (progressOn) {
      saveProgress();
    }
  } finally {
    scan.running = false;
    scan.pending = 0;
  }
  return { cancelled: scan.cancel, files: files.length, dirs: dirs.length, errors: scan.errors.length, resumed: !!prev };
}

// ---------------------------------------------------------------------------
// 分析（基于快照，纯计算，不访问网盘）
// ---------------------------------------------------------------------------

function dirSizeMap(files) {
  const sizes = new Map();
  for (const f of files) {
    let p = f.parent;
    // 根目录文件单独计入“/”
    while (true) {
      sizes.set(p, (sizes.get(p) || 0) + f.size);
      if (p === '/') break;
      const i = p.lastIndexOf('/');
      p = i <= 0 ? '/' : p.slice(0, i);
    }
  }
  return sizes;
}

const analysisCache = { base: null, details: null, writableDetails: null };
// 浏览索引缓存：按父目录归组 + 目录大小表，避免每次打开目录都遍历全部 30 万条记录。
const treeCache = { sizes: null, byParent: null };

function invalidateAnalysis() {
  analysisCache.base = null;
  analysisCache.details = null;
  analysisCache.writableDetails = null;
  treeCache.sizes = null;
  treeCache.byParent = null;
}

function ensureTreeIndex() {
  if (!snapshot) return null;
  if (treeCache.byParent) return treeCache;
  const sizes = dirSizeMap(snapshot.files);
  const byParent = new Map();
  const bucket = (p) => { let b = byParent.get(p); if (!b) { b = { dirs: [], files: [] }; byParent.set(p, b); } return b; };
  for (const d of snapshot.dirs) bucket(d.parent).dirs.push(d);
  for (const f of snapshot.files) bucket(f.parent).files.push(f);
  treeCache.sizes = sizes;
  treeCache.byParent = byParent;
  return treeCache;
}

function computeBaseAnalysis() {
  const { files, dirs } = snapshot;
  const sizes = dirSizeMap(files);
  const directCounts = new Map();
  const nonEmptyParents = new Set();
  const byLabel = new Map();
  const byMd5 = new Map();
  let bytes = 0;
  let rootFiles = 0;
  let duplicateGroups = 0;
  let duplicateWasted = 0;

  // 所有按文件统计的字段在同一次遍历中完成，避免对每个文件夹反复扫描全部文件。
  for (const f of files) {
    bytes += f.size;
    if (f.parent === '/') rootFiles++;
    directCounts.set(f.parent, (directCounts.get(f.parent) || 0) + 1);
    nonEmptyParents.add(f.parent);
    const cur = byLabel.get(f.label) || { label: f.label, size: 0, count: 0 };
    cur.size += f.size;
    cur.count++;
    byLabel.set(f.label, cur);
    if (!f.md5 || !f.size) continue;
    const d = byMd5.get(f.md5);
    if (!d) byMd5.set(f.md5, { count: 1, size: f.size });
    else {
      if (d.count === 1) duplicateGroups++;
      d.count++;
      duplicateWasted += f.size;
    }
  }

  let rootFolders = 0;
  for (const d of dirs) {
    if (d.parent === '/') rootFolders++;
    nonEmptyParents.add(d.parent);
  }
  const emptyDirs = dirs.filter((d) => !nonEmptyParents.has(d.path));
  const folderEntries = dirs
    .map((d) => ({ path: d.path, size: sizes.get(d.path) || 0, directFiles: directCounts.get(d.path) || 0 }))
    .sort((a, b) => b.size - a.size);

  return {
    scannedAt: snapshot.scannedAt,
    mock: snapshot.mock,
    totals: {
      files: files.length,
      dirs: dirs.length,
      bytes,
      duplicateGroups,
      duplicateWasted,
      emptyDirs: emptyDirs.length,
      rootFiles,
      rootFolders,
    },
    topFolders: folderEntries.filter((d) => d.path.split('/').filter(Boolean).length === 1),
    largestFolders: folderEntries.slice(0, 30),
    largestFiles: [...files].sort((a, b) => b.size - a.size).slice(0, 50),
    byCategory: [...byLabel.values()].sort((a, b) => b.size - a.size),
    errors: snapshot.errors || [],
  };
}

function addToGroup(map, key, file) {
  const cur = map.get(key);
  // 绝大多数文件没有副本；只有出现第二个时才创建数组，降低大网盘的内存开销。
  if (cur === undefined) map.set(key, file);
  else if (Array.isArray(cur)) cur.push(file);
  else map.set(key, [cur, file]);
}

function limitGroupFiles(groups, { maxGroups, maxRows, maxFilesPerGroup = Infinity }) {
  const out = [];
  let rows = 0;
  let truncated = false;
  for (const g of groups) {
    if (out.length >= maxGroups || rows >= maxRows) {
      truncated = true;
      break;
    }
    const limit = Math.min(maxFilesPerGroup, maxRows - rows);
    const files = g.files.slice(0, limit);
    if (files.length < g.files.length) truncated = true;
    out.push({ ...g, files, filesTruncated: files.length < g.files.length });
    rows += files.length;
  }
  return { groups: out, truncated };
}

/**
 * 去重详情只保留展示与勾选所需字段。带上 thumbs 等完整条目会让响应膨胀数倍
 * （真实 30 万文件网盘实测：完整条目 69.6MB → 投影后约 10MB）。
 */
function slimEntry(f) {
  return { path: f.path, name: f.name, isdir: !!f.isdir, size: f.size || 0, ctime: f.ctime || 0, mtime: f.mtime || 0, md5: f.md5 || '' };
}

function computeDuplicateDetails(writableOnly = false) {
  const files = writableOnly ? snapshot.files.filter((f) => isUnder(f.path, WORKSPACE_ROOT)) : snapshot.files;
  const dirs = writableOnly ? snapshot.dirs.filter((d) => isUnder(d.path, WORKSPACE_ROOT)) : snapshot.dirs;
  const byMd5 = new Map();
  const byName = new Map();
  const nonEmptyParents = new Set();
  for (const f of files) {
    nonEmptyParents.add(f.parent);
    addToGroup(byName, f.name, f);
    if (f.md5 && f.size) addToGroup(byMd5, f.md5, f);
  }
  for (const d of dirs) nonEmptyParents.add(d.parent);

  let duplicatesTotal = 0;
  const duplicates = [];
  for (const g of byMd5.values()) {
    if (!Array.isArray(g)) continue;
    duplicatesTotal++;
    duplicates.push({ key: g[0].md5, size: g[0].size, count: g.length, wasted: g[0].size * (g.length - 1), files: g.map(slimEntry) });
  }
  duplicates.sort((a, b) => b.wasted - a.wasted);

  let sameNameTotal = 0;
  const sameName = [];
  for (const [name, g] of byName.entries()) {
    if (!Array.isArray(g)) continue;
    sameNameTotal++;
    sameName.push({ name, count: g.length, files: g.map(slimEntry) });
  }
  sameName.sort((a, b) => b.count - a.count);

  // 重复组和同名组都可能非常大；按行数与组内数量限制，未返回的文件不会参与前端选择。
  const duplicateLimit = limitGroupFiles(duplicates, { maxGroups: DUP_MAX_GROUPS, maxRows: DUP_MAX_ROWS });
  const sameNameLimit = limitGroupFiles(sameName, { maxGroups: SAME_NAME_MAX_GROUPS, maxRows: SAME_NAME_MAX_ROWS, maxFilesPerGroup: SAME_NAME_MAX_PER_GROUP });
  return {
    duplicates: duplicateLimit.groups,
    duplicatesTotal,
    duplicatesTruncated: duplicateLimit.truncated,
    duplicatesRemaining: Math.max(0, duplicatesTotal - duplicateLimit.groups.length),
    sameName: sameNameLimit.groups,
    sameNameTotal,
    sameNameTruncated: sameNameLimit.truncated,
    sameNameRemaining: Math.max(0, sameNameTotal - sameNameLimit.groups.length),
    emptyDirs: dirs.filter((d) => !nonEmptyParents.has(d.path)).map(slimEntry),
  };
}

function analyze(details = false, writableOnly = false) {
  if (!snapshot) {
    const e = new Error('还没有扫描数据，请先扫描');
    e.status = 400;
    throw e;
  }
  if (!analysisCache.base) analysisCache.base = computeBaseAnalysis();
  if (!details) return analysisCache.base;
  const cacheKey = writableOnly ? 'writableDetails' : 'details';
  if (!analysisCache[cacheKey]) analysisCache[cacheKey] = { ...analysisCache.base, ...computeDuplicateDetails(writableOnly) };
  return analysisCache[cacheKey];
}

function childrenOf(dir, opts = {}) {
  const idx = ensureTreeIndex();
  if (!idx) return null;
  const d = dir === '/' ? '/' : dir.replace(/\/$/, '');
  const b = idx.byParent.get(d) || { dirs: [], files: [] };
  const sizes = idx.sizes;
  const sizeOf = (e) => (e.isdir ? sizes.get(e.path) || 0 : e.size || 0);
  let list = [...b.dirs, ...b.files];
  const q = (opts.q || '').trim().toLowerCase();
  if (q) list = list.filter((e) => e.name.toLowerCase().includes(q));
  const key = opts.sort === 'size' || opts.sort === 'mtime' ? opts.sort : 'name';
  const sdir = opts.dir === -1 ? -1 : 1;
  list.sort((x, y) => {
    if (!!x.isdir !== !!y.isdir) return x.isdir ? -1 : 1;
    let r = 0;
    if (key === 'size') r = sizeOf(x) - sizeOf(y);
    else if (key === 'mtime') r = (x.mtime || 0) - (y.mtime || 0);
    else r = x.name.localeCompare(y.name, 'zh-Hans-CN');
    return r * sdir;
  });
  const total = list.length;
  const offset = Math.max(0, opts.offset || 0);
  const limit = opts.limit > 0 ? opts.limit : total;
  const slice = list.slice(offset, offset + limit);
  const entries = slice.map((e) => (e.isdir ? { ...e, size: sizes.get(e.path) || 0 } : { ...e, label: e.label || classify(e.category, e.name) }));
  return { entries, total, offset, limit, hasMore: offset + slice.length < total };
}

/** 将执行过的操作同步到快照，免于立即重扫 */
let snapshotDirty = false;
function flushSnapshot() {
  if (!snapshotDirty) return;
  snapshotDirty = false;
  saveSnapshot();
}

/** 整批一次性更新快照：每条路径只做常数次查表与前缀判断，避免 N 项操作 × 30 万文件的全表扫描。 */
function applyBatchToSnapshot(ops) {
  if (!snapshot || !ops.length) return;
  invalidateAnalysis();
  const exactRenames = new Map();
  const dirPrefixRules = [];
  const deletedPaths = new Set();
  for (const op of ops) {
    if (op.type === 'mkdir') {
      if (!snapshot.dirs.some((d) => d.path === op.path)) {
        snapshot.dirs.push({ path: op.path, name: op.path.split('/').pop(), parent: op.path.slice(0, op.path.lastIndexOf('/')) || '/', isdir: true, size: 0, empty: true, fs_id: 'new', mtime: Date.now() / 1000 });
      }
    } else if (op.type === 'move' || op.type === 'rename') {
      const dest = op.type === 'move' ? op.dest.replace(/\/$/, '') + '/' + (op.newname || op.path.split('/').pop()) : op.path.slice(0, op.path.lastIndexOf('/') + 1) + op.newname;
      if (dest !== op.path) { exactRenames.set(op.path, dest); dirPrefixRules.push([op.path + '/', dest + '/']); }
    } else if (op.type === 'delete') {
      deletedPaths.add(op.path);
    }
  }
  const isDeleted = (p) => {
    let cur = p;
    while (cur && cur !== '/') {
      if (deletedPaths.has(cur)) return true;
      cur = cur.slice(0, cur.lastIndexOf('/')) || '/';
    }
    return false;
  };
  const remap = (p) => {
    let cur = p;
    const seen = new Set();
    while (exactRenames.has(cur) && !seen.has(cur)) { seen.add(cur); cur = exactRenames.get(cur); }
    for (const [oldPre, newPre] of dirPrefixRules) if (cur.startsWith(oldPre)) cur = newPre + cur.slice(oldPre.length);
    return cur;
  };
  const fix = (arr) => arr.filter((e) => !isDeleted(e.path)).map((e) => {
    const np = remap(e.path);
    const parent = np.slice(0, np.lastIndexOf('/')) || '/';
    if (np !== e.path || e.parent !== parent) return { ...e, path: np, name: np.slice(np.lastIndexOf('/') + 1) || '/', parent };
    return e;
  });
  snapshot.files = fix(snapshot.files);
  snapshot.dirs = fix(snapshot.dirs);
  snapshotDirty = true;
}

// ---------------------------------------------------------------------------
// 执行计划
// ---------------------------------------------------------------------------

function validatePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('//') || p.split('/').includes('..')) {
    throw new Error(`非法路径：${p}`);
  }
  return p.replace(/\/$/, '') || '/';
}

/** 删除超时/网关 5xx 后的真实存在性核实：按父目录分组列目录，已不存在（或父目录本身已不存在）的判定为已删除。 */
async function verifyGoneOnBaidu(client, paths, retryBaseMs = 1500) {
  const gone = new Set();
  const present = new Set();
  const byParent = new Map();
  for (const p of paths) {
    const par = parentOfPath(p);
    if (!byParent.has(par)) byParent.set(par, []);
    byParent.get(par).push(p);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dirs = [...byParent.keys()];
  let cursor = 0;
  const worker = async () => {
    while (cursor < dirs.length) {
      const dir = dirs[cursor++];
      const list = byParent.get(dir);
      let items = null, parentGone = false, failed = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { items = await client.listAll(dir); break; }
        catch (e) {
          const eno = Number(e && (e.errno ?? e.error_code));
          if (eno === -9 || eno === -3) { parentGone = true; break; }
          if (isRetryableErrno(eno) || !(e instanceof BaiduApiError)) { await sleep(retryBaseMs * (attempt + 1)); continue; }
          failed = true; break;
        }
      }
      if (failed || (!items && !parentGone)) continue; // 目录读取失败无法确认，不误判为成功也不误报已重删
      if (parentGone) { for (const p of list) gone.add(p); continue; }
      const existing = new Set(items.map((x) => x.path));
      for (const p of list) { if (existing.has(p)) present.add(p); else gone.add(p); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, dirs.length) }, worker));
  return { gone, present };
}

async function execute(ops, { allowTopLevel = false, title = '整理', record = true, job = null, shouldStop = null } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('没有可执行的操作');
  const { client } = getClient();
  const token = auth.store.getToken();
  const allowed = token && Array.isArray(token.authorizedPaths) ? token.authorizedPaths : null;
  const results = [];
  let stopped = false;
  let verifiedCount = 0;
  const retryBaseMs = Number(process.env.NETDISK_RETRY_BASE_MS) > 0 ? Number(process.env.NETDISK_RETRY_BASE_MS) : 1500;
  const batchRetryable = (e) => (e instanceof BaiduApiError && isRetryableErrno(e.errno)) || !(e instanceof BaiduApiError);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * 整批请求：遇到频控/任务冲突/网络抖动时退避重试。
   * 实测 async=1 自适应模式在同步执行较大删除批次时会撞网关 HTTP 504（后台仍在继续删），
   * 重试（尤其首次重试起）改用 async=2 强制异步，约 0.5s 返回 taskid，避免再次卡在同步网关超时。
   */
  async function requestBatch(opType, payload, { forceAsync = false, retries = null } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.filemanager(opType, payload, { asyncMode: forceAsync || attempt > 0 ? 2 : 1 });
      } catch (e) {
        const gw = e instanceof BaiduApiError && GATEWAY_ERRNOS.includes(Number(e.errno));
        const maxAttempts = retries != null ? retries : gw ? 2 : 4;
        if (batchRetryable(e) && attempt < maxAttempts) { await sleep(retryBaseMs * (attempt + 1)); continue; }
        return { error: e };
      }
    }
  }

  function fillSlots(slots, batchOps, indices, res, infoByPos) {
    for (let k = 0; k < indices.length; k++) {
      const sIdx = indices[k];
      const opObj = batchOps[sIdx];
      const r = infoByPos ? infoByPos[k] : null;
      const errno = r ? Number(r.errno || 0) : res.error ? res.error.errno : -1;
      // 删除的幂等语义：逐项返回文件已不存在（-9/-3），目标状态已达成，视为成功并同步清理快照。
      const idempotentDelete = !res.error && !!r && opObj.type === 'delete' && (errno === -9 || errno === -3);
      if (res.error) {
        slots[sIdx] = { op: opObj, ok: false, errno: res.error.errno, message: res.error.message, batchError: true };
      } else if (r && (errno === 0 || idempotentDelete)) {
        slots[sIdx] = { op: opObj, ok: true, errno: 0, message: '' };
      } else {
        slots[sIdx] = { op: opObj, ok: false, errno: r ? errno : TASK_UNCONFIRMED_ERRNO, message: r ? describeErrno(errno) : describeErrno(TASK_UNCONFIRMED_ERRNO) };
      }
    }
  }

  // 删除失败中“结果不确定”的错误码：网络/网关超时、未确认异步结果、info 缺项；不含 -7 权限、非法文件名等确定性逻辑错误。
  const isUncertainDeleteErrno = (errno) => errno == null || errno === TASK_UNCONFIRMED_ERRNO || errno === -1 || isRetryableErrno(errno);

  try {
    // 先建目录，再按顺序执行其余操作
    const ordered = [...ops.filter((o) => o.type === 'mkdir'), ...ops.filter((o) => o.type !== 'mkdir')];
    let i = 0;
    while (i < ordered.length) {
      if (shouldStop && shouldStop()) { stopped = true; break; }
      const op = ordered[i];
      try {
        if (op.type === 'mkdir') {
          const p = validatePath(op.path);
          checkScope(p, allowed, client);
          await client.ensureDir(p);
          results.push({ op, ok: true, errno: 0, message: '' });
        } else if (op.type === 'move' || op.type === 'rename' || op.type === 'delete') {
          // 把连续同类操作合并成一批
          const batch = [];
          while (i < ordered.length && ordered[i].type === op.type && batch.length < BATCH) batch.push(ordered[i++]);
          const beforeLen = results.length;
          const slots = new Array(batch.length).fill(null);
          const payload = [];
          const validIdx = [];
          for (let j = 0; j < batch.length; j++) {
            try { payload.push(buildPayload(batch[j], allowed, client, allowTopLevel)); validIdx.push(j); }
            catch (e) { slots[j] = { op: batch[j], ok: false, message: e.message }; }
          }
          if (validIdx.length) {
            const payloadsBySlot = new Map(validIdx.map((s, k) => [s, payload[k]]));
            const res = await requestBatch(op.type, payload);
            fillSlots(slots, batch, validIdx, res, res.info);
            // 单项级瞬时错误（info[i].errno 为 31034/12/111 等）：只重试仍失败的子集，不重复已成功项。
            // 整批抛错的批次已在 requestBatch 内退避重试过，不进入这里二次放大重试次数。
            let pending = validIdx.filter((s) => slots[s] && !slots[s].ok && !slots[s].batchError && isRetryableErrno(slots[s].errno));
            for (let round = 1; round <= 3 && pending.length; round++) {
              await sleep(retryBaseMs * round);
              const pl = pending.map((s) => payloadsBySlot.get(s));
              const r2 = await requestBatch(op.type, pl, { forceAsync: true, retries: 0 });
              fillSlots(slots, batch, pending, r2, r2.info);
              pending = pending.filter((s) => slots[s] && !slots[s].ok && !slots[s].batchError && isRetryableErrno(slots[s].errno));
            }

            // 删除结果核实：HTTP 504/超时后百度后台常常已把文件删掉（实测用户 50 个“504 失败”项实际已全部删除）。
            // 对不确定失败的项直接查网盘确认：已不存在则判成功并清理本地快照；确认仍存在的用强制异步小批再删一次后复核。
            if (op.type === 'delete') {
              const uncertainSlots = () => validIdx.filter((s) => slots[s] && !slots[s].ok && isUncertainDeleteErrno(slots[s].errno));
              const markGone = (goneSet) => {
                for (const s of uncertainSlots()) {
                  if (goneSet.has(slots[s].op.path)) { slots[s] = { op: slots[s].op, ok: true, errno: 0, message: '', verified: true }; verifiedCount++; }
                }
              };
              const firstIdx = uncertainSlots();
              if (firstIdx.length) {
                const v1 = await verifyGoneOnBaidu(client, firstIdx.map((s) => slots[s].op.path), retryBaseMs);
                markGone(v1.gone);
                const stillThere = firstIdx.filter((s) => !slots[s].ok && v1.present.has(slots[s].op.path));
                for (let k = 0; k < stillThere.length; k += 20) {
                  const sub = stillThere.slice(k, k + 20);
                  const r2 = await requestBatch('delete', sub.map((s) => payloadsBySlot.get(s)), { forceAsync: true, retries: 2 });
                  if (!r2.error) fillSlots(slots, batch, sub, r2, r2.info);
                }
                const left = uncertainSlots();
                if (left.length) {
                  const v2 = await verifyGoneOnBaidu(client, left.map((s) => slots[s].op.path), retryBaseMs);
                  markGone(v2.gone);
                }
              }
            }
          }
          for (let j = 0; j < batch.length; j++) results.push(slots[j] || { op: batch[j], ok: false, errno: -1, message: '未执行' });
          if (job) { job.done += results.length - beforeLen; job.ok += results.slice(beforeLen).filter((r) => r.ok).length; }
          continue;
        } else {
          throw new Error(`未知操作类型：${op.type}`);
        }
      } catch (e) {
        results.push({ op, ok: false, message: e.message });
      }
      if (job) { job.done += 1; if (results[results.length - 1].ok) job.ok += 1; }
      i++;
    }
  } finally {
    // 统一在结束时一次性映射更新快照并只落盘一次（避免每条操作全表扫描与重写数百 MB 快照）。
    applyBatchToSnapshot(results.filter((r) => r.ok).map((r) => r.op));
    flushSnapshot();
  }

  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  let batchId = null;
  if (record) {
    const succeeded = results.filter((r) => r.ok).map((r) => r.op);
    const batch = journal.record({ title, ops: succeeded, mock: !!client.isMock });
    batchId = batch ? batch.id : null;
  }
  writeExecuteLog(title, !!client.isMock, ok, failed, results);
  return { ok, failed, results, mock: !!client.isMock, batchId, stopped, verified: verifiedCount };
}

/** 把手动执行（去重/批量删除/移动等）的失败明细持久化到日志，便于事后核查真实失败原因。 */
function writeExecuteLog(title, mock, ok, failed, results) {
  try {
    const dir = path.join(auth.DATA_DIR, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const fails = results.filter((r) => !r.ok);
    const rec = {
      ts: new Date().toISOString(), title, mock, ok, failed,
      failures: fails.slice(0, 2000).map((r) => ({ type: r.op && r.op.type, path: r.op && r.op.path, errno: r.errno, message: r.message })),
      failuresTruncated: fails.length > 2000,
    };
    const file = path.join(dir, `execute-${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  } catch {}
}

/** 由一批已执行操作构造反向操作（移动/改名可逆；删除走回收站，不在此还原）。 */
function buildReverseOps(batch) {
  const reverse = [];
  const mkdirs = [];
  const skipped = [];
  // 逆序还原，保证先移回文件，再处理目录
  for (const op of [...batch.ops].reverse()) {
    if (op.type === 'move') {
      const originalParent = parentOfPath(op.path);
      const originalName = op.path.split('/').filter(Boolean).pop();
      const movedTo = op.dest.replace(/\/$/, '') + '/' + (op.newname || originalName);
      reverse.push({ type: 'move', path: movedTo, dest: originalParent, newname: originalName });
    } else if (op.type === 'rename') {
      const parent = parentOfPath(op.path);
      const originalName = op.path.split('/').filter(Boolean).pop();
      const renamedTo = (parent === '/' ? '' : parent) + '/' + op.newname;
      reverse.push({ type: 'rename', path: renamedTo, newname: originalName });
    } else if (op.type === 'mkdir') {
      mkdirs.push(op.path);
    } else if (op.type === 'delete') {
      skipped.push({ op, reason: '删除的文件请在百度网盘回收站恢复' });
    }
  }
  return { reverse, mkdirs, skipped };
}

function parentOfPath(p) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function buildPayload(o, allowed, client, allowTopLevel) {
  const p = validatePath(o.path);
  checkScope(p, allowed, client);
  if (o.type === 'delete') {
    checkDeleteAllowed(p, allowTopLevel);
    return p;
  }
  if (o.type === 'move') {
    const dest = validatePath(o.dest);
    checkScope(dest, allowed, client);
    if (dest === p || dest.startsWith(p + '/')) throw new Error(`不能把文件夹移动到自身内部：${p}`);
    if (o.newname) checkNewName(o.newname);
    return { path: p, dest, ...(o.newname ? { newname: o.newname } : {}) };
  }
  // rename
  checkNewName(o.newname);
  return { path: p, newname: o.newname };
}

function checkNewName(name) {
  if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') throw new Error(`文件名不合法：${name}`);
}

function checkScope(p, allowed, client) {
  if (client.isMock || !allowed || !allowed.length) return;
  const ok = allowed.some((a) => a === '/' || p === a || p.startsWith(a.replace(/\/$/, '') + '/'));
  if (!ok) throw new Error(`路径不在授权范围内：${p}`);
}

function checkDeleteAllowed(p) {
  // 根目录不是一个可删除的文件或文件夹；其余路径交给实际授权和百度接口判断。
  if (p === '/') throw new Error('不能删除根目录');
}



// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

let pendingAuth = null;

// 手动批量操作（执行计划 / 撤销）的全局互斥与进度状态：防止并发执行、扫描与整理互相踩踏，并让关窗保护覆盖手动任务。
const manualJob = { active: false, title: '', total: 0, done: 0, ok: 0, startedAt: 0 };

function beginManualJob(title, total = 0) {
  if (manualJob.active) { const e = new Error('已有批量操作正在执行，请等待完成'); e.status = 409; throw e; }
  if (scan.running) { const e = new Error('扫描正在进行中，请先等待扫描完成或点击取消扫描后再整理'); e.status = 409; throw e; }
  if (automation.running || automation.resolving) { const e = new Error('自动整理任务正在运行，请等待完成或暂停后再执行手动操作'); e.status = 409; throw e; }
  Object.assign(manualJob, { active: true, title, total, done: 0, ok: 0, startedAt: Date.now() });
}
function endManualJob() { manualJob.active = false; }

// ---------------------------------------------------------------------------
// 手动批量任务队列：界面提交后立即入队（202 返回 taskId），后台串行执行；
// 执行弹窗可关闭/放到后台而不影响任务，任务中心可随时调出进度与结果。
// ---------------------------------------------------------------------------
const taskList = []; // FIFO 插入，查找下一个 queued 任务时按插入顺序
let taskSeq = 0;
let queueWorkerRunning = false;
let queueRetryTimer = null;
const MAX_QUEUED_TASKS = 50;
const KEEP_FINISHED_TASKS = 25;

function taskCounts() {
  let running = 0, queued = 0;
  for (const t of taskList) {
    if (t.status === 'running') running++;
    else if (t.status === 'queued') queued++;
  }
  return { running, queued, active: running + queued };
}
function hasActiveQueueTasks() { return taskCounts().active > 0; }

function publicTask(t) {
  return {
    id: t.id, kind: t.kind, title: t.title, status: t.status,
    total: t.total, done: t.done, ok: t.ok,
    failed: t.result ? t.result.failed : Math.max(0, t.done - t.ok),
    createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
    stopRequested: t.stopRequested, stopped: !!(t.result && t.result.stopped),
    canUndo: t.kind === 'execute' && !!t.result && !!t.result.batchId && t.result.ok > 0,
    canRetry: t.kind === 'execute' && !!t.result && t.result.failed > 0 && t.status !== 'queued' && t.status !== 'running',
    batchId: t.kind === 'execute' && t.result ? t.result.batchId : null,
    error: t.error,
  };
}

function sortedPublicTasks() {
  const rank = (t) => (t.status === 'running' ? 0 : t.status === 'queued' ? 1 : 2);
  return [...taskList].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.status === 'queued') return a.createdAt - b.createdAt;
    if (rank(a) === 2) return (b.finishedAt || b.createdAt) - (a.finishedAt || a.createdAt);
    return a.createdAt - b.createdAt;
  }).map(publicTask);
}

function taskDetail(t) {
  const base = { task: publicTask(t), detail: null };
  if (!t.result) return base;
  const fails = (t.result.results || []).filter((x) => !x.ok);
  const reasons = new Map();
  for (const x of fails) { const r = x.message || '操作失败'; reasons.set(r, (reasons.get(r) || 0) + 1); }
  const skipped = t.result.skipped || [];
  base.detail = {
    ok: t.result.ok, failed: t.result.failed, total: t.total, done: t.done,
    batchId: t.result.batchId || null, stopped: !!t.result.stopped, verified: t.result.verified || 0,
    reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, count]) => ({ reason, count })),
    fails: fails.slice(0, 200).map((x) => ({ path: x.op && x.op.path, message: x.message || '操作失败' })),
    skippedTotal: skipped.length,
    skipped: skipped.slice(0, 80).map((s) => ({ path: s.op && s.op.path, reason: s.reason || '' })),
  };
  return base;
}

function trimFinishedTasks() {
  const finished = taskList.filter((t) => !['queued', 'running'].includes(t.status));
  while (finished.length > KEEP_FINISHED_TASKS) {
    const oldest = finished.shift();
    const idx = taskList.indexOf(oldest);
    if (idx >= 0) taskList.splice(idx, 1);
  }
}

function checkManualEnqueueAllowed() {
  if (scan.running) { const e = new Error('扫描正在进行中，请等待扫描完成后再提交批量任务'); e.status = 409; throw e; }
  if (automation.running || automation.resolving) { const e = new Error('自动整理任务正在运行，请等待完成或暂停后再提交'); e.status = 409; throw e; }
  if (taskCounts().queued >= MAX_QUEUED_TASKS) { const e = new Error(`排队任务已达上限（${MAX_QUEUED_TASKS} 个），请等待部分完成后再提交`); e.status = 400; throw e; }
}

function enqueueExecuteTask({ title, ops, allowTopLevel = false }) {
  checkManualEnqueueAllowed();
  const task = {
    id: `t${Date.now().toString(36)}_${++taskSeq}`, kind: 'execute', title: String(title || '整理'),
    status: 'queued', ops, allowTopLevel: !!allowTopLevel, total: ops.length,
    done: 0, ok: 0, createdAt: Date.now(), startedAt: null, finishedAt: null,
    stopRequested: false, result: null, error: null,
  };
  taskList.push(task);
  trimFinishedTasks();
  setImmediate(() => pumpTaskQueue());
  return task;
}

function enqueueUndoTask(batchId) {
  const batch = journal.get(batchId);
  if (!batch) { const e = new Error('找不到该批次'); e.status = 404; throw e; }
  if (batch.undone) { const e = new Error('该批次已撤销'); e.status = 400; throw e; }
  if (taskList.some((t) => t.kind === 'undo' && t.batchIdInput === batchId && (t.status === 'queued' || t.status === 'running'))) {
    const e = new Error('该批次已在撤销队列中，请勿重复提交'); e.status = 409; throw e;
  }
  checkManualEnqueueAllowed();
  const task = {
    id: `t${Date.now().toString(36)}_${++taskSeq}`, kind: 'undo', title: `撤销：${batch.title || '整理'}`,
    status: 'queued', batchIdInput: batchId, total: batch.ops ? batch.ops.length : 0,
    done: 0, ok: 0, createdAt: Date.now(), startedAt: null, finishedAt: null,
    stopRequested: false, result: null, error: null,
  };
  taskList.push(task);
  trimFinishedTasks();
  setImmediate(() => pumpTaskQueue());
  return task;
}

async function runOneTask(task) {
  task.status = 'running';
  task.startedAt = Date.now();
  beginManualJob(task.title, task.total);
  // execute 内部只写 done/ok；用 sink 同时同步到任务对象和 manualJob（供旧 /api/status 轮询使用）
  const sink = {
    get done() { return task.done; },
    set done(v) { task.done = v; manualJob.done = v; },
    get ok() { return task.ok; },
    set ok(v) { task.ok = v; manualJob.ok = v; },
  };
  const shouldStop = () => task.stopRequested;
  try {
    if (task.kind === 'execute') {
      task.result = await execute(task.ops, { allowTopLevel: task.allowTopLevel, title: task.title, job: sink, shouldStop });
    } else if (task.kind === 'undo') {
      const batch = journal.get(task.batchIdInput);
      if (!batch || batch.undone) throw new Error('该批次不存在或已被撤销');
      const { reverse, mkdirs, skipped } = buildReverseOps(batch);
      task.total = reverse.length + mkdirs.length;
      manualJob.total = task.total;
      const acc = { ok: 0, failed: 0, results: [], batchId: batch.id, stopped: false, skipped };
      if (reverse.length) {
        const r = await execute(reverse, { allowTopLevel: true, record: false, job: sink, shouldStop });
        acc.ok += r.ok; acc.failed += r.failed; acc.results.push(...r.results); acc.stopped = acc.stopped || r.stopped;
      }
      for (const dir of mkdirs) {
        if (task.stopRequested) { acc.stopped = true; break; }
        const hasChild = snapshot && (snapshot.files.some((f) => f.parent === dir) || snapshot.dirs.some((d) => d.parent === dir));
        if (hasChild) {
          skipped.push({ op: { type: 'mkdir', path: dir }, reason: '目录非空，保留' });
          task.done += 1; manualJob.done = task.done;
          continue;
        }
        const r = await execute([{ type: 'delete', path: dir, isdir: true }], { allowTopLevel: true, record: false, job: sink, shouldStop });
        acc.ok += r.ok; acc.failed += r.failed; acc.results.push(...r.results); acc.stopped = acc.stopped || r.stopped;
      }
      if (!acc.stopped) journal.markUndone(batch.id);
      task.result = acc;
    } else {
      throw new Error(`未知任务类型：${task.kind}`);
    }
    task.status = 'done';
    task.done = task.result.ok + task.result.failed;
  } catch (e) {
    task.status = 'error';
    task.error = (e && e.message) || '任务执行异常';
  } finally {
    endManualJob();
    task.finishedAt = Date.now();
    trimFinishedTasks();
  }
}

function pumpTaskQueue() {
  if (queueWorkerRunning) return;
  queueWorkerRunning = true;
  (async () => {
    try {
      while (true) {
        const task = taskList.find((t) => t.status === 'queued');
        if (!task) break;
        // 与旧的同步手动接口、扫描、自动整理互斥：忙时稍后重试，排队任务保持 queued
        if (manualJob.active || scan.running || automation.running || automation.resolving) {
          if (!queueRetryTimer) queueRetryTimer = setTimeout(() => { queueRetryTimer = null; pumpTaskQueue(); }, 2000);
          break;
        }
        await runOneTask(task);
      }
    } finally {
      queueWorkerRunning = false;
    }
  })();
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks).toString('utf8');
  return data ? JSON.parse(data) : {};
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return ['127.0.0.1', 'localhost', '::1'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) return json(res, 403, { error: '拒绝跨站请求' });
  try {
    if (p === '/api/status' && method === 'GET') {
      const cfg = auth.store.getConfig();
      const { mock } = (() => {
        try {
          return getClient();
        } catch (e) {
          return { mock: process.env.MOCK === '1' };
        }
      })();
      return json(res, 200, {
        mock,
        version: APP_VERSION,
        appKeySet: !!(cfg.appKey && cfg.appSecret),
        redirectUri: cfg.redirectUri,
        token: auth.publicTokenInfo(auth.store.getToken()),
        snapshot: snapshot ? { scannedAt: snapshot.scannedAt, files: snapshot.files.length, dirs: snapshot.dirs.length, mock: snapshot.mock } : null,
        scan: { running: scan.running, done: scan.done, files: scan.files, dirs: scan.dirs, errors: scan.errors.length, pending: scan.pending, throttled: scan.throttled, startedAt: scan.startedAt, hasProgress: fs.existsSync(PROGRESS_FILE) },
        manualBusy: manualJob.active || hasActiveQueueTasks(),
        tasks: taskCounts(),
        manualJob: manualJob.active ? { title: manualJob.title, total: manualJob.total, done: manualJob.done, ok: manualJob.ok, startedAt: manualJob.startedAt } : null,
        dataDir: auth.DATA_DIR,
        llm: publicLlmConfig(cfg.llm),
        automation: { status: automation.state.status, running: automation.running, pending: automation.pending.filter((p) => p.status === 'open').length },
      });
    }

    if (p === '/api/config' && method === 'POST') {
      const body = await readBody(req);
      const cfg = auth.store.getConfig();
      const patch = {};
      if (typeof body.appKey === 'string') patch.appKey = body.appKey.trim();
      if (typeof body.appSecret === 'string') patch.appSecret = body.appSecret.trim();
      if (typeof body.redirectUri === 'string' && /^https?:\/\//.test(body.redirectUri)) patch.redirectUri = body.redirectUri.trim();
      // 忽略 body.mock：演示模式不可通过配置接口开启，避免误触导致对虚拟数据操作
      if (body.llm && typeof body.llm === 'object') {
        if (body.llm.baseUrl !== undefined && !validBaseUrl(body.llm.baseUrl)) return json(res, 400, { error: '模型服务地址只允许 HTTPS 或本机 Ollama 地址' });
        patch.llm = mergeLlmConfig(cfg.llm, body.llm);
      }
      auth.store.saveConfig(patch);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/auth/start' && method === 'POST') {
      const cfg = auth.store.getConfig();
      if (!cfg.appKey || !cfg.appSecret) return json(res, 400, { error: '请先填写 AppKey 和 SecretKey' });
      if (pendingAuth) pendingAuth.close && pendingAuth.close();
      pendingAuth = await auth.listenForCallback(cfg);
      if (!pendingAuth.manual) auth.openBrowser(pendingAuth.authorizeUrl);
      return json(res, 200, { authorizeUrl: pendingAuth.authorizeUrl, manual: pendingAuth.manual, redirectUri: cfg.redirectUri });
    }

    if (p === '/api/auth/wait' && method === 'GET') {
      if (!pendingAuth) return json(res, 400, { error: '请先发起授权' });
      const outcome = await pendingAuth.wait();
      if (outcome.error) return json(res, 400, { error: outcome.error });
      const cfg = auth.store.getConfig();
      const tk = await auth.exchangeCode(cfg, outcome.code);
      if (tk.errno !== 0 || !tk.access_token) return json(res, 400, { error: `换取令牌失败（errno ${tk.errno}）` });
      auth.store.saveToken({
        accessToken: tk.access_token,
        refreshToken: tk.refresh_token,
        expiresAt: Date.now() + (tk.expires_in || 2592000) * 1000,
        scope: tk.scope,
        authorizedPaths: tk.authorized_paths || [],
      });
      mockClient = null;
      resetSnapshot();
      return json(res, 200, { ok: true, token: auth.publicTokenInfo(auth.store.getToken()) });
    }

    if (p === '/api/auth/code' && method === 'POST') {
      const { code } = await readBody(req);
      if (!code) return json(res, 400, { error: '缺少授权码' });
      const cfg = auth.store.getConfig();
      const tk = await auth.exchangeCode(cfg, String(code).trim());
      if (tk.errno !== 0 || !tk.access_token) return json(res, 400, { error: `换取令牌失败（errno ${tk.errno}）` });
      auth.store.saveToken({
        accessToken: tk.access_token,
        refreshToken: tk.refresh_token,
        expiresAt: Date.now() + (tk.expires_in || 2592000) * 1000,
        scope: tk.scope,
        authorizedPaths: tk.authorized_paths || [],
      });
      mockClient = null;
      auth.store.saveConfig({ mock: false }); // 授权成功后自动切换到真实网盘
      resetSnapshot();
      return json(res, 200, { ok: true, token: auth.publicTokenInfo(auth.store.getToken()) });
    }

    if (p === '/api/auth/logout' && method === 'POST') {
      auth.store.clearToken();
      resetSnapshot();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/quota' && method === 'GET') {
      const { client, mock } = getClient();
      const q = await client.quota();
      return json(res, 200, { total: q.total, used: q.used, free: q.free, mock });
    }

    if (p === '/api/scan' && method === 'POST') {
      const { root = '/', resume = true } = await readBody(req);
      if (scan.running) return json(res, 409, { error: '扫描正在进行中' });
      if (manualJob.active || hasActiveQueueTasks()) return json(res, 409, { error: '批量整理任务正在排队或执行中，请等待完成后再扫描' });
      if (automation.running || automation.resolving) return json(res, 409, { error: '自动整理正在进行中，请等待整理结束后再扫描' });
      scanAll(root, { resume: !!resume }).catch((e) => scan.errors.push({ path: root, message: e.message }));
      return json(res, 200, { started: true });
    }

    if (p === '/api/scan/cancel' && method === 'POST') {
      scan.cancel = true;
      return json(res, 200, { ok: true });
    }

    if (p === '/api/tree' && method === 'GET') {
      const dir = url.searchParams.get('path') || '/';
      const limitRaw = url.searchParams.get('limit');
      const opts = {
        sort: url.searchParams.get('sort') || 'name',
        dir: url.searchParams.get('dir') === '-1' ? -1 : 1,
        q: url.searchParams.get('q') || '',
        offset: Number(url.searchParams.get('offset')) || 0,
        limit: limitRaw ? Math.max(1, Math.min(2000, Number(limitRaw) || 200)) : 0,
      };
      const page = childrenOf(dir, opts);
      if (page === null) return json(res, 400, { error: '还没有扫描数据，请先扫描' });
      if (!limitRaw) return json(res, 200, { path: dir, entries: page.entries, mock: snapshot.mock });
      return json(res, 200, { path: dir, entries: page.entries, total: page.total, offset: page.offset, limit: page.limit, hasMore: page.hasMore, mock: snapshot.mock });
    }

    if (p === '/api/analysis' && method === 'GET') return json(res, 200, analyze(url.searchParams.get('details') === '1', url.searchParams.get('writable') === '1'));

    if (p === '/api/files' && method === 'GET') {
      if (!snapshot) return json(res, 400, { error: '还没有扫描数据，请先扫描' });
      const parent = validatePath(url.searchParams.get('parent') || '/');
      const recursive = url.searchParams.get('recursive') === '1';
      const base = parent === '/' ? '/' : parent + '/';
      const files = snapshot.files
        .filter((f) => (parent === '/' ? true : recursive ? f.path.startsWith(base) : f.parent === parent))
        .map((f) => ({ fs_id: f.fs_id, path: f.path, name: f.name, parent: f.parent, size: f.size, category: f.category, label: f.label || classify(f.category, f.name), mtime: f.mtime, ctime: f.ctime, md5: f.md5 }))
        .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
      return json(res, 200, { files, mock: snapshot.mock });
    }

    if (p === '/api/search' && method === 'GET') {
      const key = (url.searchParams.get('key') || '').trim();
      if (!key) return json(res, 400, { error: '请输入搜索关键词' });
      const dir = url.searchParams.get('dir') || '/';
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const { client } = getClient();
      const r = await client.search(key, { dir, page, num: 200 });
      const list = r.list.map((f) => ({ ...f, label: f.label || classify(f.category, f.name) }));
      return json(res, 200, { key, list, hasMore: r.hasMore, mock: !!client.isMock });
    }

    if (p === '/api/automation' && method === 'GET') return json(res, 200, automation.publicState());

    if (p === '/api/automation/plan' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, await automation.createPlan(body));
    }
    if (p === '/api/automation/plan/answer' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, await automation.answerPlan(body));
    }
    if (p === '/api/automation/plan/update' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, automation.updatePlan(body));
    }
    if (p === '/api/automation/plan/confirm' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, automation.confirmPlan(body));
    }
    if (p === '/api/automation/plan/discard' && method === 'POST') return json(res, 200, automation.discardPlan());
    if (p === '/api/automation/preview' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, await automation.previewPlan(body));
    }
    if (p === '/api/automation/template/save' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, automation.saveTemplate(body));
    }
    if (p === '/api/automation/template/delete' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, automation.deleteTemplate(body));
    }
    if (p === '/api/automation/templates/export' && method === 'GET') return json(res, 200, automation.exportTemplates());
    if (p === '/api/automation/templates/import' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, automation.importTemplates(body));
    }
    if (p === '/api/automation/start' && method === 'POST') {
      if (manualJob.active || hasActiveQueueTasks()) return json(res, 409, { error: '手动批量任务正在排队或执行中，请等待完成后再启动自动整理' });
      const body = await readBody(req);
      return json(res, 200, automation.start(body));
    }
    if (p === '/api/automation/pause' && method === 'POST') return json(res, 200, automation.pause());
    if (p === '/api/automation/cancel' && method === 'POST') return json(res, 200, automation.cancel());
    if (p === '/api/automation/resolve' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, await automation.resolvePending(body));
    }
    if (p === '/api/automation/logs' && method === 'GET') return json(res, 200, { logs: automation.logs(Number(url.searchParams.get('limit')) || 200) });

    if (p === '/api/llm/test' && method === 'POST') {
      const body = await readBody(req);
      const cfg = mergeLlmConfig(auth.store.getConfig().llm, body.llm || {});
      if (!validBaseUrl(cfg.baseUrl)) return json(res, 400, { error: '模型服务地址只允许 HTTPS 或本机 Ollama 地址' });
      const client = new LlmClient({ ...cfg, enabled: true });
      try {
        const result = await client.requestJson({ system: '只返回 JSON 对象。', user: JSON.stringify({ task: 'connection_test', output: { ok: true } }), retries: 0 });
        return json(res, 200, { ok: true, provider: cfg.provider, model: cfg.model, result });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/tasks' && method === 'GET') {
      return json(res, 200, { tasks: sortedPublicTasks(), ...taskCounts() });
    }
    if (p === '/api/tasks' && method === 'POST') {
      const body = await readBody(req);
      let t;
      if (body.type === 'undo') {
        if (!body.batchId) return json(res, 400, { error: '缺少批次 ID' });
        t = enqueueUndoTask(String(body.batchId));
      } else {
        const ops = Array.isArray(body.ops) ? body.ops : [];
        if (!ops.length) return json(res, 400, { error: '没有可执行的操作' });
        t = enqueueExecuteTask({ title: body.title || '整理', ops, allowTopLevel: !!body.allowTopLevel });
      }
      return json(res, 202, { taskId: t.id, task: publicTask(t) });
    }
    if (p.startsWith('/api/tasks/') && method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/tasks/'.length));
      const t = taskList.find((x) => x.id === id);
      if (!t) return json(res, 404, { error: '任务不存在或记录已过期' });
      return json(res, 200, taskDetail(t));
    }
    if (p.startsWith('/api/tasks/') && p.endsWith('/cancel') && method === 'POST') {
      const id = decodeURIComponent(p.slice('/api/tasks/'.length, -'/cancel'.length));
      const t = taskList.find((x) => x.id === id);
      if (!t) return json(res, 404, { error: '任务不存在' });
      if (t.status === 'queued') {
        t.status = 'cancelled'; t.finishedAt = Date.now();
      } else if (t.status === 'running') {
        t.stopRequested = true;
      } else {
        return json(res, 400, { error: '任务已结束，无法取消' });
      }
      return json(res, 200, { ok: true, task: publicTask(t) });
    }
    if (p.startsWith('/api/tasks/') && p.endsWith('/retry') && method === 'POST') {
      const id = decodeURIComponent(p.slice('/api/tasks/'.length, -'/retry'.length));
      const t = taskList.find((x) => x.id === id);
      if (!t) return json(res, 404, { error: '任务不存在或记录已过期' });
      if (t.kind !== 'execute' || !t.result || !t.result.failed || t.status === 'queued' || t.status === 'running') {
        return json(res, 400, { error: '该任务没有可重试的失败项或仍在执行中' });
      }
      const failedOps = (t.result.results || []).filter((r) => !r.ok && r.op).map((r) => r.op);
      if (!failedOps.length) return json(res, 400, { error: '没有可重试的失败项' });
      const nt = enqueueExecuteTask({ title: `${t.title} · 重试 ${failedOps.length} 项`, ops: failedOps, allowTopLevel: !!t.allowTopLevel });
      return json(res, 202, { taskId: nt.id, task: publicTask(nt) });
    }

    if (p === '/api/execute' && method === 'POST') {
      const body = await readBody(req);
      const ops = Array.isArray(body.ops) ? body.ops : [];
      if (!ops.length) return json(res, 400, { error: '没有可执行的操作' });
      beginManualJob(body.title || '整理', ops.length);
      try {
        const result = await execute(ops, { allowTopLevel: !!body.allowTopLevel, title: body.title || '整理', job: manualJob });
        return json(res, 200, result);
      } finally { endManualJob(); }
    }

    if (p === '/api/history' && method === 'GET') return json(res, 200, { batches: journal.list() });

    if (p === '/api/logs/export' && method === 'GET') {
      const logDir = path.join(auth.DATA_DIR, 'logs');
      let names = [];
      try { names = fs.readdirSync(logDir).filter((n) => /^(automation|execute)-.*\.jsonl$/.test(n)).sort().reverse(); } catch {}
      const chunks = []; let budget = 4 * 1024 * 1024; const used = [];
      for (const n of names) {
        if (budget <= 0) break;
        try {
          const txt = fs.readFileSync(path.join(logDir, n), 'utf8');
          const slice = txt.length > budget ? txt.slice(txt.length - budget) : txt;
          chunks.unshift(slice); budget -= slice.length; used.unshift(n);
        } catch {}
      }
      return json(res, 200, { content: chunks.join(''), files: used.reverse(), truncated: budget <= 0 });
    }

    if (p === '/api/undo' && method === 'POST') {
      const body = await readBody(req);
      const batch = journal.get(body.batchId);
      if (!batch) return json(res, 404, { error: '找不到该批次' });
      if (batch.undone) return json(res, 400, { error: '该批次已撤销' });
      const { reverse, mkdirs, skipped } = buildReverseOps(batch);
      if (!reverse.length && !mkdirs.length) return json(res, 400, { error: '该批次没有可通过接口撤销的操作（删除的文件请在百度网盘回收站恢复）', skipped });
      // 先还原移动/改名，再按更新后的快照删除已清空的目录
      beginManualJob('撤销操作', reverse.length + mkdirs.length);
      try {
        const result = reverse.length ? await execute(reverse, { allowTopLevel: true, record: false, job: manualJob }) : { ok: 0, failed: 0, results: [] };
        for (const dir of mkdirs) {
          const hasChild = snapshot && (snapshot.files.some((f) => f.parent === dir) || snapshot.dirs.some((d) => d.parent === dir));
          if (hasChild) { skipped.push({ op: { type: 'mkdir', path: dir }, reason: '目录非空，保留' }); manualJob.done += 1; continue; }
          const r = await execute([{ type: 'delete', path: dir, isdir: true }], { allowTopLevel: true, record: false, job: manualJob });
          result.ok += r.ok; result.failed += r.failed; result.results.push(...r.results);
        }
        journal.markUndone(batch.id);
        return json(res, 200, { ...result, skipped, batchId: batch.id });
      } finally { endManualJob(); }
    }

    json(res, 404, { error: '接口不存在' });
  } catch (e) {
    const status = e.status || (e instanceof BaiduApiError ? 502 : 400);
    json(res, status, { error: e.message, errno: e.errno, needAuth: !!e.needAuth });
  }
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url.pathname);
    }
  });
}

function startServer({ port = 0 } = {}) {
  loadSnapshot();
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://127.0.0.1:${actual}` });
    });
  });
}

function isBusy() {
  return !!(manualJob.active || hasActiveQueueTasks() || scan.running || automation.running || automation.resolving);
}

module.exports = { startServer, createServer, isBusy, execute, serializeSnapshot, readBody };

if (require.main === module) {
  const wantElectron = process.argv.includes('--electron') || process.env.ELECTRON === '1';
  const fixedPort = Number(process.env.PORT) || 0;
  startServer({ port: fixedPort }).then(({ url }) => {
    if (wantElectron) {
      const mainJs = path.join(__dirname, '..', 'electron', 'main.js');
      let child;
      try {
        const bin = require('electron'); // 在 Node 环境下导出的是可执行文件路径
        if (typeof bin !== 'string') throw new Error('no path');
        child = spawn(bin, [mainJs, `--url=${url}`], { stdio: 'inherit' });
      } catch {
        const cli = path.join(__dirname, '..', 'node_modules', 'electron', 'cli.js');
        if (!fs.existsSync(cli)) {
          console.error('未找到 Electron，请先运行 npm install。也可以用 npm start 在浏览器中使用。');
          process.exit(1);
        }
        child = spawn(process.execPath, [cli, mainJs, `--url=${url}`], { stdio: 'inherit' });
      }
      child.on('exit', (code) => process.exit(code || 0));
    } else {
      const { exec } = require('node:child_process');
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
      exec(`${cmd} "${url}"`, () => {});
      console.log(`网盘整理工具已启动：${url}`);
    }
  });
}
