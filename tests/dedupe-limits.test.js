'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-dedupe-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';
const { startServer, readBody } = require('../server/index');

function file(p, md5, size = 1000) {
  return {
    fs_id: String(p.length),
    path: p,
    name: p.split('/').pop(),
    parent: p.slice(0, p.lastIndexOf('/')) || '/',
    isdir: false,
    size,
    category: 6,
    md5,
    ctime: 1600000000,
    mtime: 1600000000,
    label: '其他',
    thumbs: { icon: 'https://thumbnail.example/' + p, url1: 'https://thumbnail.example/big/' + p },
  };
}

function seedSnapshot(files) {
  const dirs = [...new Set(files.map((f) => f.parent))].map((p) => ({
    fs_id: 'd' + p.length,
    path: p,
    name: p.split('/').pop(),
    parent: p.slice(0, p.lastIndexOf('/')) || '/',
    isdir: true,
    size: 0,
    ctime: 1600000000,
    mtime: 1600000000,
    label: '其他',
  }));
  fs.writeFileSync(path.join(dataDir, 'snapshot.json'), JSON.stringify({ scannedAt: Date.now(), root: '/', files, dirs, errors: [], mock: true }));
}

test('上千个内容重复组一次全部返回，不再截断在 500 组', async () => {
  const files = [];
  for (let i = 0; i < 3000; i++) {
    files.push(file(`/重复/组${i}/a.bin`, 'md5-' + i));
    files.push(file(`/重复/组${i}/b.bin`, 'md5-' + i));
  }
  seedSnapshot(files);
  const started = await startServer({ port: 0 });
  try {
    const r = await (await fetch(started.url + '/api/analysis?details=1')).json();
    assert.equal(r.duplicatesTotal, 3000);
    assert.equal(r.duplicates.length, 3000, '应一次返回全部重复组');
    assert.equal(r.duplicatesTruncated, false);
    assert.equal(r.duplicatesRemaining, 0);
    const rows = r.duplicates.reduce((a, g) => a + g.files.length, 0);
    assert.equal(rows, 6000, '每个副本都要能参与前端勾选');
    assert.deepEqual(Object.keys(r.duplicates[0].files[0]).sort(), ['ctime', 'isdir', 'md5', 'mtime', 'name', 'path', 'size'], '详情只保留展示与选择所需字段，不带 thumbs');
  } finally {
    started.server.close();
  }
});

test('同名分组超过上限时截断，并给出剩余组数', async () => {
  const files = [];
  for (let i = 0; i < 2500; i++) {
    files.push(file(`/同名/${i}/同名${i}.txt`, 'x-' + i + '-a'));
    files.push(file(`/同名/${i}/副本/同名${i}.txt`, 'x-' + i + '-b'));
  }
  seedSnapshot(files);
  const started = await startServer({ port: 0 });
  try {
    const r = await (await fetch(started.url + '/api/analysis?details=1')).json();
    assert.equal(r.duplicatesTotal, 0, '内容不相同的同名文件不应算内容重复');
    assert.equal(r.sameNameTotal, 2500);
    assert.equal(r.sameName.length, 2000);
    assert.equal(r.sameNameTruncated, true);
    assert.equal(r.sameNameRemaining, 500);
  } finally {
    started.server.close();
  }
});

test('请求体上限放宽：超过旧 5MB 上限的操作列表可以解析', async () => {
  const longName = '一个比较长的中文文件名'.repeat(6);
  const ops = Array.from({ length: 30000 }, (_, i) => ({ type: 'delete', path: `/整理/目录${i}/${longName}_${i}.mp4`, isdir: false }));
  const payload = Buffer.from(JSON.stringify({ ops }), 'utf8');
  assert.ok(payload.length > 5 * 1024 * 1024, '测试体量应超过旧的 5MB 上限');
  const req = (async function* () { yield payload; })();
  const body = await readBody(req);
  assert.equal(body.ops.length, 30000);
});

test('空请求体返回空对象，超过 64MB 的请求体被拒绝', async () => {
  const empty = (async function* () {})();
  assert.deepEqual(await readBody(empty), {});
  const huge = (async function* () { yield Buffer.alloc(65 * 1024 * 1024, 0x61); })();
  await assert.rejects(() => readBody(huge), /请求体过大/);
});
