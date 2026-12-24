'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');
const { LIBRARY_ROOT, QUARANTINE_ROOT } = require('../server/templates');

function makeClient() {
  const client = new MockClient();
  client._dir('/apps');
  client._dir('/apps/网盘整理');
  client._dir(LIBRARY_ROOT);
  client._dir(LIBRARY_ROOT + '/三体');
  client._dir(LIBRARY_ROOT + '/备份');
  client._dir(LIBRARY_ROOT + '/照片');
  client._file(LIBRARY_ROOT + '/三体/1.pdf', 100, 4, 'same', 900);
  client._file(LIBRARY_ROOT + '/三体/2.pdf', 200, 4, 'other', 1001);
  client._file(LIBRARY_ROOT + '/备份/1.pdf', 100, 4, 'same', 1000);
  client._file(LIBRARY_ROOT + '/照片/a.jpg', 300, 3, 'photo', 1002);
  return client;
}

function makeEngine(client) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-auto-'));
  return new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, dataDir });
}

async function finish(engine) {
  for (let i = 0; i < 900; i++) {
    if (['completed', 'failed', 'paused', 'cancelled'].includes(engine.state.status)) return engine.state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('automation did not finish: ' + engine.state.status);
}

async function run(engine, templateId, intent) {
  const plan = await engine.createPlan({ intent, templateId });
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  return finish(engine);
}

test('保守整理：去重、数字重命名和类型分类自动完成', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const state = await run(engine, 'conservative', '去重，数字文件按上级目录命名，按类型分类');
  assert.equal(state.status, 'completed', state.message);
  assert.equal(engine.pending.filter((p) => p.status === 'open').length, 0);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/文档/三体/三体 - 01.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/文档/三体/三体 - 02.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/图片/照片/a.jpg'));
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
  assert.equal(state.counts.deduped, 1);
});

test('只去重不会改名或移动', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const state = await run(engine, 'dedupe-only', '只去重');
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/1.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/照片/a.jpg'));
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});

test('同名但内容不同的文件不会删除', async () => {
  const client = makeClient();
  client._file(LIBRARY_ROOT + '/三体/1.pdf', 999, 4, 'different', 1003);
  const engine = makeEngine(client);
  const state = await run(engine, 'dedupe-only', '只去重');
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/1.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
  assert.equal(state.counts.deduped || 0, 0);
});

test('条件完全相同且无模型时进入待确认，不删除', async () => {
  const client = makeClient();
  client._file(LIBRARY_ROOT + '/三体/3.pdf', 100, 4, 'same', 1000);
  client.nodes.get(LIBRARY_ROOT + '/三体/1.pdf').ctime = 1000;
  client.nodes.get(LIBRARY_ROOT + '/备份/1.pdf').ctime = 1000;
  const engine = makeEngine(client);
  const state = await run(engine, 'dedupe-only', '只去重');
  assert.equal(state.status, 'completed', state.message);
  assert.equal(engine.pending.filter((p) => p.status === 'open').length, 1);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/3.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});

test('人工确认保留文件后，按文件 ID 重新扫描并完成去重', async () => {
  const client = makeClient();
  client._file(LIBRARY_ROOT + '/三体/3.pdf', 100, 4, 'same', 1000);
  client.nodes.get(LIBRARY_ROOT + '/三体/1.pdf').ctime = 1000;
  client.nodes.get(LIBRARY_ROOT + '/备份/1.pdf').ctime = 1000;
  const engine = makeEngine(client);
  await run(engine, 'dedupe-only', '只去重');
  const pending = engine.pending.find((p) => p.status === 'open');
  const keeper = client.nodes.get(LIBRARY_ROOT + '/三体/1.pdf');
  await engine.resolvePending({ id: pending.id, choice: 'keep:' + keeper.fs_id });
  assert.equal(engine.pending.filter((p) => p.status === 'open').length, 0);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/1.pdf'));
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/三体/3.pdf'));
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});

test('人工确认不会删除受保护目录中的副本', async () => {
  const client = makeClient();
  client._file(LIBRARY_ROOT + '/三体/3.pdf', 100, 4, 'same', 1000);
  client.nodes.get(LIBRARY_ROOT + '/三体/1.pdf').ctime = 1000;
  client.nodes.get(LIBRARY_ROOT + '/备份/1.pdf').ctime = 1000;
  const engine = makeEngine(client);
  const candidates = [LIBRARY_ROOT + '/三体/1.pdf', LIBRARY_ROOT + '/备份/1.pdf', LIBRARY_ROOT + '/三体/3.pdf'].map((p) => client.nodes.get(p));
  engine._addPending({ kind: 'keeper', title: '测试', description: '测试', payload: { key: candidates[0].md5 + ':' + candidates[0].size, candidates: candidates.map((f) => ({ fs_id: f.fs_id, path: f.path, name: f.name, size: f.size, md5: f.md5, ctime: f.ctime })), plan: { scope: { include: ['**/*'], exclude: [] }, protectedPaths: [LIBRARY_ROOT + '/备份'] } }, options: [{ id: 'keep:' + candidates[0].fs_id, label: candidates[0].path }] });
  await engine.resolvePending({ id: engine.pending[0].id, choice: 'keep:' + candidates[0].fs_id });
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/三体/3.pdf'));
});

