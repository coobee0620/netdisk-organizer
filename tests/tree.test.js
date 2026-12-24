'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-tree-'));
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
async function boot() {
  const started = await startServer({ port: 0 });
  await fetch(started.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
  await waitScan(started.url);
  return started;
}
const tree = (url, qs) => fetch(url + '/api/tree?' + qs).then((r) => r.json());

test('服务端分页：limit/offset 返回切片与总数，页间不重叠', async () => {
  const s = await boot();
  try {
    const p1 = await tree(s.url, 'path=%2F&limit=5&offset=0');
    assert.equal(p1.entries.length, 5);
    assert.ok(p1.total > 5, 'root total should exceed 5');
    assert.equal(p1.hasMore, true);
    const p2 = await tree(s.url, 'path=%2F&limit=5&offset=5');
    assert.equal(p2.entries.length, 5);
    const s1 = new Set(p1.entries.map((e) => e.path));
    assert.ok(p2.entries.every((e) => !s1.has(e.path)), 'pages must not overlap');
    assert.equal(p2.total, p1.total);
  } finally { s.server.close(); }
});

test('不带 limit 时返回完整列表（向后兼容）', async () => {
  const s = await boot();
  try {
    const full = await tree(s.url, 'path=%2F');
    const paged = await tree(s.url, 'path=%2F&limit=2000');
    assert.equal(full.entries.length, paged.total);
    assert.ok(!('hasMore' in full), 'legacy response has no hasMore');
  } finally { s.server.close(); }
});

test('服务端按大小降序排序（纯文件目录）', async () => {
  const s = await boot();
  try {
    const r = await tree(s.url, 'path=' + encodeURIComponent('/备份/旧手机/DCIM') + '&sort=size&dir=-1&limit=200');
    const files = r.entries.filter((e) => !e.isdir);
    assert.equal(files.length, 12);
    for (let i = 1; i < files.length; i++) assert.ok(files[i - 1].size >= files[i].size, 'descending by size');
    assert.equal(files[0].name, 'IMG_2022_012.jpg');
  } finally { s.server.close(); }
});

test('服务端按名称过滤', async () => {
  const s = await boot();
  try {
    const r = await tree(s.url, 'path=' + encodeURIComponent('/备份/旧手机/DCIM') + '&q=001&limit=200');
    assert.equal(r.total, 1);
    assert.equal(r.entries[0].name, 'IMG_2022_001.jpg');
  } finally { s.server.close(); }
});

test('执行删除后浏览索引缓存失效，总数更新', async () => {
  const s = await boot();
  try {
    const before = await tree(s.url, 'path=' + encodeURIComponent('/备份/旧手机/DCIM') + '&limit=200');
    const target = before.entries.find((e) => !e.isdir);
    const exec = await (await fetch(s.url + '/api/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '删除测试', ops: [{ type: 'delete', path: target.path, isdir: false }] }) })).json();
    assert.equal(exec.ok, 1, JSON.stringify(exec));
    const after = await tree(s.url, 'path=' + encodeURIComponent('/备份/旧手机/DCIM') + '&limit=200');
    assert.equal(after.total, before.total - 1);
    assert.ok(!after.entries.some((e) => e.path === target.path));
  } finally { s.server.close(); }
});