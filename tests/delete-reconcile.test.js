'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NETDISK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-reconcile-'));
process.env.MOCK = '1';
process.env.NETDISK_RETRY_BASE_MS = '10';

const { execute, startServer } = require('../server/index');
const { MockClient } = require('../server/mock');
const { BaiduApiError } = require('../server/baidu');

const gw504 = () => new BaiduApiError('网盘服务器繁忙或响应超时（HTTP 504）', 504, {});

async function waitFor(fn, timeoutMs = 15000, msg = 'waitFor 超时') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(msg);
}

test('网关 504：首次同步调用返回 504，重试自动切 asyncMode=2 并执行成功', async () => {
  const origFm = MockClient.prototype.filemanager;
  const modes = [];
  MockClient.prototype.filemanager = async function (opera, filelist, opts = {}) {
    modes.push(opts.asyncMode || 1);
    if (modes.length === 1) throw gw504();
    return origFm.call(this, opera, filelist, opts);
  };
  try {
    const paths = ['/重试目录/a1.mp4', '/重试目录/a2.mp4', '/重试目录/a3.mp4'];
    const r = await execute(paths.map((p) => ({ type: 'delete', path: p })), { allowTopLevel: true, record: false, title: '504 重试测试' });
    assert.equal(r.ok, 3);
    assert.equal(r.failed, 0);
    assert.equal(modes[0], 1, '首次默认自适应模式');
    assert.ok(modes.slice(1).every((m) => m === 2), '网关 504 后的重试必须切强制异步 asyncMode=2，避免再次撞同步网关超时');
  } finally { MockClient.prototype.filemanager = origFm; }
});

test('网关持续 504 但网盘后台实际已删除：存在性核实判为成功，不误报失败', async () => {
  const parent = '/漫画测试/卷01';
  const files = new Map();
  for (let i = 0; i < 50; i++) {
    const p = `${parent}/f${String(i).padStart(2, '0')}.pdf`;
    files.set(p, { path: p, name: `f${i}.pdf`, isdir: false, size: 100 });
  }
  const origFm = MockClient.prototype.filemanager;
  const origListAll = MockClient.prototype.listAll;
  MockClient.prototype.filemanager = async function (opera, filelist, opts = {}) {
    // 模拟用户实测场景：HTTP 504 抛出，但百度后台实际把这一批 50 个文件全部删掉了
    for (const p of filelist) files.delete(p);
    throw gw504();
  };
  MockClient.prototype.listAll = async function (dir) {
    return [...files.values()].filter((e) => e.path.slice(0, e.path.lastIndexOf('/')) === dir);
  };
  try {
    const r = await execute([...files.keys()].map((p) => ({ type: 'delete', path: p, isdir: false })), { allowTopLevel: true, record: false, title: '504 假失败核实' });
    assert.equal(r.ok, 50);
    assert.equal(r.failed, 0);
    assert.equal(r.verified, 50, '50 个已实际删除但报 504 的文件应被核实为成功');
    assert.ok(r.results.every((x) => x.ok && x.message === ''));
  } finally { MockClient.prototype.filemanager = origFm; MockClient.prototype.listAll = origListAll; }
});

test('网关持续 504 但文件确实没删掉：重删后仍返回真实永久错误，绝不把未删文件掩盖成成功', async () => {
  const parent = '/漫画测试/卷02';
  const files = new Map([
    [`${parent}/gone.mp4`, { path: `${parent}/gone.mp4`, name: 'gone.mp4', isdir: false }],
    [`${parent}/locked.mp4`, { path: `${parent}/locked.mp4`, name: 'locked.mp4', isdir: false }],
  ]);
  const origFm = MockClient.prototype.filemanager;
  const origListAll = MockClient.prototype.listAll;
  let calls = 0;
  MockClient.prototype.filemanager = async function (opera, filelist, opts = {}) {
    calls++;
    if (calls === 1) {
      // 第一次虽然报 504，但 gone.mp4 实际已删；locked.mp4 未删
      files.delete(`${parent}/gone.mp4`);
      throw gw504();
    }
    // 后续强制异步重删：locked.mp4 返回真实永久错误 -7（无权访问）
    return { info: filelist.map((p) => ({ path: p, errno: p.endsWith('locked.mp4') ? -7 : -9 })), taskid: null };
  };
  MockClient.prototype.listAll = async function (dir) {
    return [...files.values()].filter((e) => e.path.slice(0, e.path.lastIndexOf('/')) === dir);
  };
  try {
    const r = await execute([...files.keys()].map((p) => ({ type: 'delete', path: p })), { allowTopLevel: true, record: false, title: '真实失败不掩盖' });
    assert.equal(r.ok, 1);
    assert.equal(r.failed, 1);
    const failed = r.results.find((x) => !x.ok);
    assert.equal(failed.op.path, `${parent}/locked.mp4`);
    assert.equal(failed.errno, -7);
    assert.ok(!/504/.test(failed.message), '最终仍失败的项展示核实后的真实错误原因，而不是过期的 504');
  } finally { MockClient.prototype.filemanager = origFm; MockClient.prototype.listAll = origListAll; }
});

test('任务接口支持只把失败项重新入队重试（POST /api/tasks/:id/retry）', async () => {
  const origFm = MockClient.prototype.filemanager;
  const origListAll = MockClient.prototype.listAll;
  const existing = new Set(['/rt/a.pdf', '/rt/b.pdf']);
  let failOnce = true;
  MockClient.prototype.filemanager = async function (opera, filelist) {
    if (failOnce && opera === 'delete' && filelist.includes('/rt/b.pdf')) {
      return { info: filelist.map((p) => ({ path: p, errno: p === '/rt/b.pdf' ? -7 : 0 })), taskid: null };
    }
    for (const p of filelist) existing.delete(p);
    return { info: filelist.map((p) => ({ path: p, errno: 0 })), taskid: null };
  };
  MockClient.prototype.listAll = async function (dir) {
    return [...existing].filter((p) => p.slice(0, p.lastIndexOf('/')) === dir).map((p) => ({ path: p, name: p.split('/').pop() }));
  };
  const s = await startServer({ port: 0 });
  try {
    const post = await fetch(`${s.url}/api/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '重试演示删除', ops: [{ type: 'delete', path: '/rt/a.pdf' }, { type: 'delete', path: '/rt/b.pdf' }] }),
    });
    assert.equal(post.status, 202);
    const { taskId } = await post.json();
    await waitFor(async () => {
      const d = await (await fetch(`${s.url}/api/tasks/${taskId}`)).json();
      return d.task && d.task.status === 'done';
    });
    const done = await (await fetch(`${s.url}/api/tasks/${taskId}`)).json();
    assert.equal(done.task.failed, 1);
    assert.equal(done.task.canRetry, true);
    failOnce = false;

    const rp = await fetch(`${s.url}/api/tasks/${taskId}/retry`, { method: 'POST' });
    assert.equal(rp.status, 202);
    const rBody = await rp.json();
    assert.equal(rBody.task.total, 1, '重试任务只包含那 1 个失败项，不重复处理已成功的项');
    await waitFor(async () => {
      const d = await (await fetch(`${s.url}/api/tasks/${rBody.taskId}`)).json();
      return d.task && d.task.status === 'done';
    });
    const rDone = await (await fetch(`${s.url}/api/tasks/${rBody.taskId}`)).json();
    assert.equal(rDone.task.ok, 1);
    assert.equal(rDone.task.failed, 0);
    assert.equal(rDone.task.canRetry, false);
  } finally {
    MockClient.prototype.filemanager = origFm;
    MockClient.prototype.listAll = origListAll;
    s.server.close();
  }
});