test('人工确认前内容发生变化时不会删除', async () => {
  const client = makeClient();
  client._file(LIBRARY_ROOT + '/三体/3.pdf', 100, 4, 'same', 1000);
  client.nodes.get(LIBRARY_ROOT + '/三体/1.pdf').ctime = 1000;
  client.nodes.get(LIBRARY_ROOT + '/备份/1.pdf').ctime = 1000;
  const engine = makeEngine(client);
  await run(engine, 'dedupe-only', '只去重');
  const pending = engine.pending.find((p) => p.status === 'open');
  client.nodes.get(LIBRARY_ROOT + '/三体/3.pdf').md5 = 'changed';
  await assert.rejects(() => engine.resolvePending({ id: pending.id, choice: pending.options[0].id }), /内容已变化/);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/3.pdf'));
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});

test('分类遵守方案排除范围', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '按类型分类', templateId: 'conservative' });
  engine.updatePlan({ planId: plan.id, patch: { scope: { include: ['**/*'], exclude: [LIBRARY_ROOT + '/照片'] } } });
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  const state = await finish(engine);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/照片/a.jpg'));
});

test('受保护目录中的副本不会被删除', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  engine.updatePlan({ planId: plan.id, patch: { protectedPaths: [LIBRARY_ROOT + '/备份'] } });
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  const state = await finish(engine);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});

test('异常中断留下的隔离副本可在保留文件存在时自动恢复清理', async () => {
  const client = makeClient();
  client._dir(QUARANTINE_ROOT);
  client._dir(QUARANTINE_ROOT + '/old-run');
  const quarantined = QUARANTINE_ROOT + '/old-run/1.pdf';
  client._file(quarantined, 100, 4, 'same', 1000);
  const engine = makeEngine(client);
  engine._log('quarantine', { key: 'same', keeper: LIBRARY_ROOT + '/三体/1.pdf', items: [{ original: LIBRARY_ROOT + '/备份/1.pdf', quarantine: quarantined }] });
  const state = await run(engine, 'dedupe-only', '只去重');
  assert.equal(state.status, 'completed', state.message);
  assert.ok(!client.nodes.has(quarantined));
});

test('没有日志记录的隔离文件不会被自动删除', async () => {
  const client = makeClient();
  client._dir(QUARANTINE_ROOT);
  client._dir(QUARANTINE_ROOT + '/unknown');
  const quarantined = QUARANTINE_ROOT + '/unknown/1.pdf';
  client._file(quarantined, 100, 4, 'same', 1000);
  const engine = makeEngine(client);
  const state = await run(engine, 'dedupe-only', '只去重');
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has(quarantined));
  assert.equal(engine.pending.filter((p) => p.status === 'open' && p.kind === 'quarantine_unknown').length, 1);
});

test('只读预演不会修改工作区', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '保守整理', templateId: 'conservative' });
  const before = [...client.nodes.keys()].sort();
  const preview = await engine.previewPlan({ planId: plan.id });
  assert.equal(preview.available, true);
  assert.equal(preview.readOnly, true);
  assert.ok(preview.dedupe.groups >= 1);
  assert.ok(preview.rename.numeric >= 1);
  assert.deepEqual([...client.nodes.keys()].sort(), before);
});

test('已确认方案可以保存、导出和导入为自定义模板', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  engine.confirmPlan({ planId: plan.id });
  const template = engine.saveTemplate({ planId: plan.id, name: '我的去重模板', description: '测试模板' });
  assert.equal(template.custom, true);
  assert.ok(engine.publicState().templates.some((t) => t.id === template.id));
  const exported = engine.exportTemplates();
  const imported = engine.importTemplates({ templates: exported.templates });
  assert.equal(imported.imported, 1);
  const customPlan = await engine.createPlan({ intent: '只去重', templateId: template.id });
  assert.equal(customPlan.plan.operations.dedupe.enabled, true);
});

test('全盘去重模板在全盘授权下可以处理应用目录外文件', async () => {
  const client = makeClient();
  client._dir('/漫画');
  client._file('/漫画/a.pdf', 100, 4, 'outside', 1000);
  client._file('/漫画/b.pdf', 100, 4, 'outside', 1001);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-full-'));
  const engine = new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
  const plan = await engine.createPlan({ intent: '全盘去重', templateId: 'full-disk-dedupe' });
  assert.equal(plan.plan.scope.root, '/');
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  const state = await finish(engine);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has('/漫画/a.pdf'));
  assert.ok(!client.nodes.has('/漫画/b.pdf'));
});

test('全盘整理模板可以按方案执行全盘分类', async () => {
  const client = new MockClient();
  client.nodes.clear();
  client.quota_.used = 0;
  client._dir('/');
  client._dir('/漫画');
  client._dir('/视频');
  client._file('/漫画/a.pdf', 100, 4, 'book', 1000);
  client._file('/视频/c.mp4', 200, 1, 'video', 1001);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-full-org-'));
  const engine = new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
  const plan = await engine.createPlan({ intent: '全盘整理', templateId: 'full-disk-organize' });
  engine.confirmPlan({ planId: plan.id });
  engine.start({ planId: plan.id });
  const state = await finish(engine);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(client.nodes.has('/文档/漫画/a.pdf'));
  assert.ok(client.nodes.has('/视频/c.mp4'));
});

test('模板只生成方案，不会直接执行', async () => {
  const client = makeClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  assert.equal(plan.status, 'draft');
  assert.equal(engine.state.status, 'ready');
  assert.ok(client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
});
