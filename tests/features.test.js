'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');

function makeEngine(client) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-feat-'));
  return new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
}
const disabledLlm = { enabled: false };

test('保留策略 newer 会保留更新的一份', async () => {
  const client = new MockClient();
  const engine = makeEngine(client);
  const plan = { scope: { root: '/' }, protectedPaths: [], operations: { dedupe: { keepRule: ['protected', 'newer', 'fsid'] } } };
  const older = { fs_id: '1', path: '/a/old.pdf', name: 'old.pdf', size: 100, md5: 'x', ctime: 1000 };
  const newer = { fs_id: '2', path: '/a/new.pdf', name: 'new.pdf', size: 100, md5: 'x', ctime: 2000 };
  const keeper = await engine._chooseKeeper([older, newer], plan, disabledLlm, 'x:100');
  assert.equal(keeper.fs_id, '2');
});

test('保留策略 larger 会保留更大的一份', async () => {
  const client = new MockClient();
  const engine = makeEngine(client);
  const plan = { scope: { root: '/' }, protectedPaths: [], operations: { dedupe: { keepRule: ['protected', 'larger', 'fsid'] } } };
  const small = { fs_id: '1', path: '/a/s.pdf', name: 's.pdf', size: 100, md5: 'x', ctime: 2000 };
  const big = { fs_id: '2', path: '/a/b.pdf', name: 'b.pdf', size: 500, md5: 'x', ctime: 1000 };
  const keeper = await engine._chooseKeeper([small, big], plan, disabledLlm, 'x:100');
  assert.equal(keeper.fs_id, '2');
});

test('全局搜索按文件名匹配', async () => {
  const client = new MockClient();
  const r = await client.search('报告');
  assert.ok(r.list.length >= 1);
  assert.ok(r.list.every((f) => f.name.includes('报告')));
});

test('方案可更新受保护目录', async () => {
  const client = new MockClient();
  const engine = makeEngine(client);
  const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  const updated = engine.updatePlan({ planId: plan.id, patch: { protectedPaths: ['/apps/网盘整理/资料库/重要'] } });
  assert.deepEqual(updated.plan.protectedPaths, ['/apps/网盘整理/资料库/重要']);
});
