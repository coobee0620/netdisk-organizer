'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-manual-job-'));
process.env.NETDISK_DATA_DIR = dataDir;
process.env.MOCK = '1';

const serverModule = require('../server/index');
const { MockClient } = require('../server/mock');
const pkg = require('../package.json');

async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitFor 超时');
}

test('手动批量操作有版本号、进度、全局互斥与退出忙碌保护，并一次性正确更新快照', async () => {
  const s = await serverModule.startServer({ port: 0 });
  try {
    const st0 = await (await fetch(s.url + '/api/status')).json();
    assert.equal(st0.version, pkg.version, '/api/status 应返回软件版本号');
    assert.equal(st0.manualBusy, false);
    assert.equal(serverModule.isBusy(), false);

    // 先扫描一次，建立快照
    assert.equal((await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) })).status, 200);
    await waitFor(async () => {
      const st = await (await fetch(s.url + '/api/status')).json();
      return !st.scan.running && !!st.snapshot;
    });

    const totalBefore = (await (await fetch(s.url + '/api/analysis')).json()).totals.files;

    // 模拟慢速网盘批量接口，便于观察执行中的互斥与进度
    const orig = MockClient.prototype.filemanager;
    MockClient.prototype.filemanager = async function (opera, filelist) {
      await new Promise((r) => setTimeout(r, 600));
      return orig.call(this, opera, filelist);
    };
    try {
      const execPromise = fetch(s.url + '/api/execute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '并发互斥测试',
          allowTopLevel: true,
          ops: [
            { type: 'move', path: '/报告.docx', dest: '/下载' },
            { type: 'move', path: '/简历.pdf', dest: '/下载' },
            { type: 'delete', path: '/笔记.md' },
          ],
        }),
      }).then((r) => r.json());

      await waitFor(async () => {
        const st = await (await fetch(s.url + '/api/status')).json();
        return st.manualBusy === true;
      });
      assert.equal(serverModule.isBusy(), true, '手动任务执行期间 isBusy 必须为 true（关窗/退出保护）');
      const during = await (await fetch(s.url + '/api/status')).json();
      assert.equal(during.manualJob.total, 3);
      assert.ok(during.manualJob.done <= 3);

      const second = await fetch(s.url + '/api/execute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: [{ type: 'delete', path: '/简历.pdf' }] }),
      });
      assert.equal(second.status, 409, '并发第二个批量任务必须被拒绝');

      const scanRes = await fetch(s.url + '/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ root: '/' }) });
      assert.equal(scanRes.status, 409, '批量执行中不允许启动扫描');

      const autoRes = await fetch(s.url + '/api/automation/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(autoRes.status, 409, '批量执行中不允许启动自动整理');

      const first = await execPromise;
      assert.equal(first.ok, 3, JSON.stringify(first.results));
    } finally {
      MockClient.prototype.filemanager = orig;
    }

    const stAfter = await (await fetch(s.url + '/api/status')).json();
    assert.equal(stAfter.manualBusy, false);
    assert.equal(stAfter.manualJob, null);
    assert.equal(serverModule.isBusy(), false);

    // 快照一次性映射校验：移动的文件在新目录、不在旧目录；删除的文件从统计消失
    const dl = await (await fetch(s.url + '/api/tree?path=' + encodeURIComponent('/下载'))).json();
    assert.ok(dl.entries.some((e) => e.name === '报告.docx'), '移动后的文件应出现在目标目录');
    assert.ok(dl.entries.some((e) => e.name === '简历.pdf'), '移动后的文件应出现在目标目录');
    const rootList = await (await fetch(s.url + '/api/tree?path=' + encodeURIComponent('/'))).json();
    assert.ok(!rootList.entries.some((e) => e.name === '报告.docx' || e.name === '笔记.md'));
    const totalAfter = (await (await fetch(s.url + '/api/analysis')).json()).totals.files;
    assert.equal(totalAfter, totalBefore - 1, '仅删除的 1 个文件从快照移除，移动的不丢');

    // 对已经不存在的文件再次删除（返回 -9）幂等成功
    const repeatDel = await (await fetch(s.url + '/api/execute', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ type: 'delete', path: '/笔记.md' }] }),
    })).json();
    assert.equal(repeatDel.ok, 1);
    assert.equal(repeatDel.failed, 0);
  } finally {
    s.server.close();
  }
});
