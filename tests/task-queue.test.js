'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-task-queue-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';

const serverModule = require('../server/index');
const { MockClient } = require('../server/mock');

async function waitFor(fn, timeoutMs = 15000, msg = 'waitFor 超时') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(msg);
}

test('任务队列：立即返回 202、FIFO 串行执行、排队取消不碰网盘、停止后续批次保留已完成结果', async () => {
  const s = await serverModule.startServer({ port: 0 });
  const origFm = MockClient.prototype.filemanager;
  let activeCalls = 0, maxConcurrent = 0;
  const receivedPaths = [];
  MockClient.prototype.filemanager = async function (opera, filelist) {
    activeCalls++;
    maxConcurrent = Math.max(maxConcurrent, activeCalls);
    try {
      await new Promise((r) => setTimeout(r, 220));
      for (const item of filelist) receivedPaths.push(typeof item === 'string' ? item : item.path);
      return origFm.call(this, opera, filelist);
    } finally {
      activeCalls--;
    }
  };

  try {
    // 准备快照
    await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await waitFor(async () => !(await (await fetch(s.url + '/api/status')).json()).scan.running, 15000, '扫描超时');

    // 入队任务 A（前 5 个文件移动）与任务 B（另一个移动）
    // 使用快照中真实存在的文件，方便验证快照与撤销
    const tree = await (await fetch(s.url + '/api/tree?path=/&limit=50')).json();
    const rootFiles = tree.entries.filter((e) => !e.isdir).slice(0, 12);
    assert.ok(rootFiles.length >= 10, '根目录有足够测试文件');
    const moveA = rootFiles.slice(0, 5).map((e) => ({ type: 'move', path: e.path, dest: '/下载' }));
    const moveB = rootFiles.slice(5, 7).map((e) => ({ type: 'move', path: e.path, dest: '/下载' }));
    const moveCancel = rootFiles.slice(7, 9).map((e) => ({ type: 'move', path: e.path, dest: '/下载' }));

    const t0 = Date.now();
    const postA = await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '批次A', ops: moveA }) });
    assert.equal(postA.status, 202, '入队应立即返回 202');
    const idA = (await postA.json()).taskId;

    const postB = await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '批次B', ops: moveB }) });
    assert.equal(postB.status, 202, '有任务在执行时仍可入队，不返回 409');
    const idB = (await postB.json()).taskId;

    const postC = await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '将被取消的批次C', ops: moveCancel }) });
    const idC = (await postC.json()).taskId;
    assert.ok(Date.now() - t0 < 1500, '三次入队耗时短，未阻塞等待网盘完成');

    // 取消排队中的任务 C
    const cancelC = await fetch(`${s.url}/api/tasks/${idC}/cancel`, { method: 'POST' });
    assert.equal(cancelC.status, 200);
    assert.equal((await cancelC.json()).task.status, 'cancelled');

    // 队列活动期间扫描/自动整理被拒绝，isBusy 为 true
    assert.equal(serverModule.isBusy(), true);
    assert.equal((await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 409);
    assert.equal((await fetch(s.url + '/api/automation/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 409);
    // 旧的同步 execute 在队列执行期间返回 409
    assert.equal((await fetch(s.url + '/api/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops: moveB }) })).status, 409);

    // 等待 A、B 都完成
    await waitFor(async () => {
      const data = await (await fetch(s.url + '/api/tasks')).json();
      return [idA, idB].every((id) => data.tasks.find((t) => t.id === id && t.status === 'done'));
    });
    assert.equal(maxConcurrent, 1, '队列任务严格串行，同一时间最多一个批次在跑网盘');
    assert.equal(serverModule.isBusy(), false);

    // C 被取消，未执行（moveCancel 的路径不会出现在执行过的路径中——除非被 B 包含，这里 B 与 C 不重叠）
    for (const o of moveCancel) assert.equal(receivedPaths.includes(o.path), false, `已取消任务 C 的文件不应被操作：${o.path}`);
    const tc = await (await fetch(`${s.url}/api/tasks/${idC}`)).json();
    assert.equal(tc.task.startedAt, null, '取消的排队任务从未开始');

    // 任务 A 结果详情完整且可撤销
    const da = await (await fetch(`${s.url}/api/tasks/${idA}`)).json();
    assert.equal(da.detail.ok, 5);
    assert.equal(da.task.canUndo, true);
    assert.ok(da.detail.batchId, '返回可撤销的批次 ID');

    // 对 A 的撤销通过队列执行；同一批次重复入队撤销被拒
    const u1 = await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'undo', batchId: da.detail.batchId }) });
    assert.equal(u1.status, 202);
    const undoId = (await u1.json()).taskId;
    const u2 = await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'undo', batchId: da.detail.batchId }) });
    assert.equal(u2.status, 409, '同一批次在撤销队列中时重复撤销返回 409');
    await waitFor(async () => {
      const d = await (await fetch(`${s.url}/api/tasks/${undoId}`)).json();
      return d.task.status === 'done' || d.task.status === 'error';
    });
    const ud = await (await fetch(`${s.url}/api/tasks/${undoId}`)).json();
    assert.equal(ud.task.status, 'done');
    assert.equal(ud.task.canUndo, false, '撤销任务本身不提供再撤销按钮');
    assert.equal(ud.detail.ok, 5, '撤销把 5 个文件移回原位');

    // 停止后续批次：构造 120 个删除请求（4 小批以上），开始后请求停止，应提前结束且 done < total
    const manyOps = Array.from({ length: 120 }, (_, i) => ({ type: 'delete', path: `/dl/不存在_${i}.pdf` }));
    // 先让全部 120 个文件都创建出来再真实删除，观察实际删除数
    const sRes = await (await fetch(s.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '停止测试', ops: manyOps, allowTopLevel: true }) })).json();
    await waitFor(async () => {
      const d = await (await fetch(`${s.url}/api/tasks/${sRes.taskId}`)).json();
      return d.task.status === 'running' && d.task.done >= 50;
    });
    const stopRes = await fetch(`${s.url}/api/tasks/${sRes.taskId}/cancel`, { method: 'POST' });
    assert.equal((await stopRes.json()).task.stopRequested, true);
    await waitFor(async () => {
      const d = await (await fetch(`${s.url}/api/tasks/${sRes.taskId}`)).json();
      return TASK_IS_END(d.task.status) && d.task;
    }, 15000, '停止测试任务未结束');
    const sd = await (await fetch(`${s.url}/api/tasks/${sRes.taskId}`)).json();
    assert.equal(sd.task.status, 'done');
    assert.equal(sd.task.stopped, true);
    assert.ok(sd.task.done >= 50 && sd.task.done < 120, `应只完成部分批次就停止，实际 done=${sd.task.done}`);
    assert.equal(serverModule.isBusy(), false);
  } finally {
    MockClient.prototype.filemanager = origFm;
    s.server.close();
  }
});

function TASK_IS_END(status) {
  return status === 'done' || status === 'error' || status === 'cancelled';
}
