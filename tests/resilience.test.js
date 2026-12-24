'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');

function makeEngine(client) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-resil-'));
  return new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({}), getSnapshot: () => null, getAuthorizedPaths: () => ['/'], dataDir });
}

test('个别目录扫描失败不会中止整个扫描', async () => {
  const client = new MockClient();
  client.nodes.clear(); client.quota_.used = 0;
  client._dir('/'); client._dir('/好目录'); client._dir('/坏目录');
  client._file('/好目录/a.pdf', 100, 4, 'a', 1000);
  const origListAll = client.listAll.bind(client);
  client.listAll = async (dir, opts) => {
    if (dir === '/坏目录') { const e = new Error('无权限'); e.errno = -7; throw e; }
    return origListAll(dir, opts);
  };
  const engine = makeEngine(client);
  const ctx = await engine._scan(client, '/', { silent: true });
  assert.ok(ctx.errors.length >= 1, '应记录失败目录');
  assert.ok(ctx.files.some((f) => f.path === '/好目录/a.pdf'), '其余文件仍被扫描');
});

test('个别文件操作失败不会中止批处理，其余继续', async () => {
  const client = new MockClient();
  client.nodes.clear(); client.quota_.used = 0;
  client._dir('/'); client._dir('/d');
  client._file('/d/a.pdf', 100, 4, 'a', 1000);
  client._file('/d/b.pdf', 100, 4, 'b', 1001);
  client._file('/d/c.pdf', 100, 4, 'c', 1002);
  const origFm = client.filemanager.bind(client);
  client.filemanager = async (opera, filelist, opts) => {
    // 让 b.pdf 的重命名失败（目标已存在），其余成功
    if (opera === 'rename') {
      const info = filelist.map((it) => ({ errno: it.path === '/d/b.pdf' ? -8 : 0, path: it.path }));
      for (let j = 0; j < filelist.length; j++) if (filelist[j].path !== '/d/b.pdf') await origFm('rename', [filelist[j]], opts);
      return { info, taskid: null };
    }
    return origFm(opera, filelist, opts);
  };
  const engine = makeEngine(client);
  engine.state = { status: 'running', counts: {}, runId: 't' };
  const items = ['a', 'b', 'c'].map((n) => ({ path: `/d/${n}.pdf`, payload: { path: `/d/${n}.pdf`, newname: `${n}_new.pdf` } }));
  const r = await engine._applyBatch(client, 'rename', items, '重命名');
  assert.equal(r.ok, 2, '两个成功');
  assert.equal(r.failed, 1, '一个失败但不抛错');
  assert.ok(client.nodes.has('/d/a_new.pdf'));
  assert.ok(client.nodes.has('/d/c_new.pdf'));
  assert.ok(client.nodes.has('/d/b.pdf'), '失败项保持原样');
});
