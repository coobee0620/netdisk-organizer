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
