'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-snapshot-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';
const { startServer, serializeSnapshot } = require('../server/index');

test('快照序列化丢弃 thumbs，其余字段与顶层键原样保留', () => {
  const snap = {
    scannedAt: 1,
    root: '/',
    mock: false,
    workspaceUpdatedAt: 2,
    files: [{ fs_id: '1', path: '/a.jpg', name: 'a.jpg', parent: '/', size: 1, md5: 'm', thumbs: { icon: 'https://x/icon', url1: 'https://x/1' } }],
    dirs: [{ fs_id: '2', path: '/d', name: 'd', parent: '/', isdir: true, thumbs: null }],
    errors: [],
  };
  const out = JSON.parse(serializeSnapshot(snap));
  assert.equal('thumbs' in out.files[0], false, '文件条目不应落盘 thumbs');
  assert.equal('thumbs' in out.dirs[0], false, '目录条目不应落盘 thumbs');
  assert.deepEqual(out.files[0], { fs_id: '1', path: '/a.jpg', name: 'a.jpg', parent: '/', size: 1, md5: 'm' });
  assert.equal(out.workspaceUpdatedAt, 2, '未知的顶层键必须保留');
  assert.equal(out.files.length, 1);
  assert.equal(out.dirs.length, 1);
});

test('快照序列化对 null 与空快照保持可用', () => {
  assert.equal(serializeSnapshot(null), 'null');
  assert.deepEqual(JSON.parse(serializeSnapshot({ files: [], dirs: [] })), { files: [], dirs: [] });
});

test('扫描后落盘的快照文件不含 thumbs，会话内仍透传 thumbs', async () => {
  const started = await startServer({ port: 0 });
  try {
    await fetch(started.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
    let st = null;
    for (let i = 0; i < 200; i++) {
      st = await (await fetch(started.url + '/api/status')).json();
      if (!st.scan.running && st.snapshot) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(st && st.snapshot, '扫描应完成并生成快照');
    const raw = fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8');
    assert.equal(raw.includes('"thumbs"'), false, '落盘文件不应再出现 thumbs 键');
    const parsed = JSON.parse(raw);
    assert.ok(parsed.files.length > 0, '落盘快照仍应包含文件条目');
    const tree = await (await fetch(started.url + '/api/tree?path=/&limit=50')).json();
    assert.ok(tree.entries.length >= 1);
    assert.ok(tree.entries.every((e) => 'thumbs' in e), '内存中的浏览条目仍应带 thumbs 字段');
  } finally {
    started.server.close();
  }
});
