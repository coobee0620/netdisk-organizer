'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');
const { BaiduClient, BaiduApiError } = require('../server/baidu');
const { LIBRARY_ROOT } = require('../server/templates');

function makeClient() {
  const c = new MockClient();
  c._dir('/apps'); c._dir('/apps/网盘整理'); c._dir(LIBRARY_ROOT);
  c._dir(LIBRARY_ROOT + '/三体'); c._dir(LIBRARY_ROOT + '/备份');
  c._file(LIBRARY_ROOT + '/三体/1.pdf', 100, 4, 'same', 900);
  c._file(LIBRARY_ROOT + '/备份/1.pdf', 100, 4, 'same', 1000);
  return c;
}
function makeEngine(client) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-orgres-'));
  return new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
}
async function finish(engine) {
  for (let i = 0; i < 900; i++) {
    if (['completed', 'failed', 'paused', 'cancelled'].includes(engine.state.status)) return engine.state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('did not finish: ' + engine.state.status);
}

test('ensureDir 遇频控退避重试后成功', async () => {
  const c = new BaiduClient('test-token');
  let calls = 0;
  c.mkdir = async (p) => { calls++; if (calls === 1) throw new BaiduApiError('操作过于频繁', 12, {}); return { errno: 0, path: p }; };
  const created = await c.ensureDir('/a/b');
  assert.ok(created.includes('/a/b'));
  assert.equal(calls, 2, '应发生一次退避重试后成功');
});

test('ensureDir 不对 /apps 逐级 mkdir（真实百度对 /apps mkdir 返回 102），已存在 -8 视为成功', async () => {
  const c = new BaiduClient('test-token');
  const paths = [];
  c.mkdir = async (p) => {
    paths.push(p);
    if (p === '/apps') throw new BaiduApiError('无权限', 102, {});
    if (p === '/apps/网盘整理') throw new BaiduApiError('已存在', -8, {});
    return { errno: 0, path: p };
  };
  await c.ensureDir('/apps/网盘整理/资料库');
  await c.ensureDir('/apps/网盘整理');
  assert.deepEqual(paths, ['/apps/网盘整理/资料库', '/apps/网盘整理'], '直接创建完整目标路径，不碰 /apps');
});

test('_restore 单个还原失败不中止其余，失败项留隔离区并记录', async () => {
  const client = new MockClient();
  client._dir('/'); client._dir('/原目录'); client._dir('/隔离');
  client._file('/隔离/f1.pdf', 100, 4, 'a', 1000);
  client._file('/隔离/f2.pdf', 100, 4, 'b', 1001);
  const engine = makeEngine(client);
  const files = [
    { quarantine: '/隔离/f1.pdf', originalPath: '/原目录/f1.pdf', path: '/隔离/f1.pdf', name: 'f1.pdf' },
    { quarantine: '/隔离/f2.pdf', originalPath: '/原目录/f2.pdf', path: '/隔离/f2.pdf', name: 'f2.pdf' },
  ];
  client.filemanager = async (opera, list) => {
    if (String(list[0].path).includes('f1')) { const e = new Error('文件不存在'); e.errno = -9; throw e; }
    return { info: [{ errno: 0 }], taskid: null };
  };
  await engine._restore(client, files);
  assert.equal(files[1].quarantine, undefined, 'f2 应还原成功');
  assert.ok(files[0].quarantine, 'f1 还原失败仍留隔离区');
  assert.ok((engine.state.failures || []).some((f) => /还原失败/.test(f.message)), '应记录还原失败');
});

test('去重建隔离目录永久失败：跳过该副本不中止任务，也不删除', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const origEnsure = client.ensureDir.bind(client);
  client.ensureDir = async (p, opts) => {
    if (p.includes('备份')) { const e = new Error('无权限'); e.errno = -7; throw e; }
    return origEnsure(p, opts);
  };
  const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  const state = await finish(engine);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'), '建目录失败的副本不能被删除');
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/1.pdf'), '保留文件仍在');
  assert.equal(state.counts.deduped || 0, 0);
});