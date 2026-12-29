'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NETDISK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-fm-'));
process.env.MOCK = '1';

const { BaiduClient, BaiduApiError, isRetryableErrno } = require('../server/baidu');
const { MockClient } = require('../server/mock');
const { execute } = require('../server/index');
const { AutomationEngine } = require('../server/automation');

test('异步任务轮询使用 /share/taskquery 并正确解析部分失败（list 只含失败项）', async () => {
  const c = new BaiduClient('tok');
  c.taskPollMs = 0;
  const calledPaths = [];
  c._call = async (p, opts) => {
    calledPaths.push({ p, opts });
    if (p === '/rest/2.0/xpan/file') return { errno: 0, info: [], taskid: 98765 };
    if (p === '/share/taskquery') {
      return { errno: 0, status: 'failed', task_errno: 4, list: [{ error_code: -9, from: '/a/b.pdf', to: '/x/b.pdf' }] };
    }
    throw new Error('unexpected path ' + p);
  };
  const fl = [{ path: '/a/b.pdf', dest: '/x' }, { path: '/a/ok1.pdf', dest: '/x' }, { path: '/a/ok2.pdf', dest: '/x' }];
  const r = await c.filemanager('move', fl);
  assert.equal(calledPaths.some((x) => x.opts && x.opts.query && x.opts.query.method === 'taskquery'), false, '不能调用已失效的 xpan method=taskquery');
  assert.deepEqual(r.info.map((x) => x.errno), [-9, 0, 0], 'list 里的失败项报错，未列出的项实际已成功');
  assert.deepEqual(r.info.map((x) => x.path), ['/a/b.pdf', '/a/ok1.pdf', '/a/ok2.pdf']);
});

test('异步任务 taskquery 查询偶发异常（频控/网络/网关 504）不放弃，继续轮询到 success', async () => {
  const c = new BaiduClient('tok');
  c.taskPollMs = 0;
  let polls = 0;
  c._call = async (p) => {
    if (p === '/rest/2.0/xpan/file') return { errno: 0, info: [], taskid: 123 };
    polls++;
    if (polls === 1) throw new BaiduApiError('频控', 31034, {});
    if (polls === 2) throw new Error('network blip');
    if (polls === 3) throw new BaiduApiError('网盘服务器繁忙或响应超时（HTTP 504）', 504, {});
    // 真实 delete 成功任务 list 元素为 { path, fs_id, ... }（无 from 字段），total 为成功条数
    return { errno: 0, status: 'success', list: [{ path: '/f1', fs_id: 1 }], total: 1 };
  };
  const r = await c.filemanager('delete', ['/f1']);
  assert.equal(polls, 4);
  assert.deepEqual(r.info, [{ errno: 0, path: '/f1' }]);
});

test('真实异步 delete 协议：即使全失败也 status=success，list 用 path 列成功项且最多 5 条、total 为成功数', async () => {
  const c = new BaiduClient('tok');
  c.taskPollMs = 0;
  let scenario = 1;
  c._call = async (p) => {
    if (p === '/rest/2.0/xpan/file') return { errno: 0, info: [], taskid: 456 };
    if (scenario === 1) return { errno: 0, status: 'success', task_errno: 0, list: [], total: 0 };
    // 8 个请求只成功 5 个：total=5，list 恰好 5 条带 path
    return { errno: 0, status: 'success', task_errno: 0, total: 5, list: ['/d0', '/d1', '/d2', '/d3', '/d4'].map((p, i) => ({ path: p, fs_id: i + 1 })) };
  };
  const allGone = await c.filemanager('delete', ['/nope1', '/nope2']);
  assert.deepEqual(allGone.info.map((x) => x.errno), [-1001, -1001], '全部未删成功时不能误报全 0 成功，交上层存在性核实');

  scenario = 2;
  const eight = Array.from({ length: 8 }, (_, i) => `/d${i}`);
  const partial = await c.filemanager('delete', eight);
  assert.deepEqual(partial.info.map((x) => x.errno), [0, 0, 0, 0, 0, -1001, -1001, -1001], 'list 截断时未列出的项标未确认，不能盲目判成功或判失败');

  // 混合 move 重命名不受 delete 分支影响：status=failed 时按 from/error_code 映射失败项
  c._call = async (p) => {
    if (p === '/rest/2.0/xpan/file') return { errno: 0, info: [], taskid: 789 };
    return { errno: 0, status: 'failed', task_errno: 4, list: [{ error_code: -9, from: '/a/missing', to: '/b/missing' }] };
  };
  const mv = await c.filemanager('move', [{ path: '/a/ok', dest: '/b' }, { path: '/a/missing', dest: '/b' }]);
  assert.deepEqual(mv.info.map((x) => x.errno), [0, -9]);
});

test('HTTP 504 非 JSON 网关响应给出友好错误文案且被判定为可重试', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 504, text: async () => '<html><head><title>504 Gateway Time-out</title></head><body>nginx</body></html>' });
  try {
    const c = new BaiduClient('tok');
    c.gap = 0;
    await assert.rejects(
      () => c._request('/rest/2.0/xpan/file', {}),
      (e) => e instanceof BaiduApiError && e.errno === 504 && /响应超时/.test(e.message) && !/非 JSON/.test(e.message),
    );
  } finally { globalThis.fetch = origFetch; }
  assert.equal(isRetryableErrno(504), true);
  assert.equal(isRetryableErrno(502), true);
  assert.equal(isRetryableErrno(503), true);
});

