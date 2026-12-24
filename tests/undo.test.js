'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-undo-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';
const { startServer } = require('../server/index');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitScan(url) {
  for (let i = 0; i < 200; i++) {
    const st = await (await fetch(url + '/api/status')).json();
    if (!st.scan.running && st.snapshot) return st;
    await sleep(30);
  }
  throw new Error('scan did not finish');
}

test('重命名可以执行并通过撤销还原', async () => {
  const started = await startServer({ port: 0 });
  const url = started.url;
  try {
    await fetch(url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
    await waitScan(url);

    const exec = await (await fetch(url + '/api/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '重命名测试', ops: [{ type: 'rename', path: '/笔记.md', newname: '笔记_undo_test.md' }] }) })).json();
    assert.equal(exec.ok, 1, JSON.stringify(exec));
    assert.ok(exec.batchId);

    let tree = await (await fetch(url + '/api/tree?path=' + encodeURIComponent('/'))).json();
    assert.ok(tree.entries.some((e) => e.name === '笔记_undo_test.md'));
    assert.ok(!tree.entries.some((e) => e.name === '笔记.md'));

    const undo = await (await fetch(url + '/api/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ batchId: exec.batchId }) })).json();
    assert.equal(undo.ok, 1, JSON.stringify(undo));

    tree = await (await fetch(url + '/api/tree?path=' + encodeURIComponent('/'))).json();
    assert.ok(tree.entries.some((e) => e.name === '笔记.md'));
    assert.ok(!tree.entries.some((e) => e.name === '笔记_undo_test.md'));

    const hist = await (await fetch(url + '/api/history')).json();
    const b = hist.batches.find((x) => x.id === exec.batchId);
    assert.equal(b.undone, true);
  } finally {
    started.server.close();
  }
});

test('移动可以执行并通过撤销还原', async () => {
  const started = await startServer({ port: 0 });
  const url = started.url;
  try {
    await fetch(url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
    await waitScan(url);

    const exec = await (await fetch(url + '/api/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '移动测试', ops: [{ type: 'mkdir', path: '/撤销测试目录' }, { type: 'move', path: '/歌曲.mp3', dest: '/撤销测试目录' }] }) })).json();
    assert.equal(exec.ok, 2, JSON.stringify(exec));

    let tree = await (await fetch(url + '/api/tree?path=' + encodeURIComponent('/撤销测试目录'))).json();
    assert.ok(tree.entries.some((e) => e.name === '歌曲.mp3'));

    const undo = await (await fetch(url + '/api/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ batchId: exec.batchId }) })).json();
    assert.equal(undo.ok, 2, JSON.stringify(undo));

    tree = await (await fetch(url + '/api/tree?path=' + encodeURIComponent('/'))).json();
    assert.ok(tree.entries.some((e) => e.name === '歌曲.mp3'));
    assert.ok(!tree.entries.some((e) => e.name === '撤销测试目录'));
  } finally {
    started.server.close();
  }
});
