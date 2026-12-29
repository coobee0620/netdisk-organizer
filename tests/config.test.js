'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-config-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';
const { startServer } = require('../server/index');

test('保存未改变运行模式时不会清空扫描快照', async () => {
  const started = await startServer({ port: 0 });
  const snapshotFile = path.join(dataDir, 'snapshot.json');
  fs.writeFileSync(snapshotFile, JSON.stringify({ scannedAt: Date.now(), root: '/', files: [], dirs: [], errors: [], mock: false }));
  try {
    const save = await fetch(started.url + '/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mock: false }) });
    assert.equal(save.status, 200);
    assert.equal(fs.existsSync(snapshotFile), true);
  } finally {
    started.server.close();
  }
});

test('大模型设置可以保存，状态接口不回显 API Key', async () => {
  const started = await startServer({ port: 0 });
  try {
    const save = await fetch(started.url + '/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ llm: { enabled: true, provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'test-secret-key' } }) });
    assert.equal(save.status, 200);
    const status = await (await fetch(started.url + '/api/status')).json();
    assert.equal(status.llm.enabled, true);
    assert.equal(status.llm.apiKeySet, true);
    assert.equal(JSON.stringify(status).includes('test-secret-key'), false);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(saved.llm.apiKey, 'test-secret-key');
  } finally {
    started.server.close();
  }
});

test('演示模式不能通过配置接口开启，历史配置残留的 mock:true 被忽略', async () => {
  const prevMock = process.env.MOCK;
  delete process.env.MOCK; // 关闭开发者环境变量，模拟普通用户运行环境
  const configFile = path.join(dataDir, 'config.json');
  const snapshotFile = path.join(dataDir, 'snapshot.json');
  try {
    fs.writeFileSync(configFile, JSON.stringify({ mock: true, appKey: 'keep-me' }));
    const started = await startServer({ port: 0 });
    try {
      const before = await (await fetch(started.url + '/api/status')).json();
      assert.equal(before.mock, false, '磁盘配置里残留的 mock:true 不得开启演示模式');
      assert.equal(fs.existsSync(snapshotFile), true, '忽略 mock 字段不得误删已有扫描快照');

      const save = await fetch(started.url + '/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mock: true }) });
      assert.equal(save.status, 200);
      const after = await (await fetch(started.url + '/api/status')).json();
      assert.equal(after.mock, false, 'POST mock:true 不得切换到演示模式');
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      assert.equal(saved.mock, false);
      assert.equal(saved.appKey, 'keep-me', '忽略 mock 时其余配置项应正常保存');
      assert.equal(fs.existsSync(snapshotFile), true);
    } finally {
      started.server.close();
    }
  } finally {
    process.env.MOCK = prevMock;
  }
});