test('同步响应带 errno:12 + newno + info 时不整批抛错，按 info 逐项返回', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 200,
    text: async () => JSON.stringify({
      errno: 12, newno: -9,
      info: [{ errno: -7, path: '/d/a.pdf' }, { errno: 0, path: '/d/b.pdf' }],
    }),
  });
  try {
    const c = new BaiduClient('tok');
    const r = await c.filemanager('delete', ['/d/a.pdf', '/d/b.pdf']);
    assert.deepEqual(r.info.map((x) => x.errno), [-7, 0], '不能因顶层 errno=12 把整批当限流失败');
  } finally { globalThis.fetch = origFetch; }
});

test('111 任务冲突不触发刷新令牌；20016 令牌过期才刷新', async () => {
  const c = new BaiduClient('tok');
  let refreshCount = 0;
  c.onTokenExpired = async () => { refreshCount++; };
  let n = 0;
  c._request = async () => { n++; throw new BaiduApiError('任务冲突', 111, {}); };
  await assert.rejects(() => c._call('/rest/2.0/xpan/file', {}), (e) => e.errno === 111);
  assert.equal(refreshCount, 0, '111 是异步任务冲突，不是令牌失效');

  n = 0;
  c._request = async () => { n++; if (n === 1) throw new BaiduApiError('过期', 20016, {}); return { errno: 0 }; };
  const res = await c._call('/rest/2.0/xpan/file', {});
  assert.equal(refreshCount, 1);
  assert.equal(res.errno, 0);
});

test('execute 单项级频控（31034）只重试失败子集，成功项 message 为空，失败写日志', async () => {
  const orig = MockClient.prototype.filemanager;
  const seenLists = [];
  MockClient.prototype.filemanager = async function (opera, filelist) {
    seenLists.push(filelist.slice());
    return {
      info: filelist.map((p) => ({ path: p, errno: p === '/d/f003.pdf' && seenLists.length === 1 ? 31034 : p === '/d/f005.pdf' ? -7 : 0 })),
      taskid: null,
    };
  };
  try {
    const fl = Array.from({ length: 6 }, (_, i) => ({ type: 'delete', path: `/d/f${String(i).padStart(3, '0')}.pdf` }));
    const r = await execute(fl, { allowTopLevel: true, title: '回归删除测试', record: false });
    assert.equal(r.ok, 5);
    assert.equal(r.failed, 1);
    assert.deepEqual(seenLists[1], ['/d/f003.pdf'], '第二次调用只应重试瞬时失败的 f003，不含已成功项和永久性失败的 f005');
    for (const x of r.results.filter((x) => x.ok)) assert.equal(x.message, '', '成功项不得带会被前端误判的 message');
    const dir = path.join(process.env.NETDISK_DATA_DIR, 'logs');
    const logFiles = fs.readdirSync(dir).filter((n) => n.startsWith('execute-'));
    assert.ok(logFiles.length >= 1, '应生成 execute 日志文件');
    const lastLine = fs.readFileSync(path.join(dir, logFiles[0]), 'utf8').trim().split('\n').pop();
    const rec = JSON.parse(lastLine);
    assert.equal(rec.failed, 1);
    assert.equal(rec.failures[0].errno, -7);
  } finally { MockClient.prototype.filemanager = orig; }
});

test('_applyBatch 单项级瞬时错误重试后成功，不记失败；_restore 检查 info[0].errno', async () => {
  const client = new MockClient();
  client._dir('/');
  client._dir('/隔离');
  client._file('/隔离/f1.pdf', 100, 4, 'a', 1000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-ab-'));
  const engine = new AutomationEngine({ getClient: () => ({ client, mock: true }), dataDir });
  engine.state = { status: 'running', counts: {}, runId: 't', failures: [] };
  let calls = 0;
  client.filemanager = async (opera, list) => {
    calls++;
    if (opera === 'rename') return { info: list.map(() => ({ errno: calls === 1 ? 31034 : 0 })), taskid: null };
    // restore move：模拟接口 HTTP 200 但单项 errno=-9
    return { info: [{ errno: -9, path: list[0].path }], taskid: null };
  };
  const items = [{ path: '/d/a.pdf', payload: { path: '/d/a.pdf', newname: 'a2.pdf' } }];
  const r = await engine._applyBatch(client, 'rename', items, '重命名');
  assert.equal(r.ok, 1);
  assert.equal(r.failed, 0);
  assert.equal((engine.state.failures || []).length, 0);

  const f = { quarantine: '/隔离/f1.pdf', originalPath: '/原目录/f1.pdf', path: '/隔离/f1.pdf', name: 'f1.pdf' };
  await engine._restore(client, [f]);
  assert.equal(f.quarantine, '/隔离/f1.pdf', 'info[0].errno 非 0 时不能当作还原成功');
  assert.ok(engine.state.failures.some((x) => /还原失败/.test(x.message)));
});

test('删除幂等：逐项返回 -9（文件已不存在）视为成功，不进入重试和失败统计', async () => {
  const orig = MockClient.prototype.filemanager;
  const calls = [];
  MockClient.prototype.filemanager = async function (opera, filelist) {
    calls.push(filelist.slice());
    return { info: filelist.map((p) => ({ path: p, errno: p === '/gone.pdf' ? -9 : 0 })), taskid: null };
  };
  try {
    const r = await execute([{ type: 'delete', path: '/gone.pdf' }, { type: 'delete', path: '/exists.pdf' }], { allowTopLevel: true, record: false });
    assert.equal(r.ok, 2);
    assert.equal(r.failed, 0);
    assert.equal(calls.length, 1, '-9 是幂等成功，不应重试');
  } finally { MockClient.prototype.filemanager = orig; }
});
