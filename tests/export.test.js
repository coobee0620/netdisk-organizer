'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-export-'));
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

test('日志导出接口返回结构正确，运行后含内容', async () => {
  const s = await startServer({ port: 0 });
  try {
    await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
    await waitScan(s.url);
    const empty = await (await fetch(s.url + '/api/logs/export')).json();
    assert.equal(typeof empty.content, 'string');
    assert.ok(Array.isArray(empty.files));
    // 触发一次自动化运行以产生日志
    const plan = await (await fetch(s.url + '/api/automation/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: '只去重', templateId: 'dedupe-only' }) })).json();
    await fetch(s.url + '/api/automation/plan/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planId: plan.id }) });
    await fetch(s.url + '/api/automation/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planId: plan.id }) });
    for (let i = 0; i < 300; i++) { const st = await (await fetch(s.url + '/api/automation')).json(); if (['completed', 'failed'].includes(st.status)) break; await sleep(30); }
    const r = await (await fetch(s.url + '/api/logs/export')).json();
    assert.ok(r.content.length > 0, 'logs should have content after a run');
    assert.ok(r.files.length >= 1);
    assert.ok(/run_started/.test(r.content));
  } finally { s.server.close(); }
});

test('浏览条目透传 thumbs 字段（用于缩略图）', async () => {
  const s = await startServer({ port: 0 });
  try {
    await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
    await waitScan(s.url);
    const r = await (await fetch(s.url + '/api/tree?path=' + encodeURIComponent('/照片/旅行') + '&limit=200')).json();
    assert.ok(r.entries.length >= 1);
    assert.ok(r.entries.every((e) => 'thumbs' in e), 'tree entries should carry thumbs field');
  } finally { s.server.close(); }
});