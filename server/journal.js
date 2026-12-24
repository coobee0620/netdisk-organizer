'use strict';
/**
 * 操作历史与撤销日志。
 * 记录每一批成功执行的整理操作，支持按批次还原（移动/改名可逆，删除走回收站）。
 * 日志只保存在本机数据目录，不上传。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const auth = require('./auth');

const HISTORY_FILE = path.join(auth.DATA_DIR, 'history.json');
const MAX_BATCHES = 200;

function read() {
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function write(batches) {
  try {
    fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
    const tmp = HISTORY_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(batches.slice(0, MAX_BATCHES), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, HISTORY_FILE);
  } catch {}
}

/** 记录一批成功操作。ops 为成功的原始操作数组。 */
function record({ title, ops, mock }) {
  if (!Array.isArray(ops) || !ops.length) return null;
  const batches = read();
  const batch = {
    id: crypto.randomBytes(6).toString('hex'),
    ts: Date.now(),
    title: title || '整理',
    mock: !!mock,
    undone: false,
    ops: ops.map((o) => ({ ...o })),
  };
  batches.unshift(batch);
  write(batches);
  return batch;
}

function list() {
  return read().map((b) => ({
    id: b.id, ts: b.ts, title: b.title, mock: b.mock, undone: b.undone,
    count: b.ops.length,
    kinds: b.ops.reduce((m, o) => ((m[o.type] = (m[o.type] || 0) + 1), m), {}),
    reversible: b.ops.some((o) => o.type === 'move' || o.type === 'rename'),
  }));
}

function get(id) {
  return read().find((b) => b.id === id) || null;
}

function markUndone(id) {
  const batches = read();
  const b = batches.find((x) => x.id === id);
  if (b) { b.undone = true; b.undoneAt = Date.now(); write(batches); }
  return b;
}

module.exports = { record, list, get, markUndone };
