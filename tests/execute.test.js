'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NETDISK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-exec-'));
process.env.MOCK = '1';
const { execute } = require('../server/index');
const { MockClient } = require('../server/mock');
const { BaiduApiError } = require('../server/baidu');

const ops = (n, badIndex = -1) => Array.from({ length: n }, (_, i) => ({
  type: 'delete', path: i === badIndex ? '/d/bad.pdf' : `/d/f${String(i).padStart(3, '0')}.pdf`, isdir: false,
}));
const okInfo = (filelist) => ({ info: filelist.map(() => ({ errno: 0 })), taskid: null });

test('瞬时限流：退避重试后整批成功，不丢任何操作', async () => {
  const orig = MockClient.prototype.filemanager;
  let calls = 0;
  MockClient.prototype.filemanager = async function (opera, filelist) {
    calls++;
    if (calls === 1) throw new BaiduApiError('操作过于频繁', 12, {});
    return okInfo(filelist);
  };
  try {
    const r = await execute(ops(120), { allowTopLevel: true, title: '删除测试', record: false });
    assert.equal(r.ok, 120, JSON.stringify({ ok: r.ok, failed: r.failed }));
    assert.equal(r.failed, 0);
    assert.equal(r.results.length, 120, '每项都应有结果，不能静默丢弃');
    assert.equal(calls, 4, '首批重试一次 + 三批 = 4 次调用');
  } finally { MockClient.prototype.filemanager = orig; }
});

test('不可重试错误：整批逐项标记失败但不丢弃，也不无限重试', async () => {
  const orig = MockClient.prototype.filemanager;
  let calls = 0;
  MockClient.prototype.filemanager = async function () { calls++; throw new BaiduApiError('文件名非法', -7, {}); };
  try {
    const r = await execute(ops(120), { allowTopLevel: true, title: '删除测试', record: false });
    assert.equal(r.ok, 0);
    assert.equal(r.failed, 120, '整批 120 项都应计为失败，而非只记 1 项');
    assert.equal(r.results.length, 120);
    assert.equal(calls, 3, '三批各调用一次，-7 不重试');
  } finally { MockClient.prototype.filemanager = orig; }
});

test('某批永久失败后继续处理后续批次', async () => {
  const orig = MockClient.prototype.filemanager;
  MockClient.prototype.filemanager = async function (opera, filelist) {
    if (filelist.includes('/d/bad.pdf')) throw new BaiduApiError('文件不存在', -9, {});
    return okInfo(filelist);
  };
  try {
    const r = await execute(ops(120, 0), { allowTopLevel: true, title: '删除测试', record: false });
    assert.equal(r.failed, 50, '含 bad 的首批 50 项失败');
    assert.equal(r.ok, 70, '其余两批 70 项仍成功');
    assert.equal(r.results.length, 120);
  } finally { MockClient.prototype.filemanager = orig; }
});