'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');
const { LIBRARY_ROOT } = require('../server/templates');

function setup() {
  const client = new MockClient();
  client._dir('/apps'); client._dir('/apps/网盘整理'); client._dir(LIBRARY_ROOT);
  client._dir(LIBRARY_ROOT + '/三体'); client._dir(LIBRARY_ROOT + '/备份');
  client._file(LIBRARY_ROOT + '/三体/1.pdf', 100, 4, 'same', 900);
  client._file(LIBRARY_ROOT + '/备份/1.pdf', 100, 4, 'same', 1000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-ckpt-'));
  const make = () => new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
  return { client, dataDir, make };
}
async function finish(engine) {
  for (let i = 0; i < 900; i++) {
    if (['completed', 'failed', 'paused', 'cancelled'].includes(engine.state.status)) return engine.state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('did not finish: ' + engine.state.status);
}

test('崩溃后重启：运行中状态被标记为中断并保留进度', async () => {
  const { dataDir, make } = setup();
  const e1 = make();
  const plan = await e1.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  e1.confirmPlan({ planId: plan.id });
  // 模拟上次运行中途崩溃：写入 running 状态文件
  fs.writeFileSync(path.join(dataDir, 'automation-state.json'), JSON.stringify({
    status: 'running', phase: 'dedupe', runId: 'deadbeef', counts: { deduped: 3 }, progress: {}, result: null,
    startedAt: Date.now() - 5000, updatedAt: Date.now() - 1000, planHash: e1.plan.hash,
  }));
  const e2 = make();
  const st = e2.publicState();
  assert.equal(st.status, 'interrupted');
  assert.equal(st.phase, 'dedupe');
  assert.equal(st.counts.deduped, 3);
  assert.ok(/中断/.test(st.message));
});

test('中断后可以重新开始并完成（重新扫描，安全续做）', async () => {
  const { client, dataDir, make } = setup();
  const e1 = make();
  const plan = await e1.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  e1.confirmPlan({ planId: plan.id });
  fs.writeFileSync(path.join(dataDir, 'automation-state.json'), JSON.stringify({
    status: 'running', phase: 'dedupe', runId: 'deadbeef', counts: { deduped: 0 }, planHash: e1.plan.hash, updatedAt: Date.now(),
  }));
  const e2 = make();
  assert.equal(e2.publicState().status, 'interrupted');
  e2.start({ planId: e2.plan.id });
  const state = await finish(e2);
  assert.equal(state.status, 'completed', state.message);
  assert.ok(!client.nodes.has(LIBRARY_ROOT + '/备份/1.pdf'));
  // 完成后状态被持久化为 completed
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'automation-state.json'), 'utf8'));
  assert.equal(saved.status, 'completed');
});

test('方案变更后不恢复旧运行记录', async () => {
  const { dataDir, make } = setup();
  const e1 = make();
  const plan = await e1.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  e1.confirmPlan({ planId: plan.id });
  fs.writeFileSync(path.join(dataDir, 'automation-state.json'), JSON.stringify({
    status: 'running', phase: 'dedupe', counts: { deduped: 9 }, planHash: 'stale-hash-not-matching', updatedAt: Date.now(),
  }));
  const e2 = make();
  assert.notEqual(e2.publicState().status, 'interrupted');
  assert.equal(e2.publicState().status, 'ready');
});

test('已完成的运行记录在重启后仍可见', async () => {
  const { dataDir, make } = setup();
  const e1 = make();
  const plan = await e1.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
  e1.confirmPlan({ planId: plan.id });
  e1.start({ planId: plan.id });
  await finish(e1);
  const e2 = make();
  const st = e2.publicState();
  assert.equal(st.status, 'completed');
  assert.equal(st.counts.deduped, 1);
});