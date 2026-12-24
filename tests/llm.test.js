'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MockClient } = require('../server/mock');
const { AutomationEngine } = require('../server/automation');
const { LIBRARY_ROOT } = require('../server/templates');

function fakeLlm(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const result = handler(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` }));
  });
}

function engineWith(llmConfig) {
  const client = new MockClient();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-llm-'));
  return { engine: new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => llmConfig, getSnapshot: () => null, dataDir }), client };
}

test('大模型返回的结构化方案会被本地白名单收敛', async () => {
  const fake = await fakeLlm(() => ({ choices: [{ message: { content: JSON.stringify({ summary: '模型方案', operations: { dedupe: { enabled: true, keepRule: ['protected'] }, rename: { enabled: true, numericParent: true, llmAssist: true }, classify: { enabled: true, byType: true, byTopic: true } }, protectedPaths: ['/etc/passwd'], questions: [], confidence: 0.93 }) } }] }));
  try {
    const { engine } = engineWith({ enabled: true, provider: 'openai', baseUrl: fake.url, model: 'fake', apiKey: 'x' });
    const plan = await engine.createPlan({ intent: '整理电子书', templateId: 'ebooks' });
    assert.equal(engine.plan.llmUsed, true);
    assert.equal(plan.plan.summary, '模型方案');
    assert.equal(plan.plan.operations.rename.numericParent, true);
    assert.deepEqual(plan.plan.protectedPaths, []);
  } finally {
    fake.server.close();
  }
});

test('大模型不能改变文件扩展名', async () => {
  const fake = await fakeLlm((body) => {
    const user = JSON.parse(body.messages[1].content);
    if (user.task === 'refine_organizing_plan') return { choices: [{ message: { content: JSON.stringify({ summary: '测试', operations: { dedupe: { enabled: false }, rename: { enabled: true, numericParent: false, llmAssist: true }, classify: { enabled: false } }, subcategories: [], questions: [], confidence: 1 }) } }] };
    return { choices: [{ message: { content: JSON.stringify({ items: [{ path: '/apps/网盘整理/资料库/三体/新建1.pdf', suggestedName: '三体.exe', confidence: 0.99 }] }) } }] };
  });
  try {
    const client = new MockClient();
    client._dir('/apps'); client._dir('/apps/网盘整理'); client._dir(LIBRARY_ROOT); client._dir(LIBRARY_ROOT + '/三体');
    client._file(LIBRARY_ROOT + '/三体/新建1.pdf', 100, 4, 'x', 1000);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndo-llm-ext-'));
    const engine = new AutomationEngine({ getClient: () => ({ client, mock: true }), getLlmConfig: () => ({ enabled: true, provider: 'openai', baseUrl: fake.url, model: 'fake', apiKey: 'x' }), getSnapshot: () => null, dataDir });
    const plan = await engine.createPlan({ intent: '辅助重命名', templateId: 'ebooks' });
    engine.confirmPlan({ planId: plan.id });
    engine.start({ planId: plan.id });
    for (let i = 0; i < 300 && engine.state.status === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.state.status, 'completed', engine.state.message);
    assert.ok(client.nodes.has(LIBRARY_ROOT + '/三体/新建1.pdf'));
    assert.ok(!client.nodes.has(LIBRARY_ROOT + '/三体/三体.exe'));
  } finally {
    fake.server.close();
  }
});

test('模型提出的非关键问题不会阻塞方案', async () => {
  const fake = await fakeLlm(() => ({ choices: [{ message: { content: JSON.stringify({ summary: '模型方案', operations: { dedupe: { enabled: true } }, questions: [{ id: 'scope', question: '是否只处理资料库？', options: ['是'], recommended: '是' }], confidence: 0.9 }) } }] }));
  try {
    const { engine } = engineWith({ enabled: true, provider: 'openai', baseUrl: fake.url, model: 'fake', apiKey: 'x' });
    const plan = await engine.createPlan({ intent: '整理资料', templateId: 'conservative' });
    assert.equal(plan.plan.questions.length, 0);
    assert.equal(plan.status, 'draft');
  } finally {
    fake.server.close();
  }
});

test('模型返回非法 JSON 时回退到本地规则', async () => {
  const fake = await fakeLlm(() => ({ choices: [{ message: { content: 'not json' } }] }));
  try {
    const { engine } = engineWith({ enabled: true, provider: 'openai', baseUrl: fake.url, model: 'fake', apiKey: 'x' });
    const plan = await engine.createPlan({ intent: '只去重', templateId: 'dedupe-only' });
    assert.equal(engine.plan.llmUsed, false);
    assert.equal(plan.plan.operations.dedupe.enabled, true);
    assert.equal(plan.plan.operations.rename.enabled, false);
    assert.ok(plan.plan.assumptions.some((a) => a.includes('本地规则')));
  } finally {
    fake.server.close();
  }
});
