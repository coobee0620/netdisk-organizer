'use strict';
/**
 * 一键整理引擎。
 * 用户确认方案后，按固定阶段自动执行：扫描 → 去重 → 重命名 → 分类 → 日志。
 * 大模型只提供结构化建议；所有网盘写操作都经过本地路径、授权和安全校验。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { classify, BaiduApiError, isRetryableErrno, describeErrno } = require('./baidu');
const { LlmClient, LlmError, SYSTEM_PROMPT } = require('./llm');
const {
  WORKSPACE_ROOT, LIBRARY_ROOT, QUARANTINE_ROOT, TOP_CATEGORIES, TEMPLATES,
  cleanText, cleanName, isUnder, normalizePlan, planFromTemplate, buildLocalPlan, planHash,
} = require('./templates');

const CONCURRENCY = 8;
const BATCH = 50;
const GENERIC_PARENTS = new Set(['新建文件夹', '未命名', '未整理', 'pdf', '文档', '下载', '备份', 'temp', 'tmp', '文件夹', '资料', '其他', '杂项', 'images', 'docs', 'download']);
const GENERIC_FILE_STEM = /^(新建|未命名|未整理|副本|copy|document|doc|file|scan|img|image|video|audio)[-_ ]?\d*$/i;

class ControlSignal extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

function parentOf(p) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}
function baseName(p) {
  return p.split('/').filter(Boolean).pop() || '/';
}
function extensionOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i) : '';
}
function joinPath(dir, name) {
  return (dir === '/' ? '' : dir.replace(/\/+$/, '')) + '/' + name;
}
function relativeTo(p, root) {
  if (p === root) return '';
  return root === '/' ? p.slice(1) : p.slice(root.length + 1);
}
function quarantineDest(runId, originalPath, scopeRoot = LIBRARY_ROOT) {
  const rel = relativeTo(parentOf(originalPath), scopeRoot);
  return joinPath(QUARANTINE_ROOT, runId + (rel ? '/' + rel : ''));
}
const globCache = new Map();
function globToRegExp(pattern) {
  const key = String(pattern);
  if (globCache.has(key)) return globCache.get(key);
  if (key.length > 200 || (key.match(/\*\*/g) || []).length > 4) throw new Error('范围模式过长或过于复杂');
  const escaped = key
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  const result = new RegExp('^' + escaped + '$');
  globCache.set(key, result);
  return result;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}


class AutomationEngine {
  constructor({ getClient, getLlmConfig, getSnapshot, onWorkspaceChanged, isScanRunning, getAuthorizedPaths, dataDir }) {
    this.getClient = getClient;
    this.getLlmConfig = getLlmConfig || (() => ({}));
    this.getSnapshot = getSnapshot || (() => null);
    this.onWorkspaceChanged = onWorkspaceChanged || (() => {});
    this.isScanRunning = isScanRunning || (() => false);
    this.getAuthorizedPaths = getAuthorizedPaths || (() => []);
    this.dataDir = dataDir;
    this.planFile = path.join(dataDir, 'automation-plan.json');
    this.pendingFile = path.join(dataDir, 'automation-pending.json');
    this.customTemplateFile = path.join(dataDir, 'automation-templates.json');
    this.stateFile = path.join(dataDir, 'automation-state.json');
    this.logDir = path.join(dataDir, 'logs');
    this.plan = this._readJson(this.planFile, null);
    this.pending = this._readJson(this.pendingFile, []);
    this.customTemplates = this._readJson(this.customTemplateFile, []);
    if (!Array.isArray(this.customTemplates)) this.customTemplates = [];
    this.customTemplates = this.customTemplates.filter((t) => t && typeof t.id === 'string' && typeof t.name === 'string' && Array.isArray(t.stages));
    this._normalizeLoadedPlan();
    this.state = {
      status: this.plan && this.plan.status === 'confirmed' ? 'ready' : this.plan && this.plan.plan && this.plan.plan.questions.length ? 'needs_input' : this.plan ? 'ready' : 'idle',
      phase: '', runId: null, message: '', progress: {}, counts: {},
      result: null, startedAt: null, updatedAt: Date.now(),
    };
    this.control = { pause: false, cancel: false };
    this.running = false;
    this.resolving = false;
    this._lastStateSave = 0;
    this._restoreState();
  }

  // 恢复上次运行记录：仅当与当前已确认方案匹配时。运行中崩溃 → 标记为中断，可重新扫描续做。
  _restoreState() {
    const saved = this._readJson(this.stateFile, null);
    if (!saved || !saved.status || !this.plan || saved.planHash !== this.plan.hash) return;
    const base = { phase: saved.phase || '', runId: saved.runId || null, counts: saved.counts || {}, progress: saved.progress || {}, result: saved.result || null, startedAt: saved.startedAt || null, updatedAt: saved.updatedAt || Date.now() };
    if (saved.status === 'running') {
      this.state = { ...this.state, ...base, status: 'interrupted', message: '上次整理中断（应用退出或崩溃）。可重新开始：会重新扫描并安全续做，已完成的不会重复处理。' };
    } else if (['completed', 'failed', 'paused', 'cancelled'].includes(saved.status)) {
      this.state = { ...this.state, ...base, status: saved.status, message: saved.message || '' };
    }
  }
  _saveState() {
    try {
      this._writeJson(this.stateFile, {
        status: this.state.status, phase: this.state.phase, runId: this.state.runId, message: this.state.message,
        progress: this.state.progress, counts: this.state.counts, result: this.state.result,
        startedAt: this.state.startedAt, updatedAt: this.state.updatedAt, planHash: this.plan ? this.plan.hash : null,
      });
    } catch {}
  }

  _readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }
  _writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  _savePlan() {
    this._writeJson(this.planFile, this.plan);
  }
  _savePending() {
    this._writeJson(this.pendingFile, this.pending);
  }
  _touch(patch = {}) {
    Object.assign(this.state, patch, { updatedAt: Date.now() });
    const now = Date.now();
    if (now - (this._lastStateSave || 0) > 2000) { this._lastStateSave = now; this._saveState(); }
  }
  _notifyChanged(ctx, scopeRoot = LIBRARY_ROOT) {
    try {
      this.onWorkspaceChanged(ctx, scopeRoot);
    } catch (e) {
      // 网盘操作已经完成；快照保存失败只记录，不把已完成的任务误报为失败。
      this._log('snapshot_sync_failed', { message: e.message });
    }
  }
  _log(event, data = {}) {
    const record = { ts: new Date().toISOString(), runId: this.state.runId, event, ...data };
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      fs.appendFileSync(path.join(this.logDir, `automation-${record.ts.slice(0, 10)}.jsonl`), JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {}
  }

  _normalizeLoadedPlan() {
    if (!this.plan || !this.plan.plan) return;
    const before = JSON.stringify(this.plan.plan);
    const template = this._allTemplates().find((t) => t.id === this.plan.templateId) || TEMPLATES.find((t) => t.id === 'conservative');
    const normalized = normalizePlan(this.plan.plan, { template, intent: this.plan.intent || '' });
    this.plan.plan = normalized;
    this.plan.hash = planHash(normalized);
    if (JSON.stringify(normalized) !== before) this._savePlan();
  }

  _allTemplates() {
    return [...TEMPLATES, ...this.customTemplates];
  }

  publicState() {
    return {
      ...this.state,
      plan: this.plan ? this._publicPlan() : null,
      pending: this.pending.filter((p) => p.status === 'open'),
      llm: require('./llm').publicConfig(this.getLlmConfig()),
      templates: this._allTemplates().map((t) => ({ id: t.id, version: t.version, name: t.name, description: t.description, risk: t.risk, intent: t.intent, stages: t.stages, custom: !!t.custom })),
    };
  }
  _publicPlan() {
    return { id: this.plan.id, status: this.plan.status, templateId: this.plan.templateId, intent: this.plan.intent, answers: this.plan.answers || [], plan: this.plan.plan, hash: this.plan.hash, createdAt: this.plan.createdAt, confirmedAt: this.plan.confirmedAt || null };
  }

  // ---------- 自定义模板 ----------
  _saveCustomTemplates() {
    this._writeJson(this.customTemplateFile, this.customTemplates);
  }
  saveTemplate({ planId, name, description = '' }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能保存模板');
    if (!this.plan || this.plan.id !== planId || this.plan.status !== 'confirmed') throw new Error('只有已确认的方案可以保存为模板');
    const p = this.plan.plan;
    const template = {
      id: 'custom-' + crypto.randomBytes(6).toString('hex'), version: 1, custom: true, risk: 'custom',
      name: cleanText(name, 40) || '自定义模板', description: cleanText(description, 200) || p.summary,
      intent: this.plan.intent, scope: { include: p.scope.include.slice(0, 30), exclude: [] }, stages: p.stages.slice(),
      keepRule: p.operations.dedupe.keepRule.slice(), llmAssist: { rename: p.operations.rename.llmAssist, classify: p.operations.classify.byTopic },
    };
    this.customTemplates.push(template);
    this._saveCustomTemplates();
    this._log('template_saved', { id: template.id });
    return template;
  }
  deleteTemplate({ id }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能删除模板');
    const before = this.customTemplates.length;
    this.customTemplates = this.customTemplates.filter((t) => t.id !== id);
    if (this.customTemplates.length === before) throw new Error('模板不存在');
    this._saveCustomTemplates();
    return { ok: true };
  }
  exportTemplates() {
    return { version: 1, exportedAt: new Date().toISOString(), templates: this.customTemplates };
  }
  importTemplates({ templates }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能导入模板');
    if (!Array.isArray(templates) || templates.length > 50) throw new Error('模板文件格式不正确或数量过多');
    const imported = [];
    for (const raw of templates) {
      if (!raw || typeof raw !== 'object') continue;
      const name = cleanText(raw.name, 40);
      const intent = cleanText(raw.intent, 4000);
      if (!name || !intent || !Array.isArray(raw.stages)) continue;
      const template = {
        id: 'custom-' + crypto.randomBytes(6).toString('hex'), version: 1, custom: true, risk: 'custom', name,
        description: cleanText(raw.description, 200) || '导入的自定义模板', intent,
        scope: { include: (Array.isArray(raw.scope?.include) ? raw.scope.include : ['**/*']).map((x) => cleanText(x, 200)).filter(Boolean).slice(0, 30), exclude: [] },
        stages: raw.stages.filter((s) => typeof s === 'string').slice(0, 20), keepRule: (Array.isArray(raw.keepRule) ? raw.keepRule : ['protected', 'shallower', 'older', 'fsid']).filter((x) => typeof x === 'string').slice(0, 8),
        llmAssist: { rename: !!raw.llmAssist?.rename, classify: !!raw.llmAssist?.classify },
      };
      // 用规范化流程校验导入内容；未知阶段和越界路径会被丢弃。
      const normalized = normalizePlan(planFromTemplate(template), { template, intent });
      template.stages = normalized.stages;
      template.scope.include = normalized.scope.include;
      template.keepRule = normalized.operations.dedupe.keepRule;
      imported.push(template);
    }
    if (!imported.length) throw new Error('没有可导入的有效模板');
    this.customTemplates.push(...imported);
    this._saveCustomTemplates();
    this._log('templates_imported', { count: imported.length });
    return { imported: imported.length };
  }

  // ---------- 意图与方案 ----------
  _context(root = LIBRARY_ROOT) {
    const snap = this.getSnapshot();
    if (!snap) return {};
    const files = snap.files.filter((f) => isUnder(f.path, root));
    const dirs = snap.dirs.filter((d) => isUnder(d.path, root));
    const outsideFiles = snap.files.filter((f) => !isUnder(f.path, WORKSPACE_ROOT)).length;
    const ext = new Map();
    for (const f of files) {
      const e = (f.name.match(/\.([A-Za-z0-9]+)$/) || [])[1];
      if (e) ext.set(e.toLowerCase(), (ext.get(e.toLowerCase()) || 0) + 1);
    }
    return {
      files: files.length,
      dirs: dirs.length,
      outsideFiles,
      topDirs: dirs.filter((d) => parentOf(d.path) === root).map((d) => d.name).slice(0, 100),
      extensions: [...ext.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40),
    };
  }

  _planPrompt(intent, template, context, answers) {
    return JSON.stringify({
      task: 'refine_organizing_plan',
      rules: {
        workspace: WORKSPACE_ROOT,
        library: LIBRARY_ROOT,
        topCategories: TOP_CATEGORIES,
        allowedStages: ['preflight', 'scan', 'dedupe', 'rename_numeric', 'rename_llm', 'classify_type', 'classify_topic', 'verify', 'report'],
        keepRules: ['protected', 'shallower', 'older', 'fsid'],
        forbidden: ['delete arbitrary files', 'delete by name', 'leave workspace', 'execute commands'],
      },
      userIntent: intent,
      template: { id: template.id, name: template.name, stages: template.stages, intent: template.intent },
      answers: answers || [],
      context,
      output: {
        summary: 'string', scope: { include: ['glob'], exclude: ['path or glob'] },
        operations: { dedupe: { enabled: true, keepRule: ['protected'] }, rename: { enabled: true, numericParent: true, llmAssist: true }, classify: { enabled: true, byType: true, byTopic: true, moveMixedFolders: false } },
        subcategories: ['string'], protectedPaths: ['absolute path under workspace'], assumptions: ['string'], questions: [{ id: 'string', question: 'string', options: ['string'], recommended: 'string', critical: true }], confidence: 0.9, unsupported: ['string'],
      },
      questionPolicy: '只有本地规则无法选择安全默认值、且答案会改变处理范围或导致不可逆错误时，才返回 critical=true 的问题。不要询问已经固定的资料库范围、默认保留顺序、默认受保护目录或混合文件夹规则。',
      dedupePolicy: '去重阶段会先隔离重复副本，复核保留文件后删除隔离副本；模型不能把去重描述成只记录候选，也不能改变每组至少保留一份的规则。',
    });
  }

  async createPlan({ intent = '', templateId = 'conservative', answers = [], planId } = {}) {
    if (this.running) throw new Error('整理任务正在运行，暂不能生成新方案');
    const template = this._allTemplates().find((t) => t.id === templateId) || this._allTemplates().find((t) => t.id === 'conservative');
    const cleanIntent = cleanText(intent, 4000);
    if (!cleanIntent) throw new Error('请先输入整理意图');
    const context = this._context(template.scope?.root === '/' ? '/' : LIBRARY_ROOT);
    let raw = null;
    let llmUsed = false;
    let llmError = null;
    const llm = new LlmClient(this.getLlmConfig());
    if (llm.enabled) {
      try {
        raw = await llm.requestJson({ system: SYSTEM_PROMPT, user: this._planPrompt(cleanIntent, template, context, answers), retries: 2 });
        llmUsed = true;
      } catch (e) {
        llmError = e.code || 'unknown';
      }
    }
    const local = buildLocalPlan(cleanIntent, template);
    const plan = normalizePlan(raw || local, { template, intent: cleanIntent });
    if (context.outsideFiles && template.scope?.root !== '/') plan.assumptions = [...new Set([...plan.assumptions, `工作区外还有 ${context.outsideFiles} 个文件；当前官方接口不能自动迁入，本次只处理工作区资料库。`])];
    if (!raw && llmError) plan.assumptions = [...new Set([...plan.assumptions, `大模型不可用，使用本地规则：${llmError}`])];
    if (answers.length) plan.assumptions = [...new Set([...plan.assumptions, '已根据补充回答更新方案'])];
    this.plan = {
      id: planId || crypto.randomBytes(8).toString('hex'), status: 'draft', templateId: template.id, intent: cleanIntent, answers: answers.map((a) => cleanText(a, 500)).filter(Boolean), plan,
      hash: planHash(plan), createdAt: Date.now(), confirmedAt: null, llmUsed,
    };
    this._savePlan();
    this._touch({ status: plan.questions.length ? 'needs_input' : 'ready', message: plan.questions.length ? '方案仍有待确认问题' : '方案已生成，等待确认' });
    this._log('plan_created', { planId: this.plan.id, templateId: template.id, llmUsed, questions: plan.questions.length });
    return this._publicPlan();
  }

  async answerPlan({ planId, answers = [] }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能修改方案');
    if (!this.plan || this.plan.id !== planId) throw new Error('方案不存在或已过期');
    const merged = [...(this.plan.answers || []), ...answers.map((a) => cleanText(a, 500)).filter(Boolean)];
    return this.createPlan({ intent: this.plan.intent, templateId: this.plan.templateId, answers: merged, planId });
  }

  updatePlan({ planId, patch = {} }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能修改方案');
    if (!this.plan || this.plan.id !== planId) throw new Error('方案不存在或已过期');
    if (this.plan.status === 'confirmed') throw new Error('方案已确认，如需修改请重新生成');
    const next = JSON.parse(JSON.stringify(this.plan.plan));
    if (patch.operations) next.operations = { ...next.operations, ...patch.operations };
    if (patch.protectedPaths) next.protectedPaths = patch.protectedPaths;
    if (patch.scope) next.scope = { ...next.scope, ...patch.scope };
    this.plan.plan = normalizePlan(next, { template: this._allTemplates().find((t) => t.id === this.plan.templateId), intent: this.plan.intent });
    this.plan.hash = planHash(this.plan.plan);
    this._savePlan();
    this._touch({ status: this.plan.plan.questions.length ? 'needs_input' : 'ready', message: '方案已修改，等待确认' });
    return this._publicPlan();
  }

  confirmPlan({ planId }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能确认方案');
    if (!this.plan || this.plan.id !== planId) throw new Error('方案不存在或已过期');
    if (this.plan.plan.questions.length) throw new Error('方案还有待确认问题');
    this.plan.status = 'confirmed';
    this.plan.confirmedAt = Date.now();
    this._savePlan();
    this._touch({ status: 'ready', message: '方案已确认，可以开始整理' });
    this._log('plan_confirmed', { planId, hash: this.plan.hash });
    return this._publicPlan();
  }

  discardPlan() {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，不能放弃方案');
    this.plan = null;
    for (const item of this.pending) if (item.status === 'open') item.status = 'cancelled';
    this._savePending();
    this._savePlan();
    this._touch({ status: 'idle', message: '已放弃当前方案' });
    this._log('plan_discarded');
    return { ok: true };
  }

  /** 只读预演：扫描工作区并估算将发生的操作，不移动、重命名或删除任何文件。 */
  async previewPlan({ planId }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能预演');
    if (!this.plan || this.plan.id !== planId) throw new Error('方案不存在或已过期');
    const { client } = this.getClient();
    const plan = this.plan.plan;
    const root = plan.scope.root || LIBRARY_ROOT;
    let ctx;
    try {
      ctx = await this._scan(client, root, { silent: true });
    } catch (e) {
      return { available: false, readOnly: true, message: e.message };
    }
    const samples = { duplicates: [], renames: [], moves: [] };
    const groups = new Map();
    for (const f of ctx.files) {
      if (!this._inScope(f, plan) || !f.md5 || !f.size) continue;
      const key = f.md5 + ':' + f.size;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    let duplicateGroups = 0;
    let duplicateExtras = 0;
    let duplicateBytes = 0;
    let ambiguous = 0;
    for (const candidates of groups.values()) {
      if (candidates.length < 2) continue;
      duplicateGroups++;
      const sorted = candidates.slice().sort((a, b) => {
        const ap = this._protected(a.path, plan) ? 0 : 1;
        const bp = this._protected(b.path, plan) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        if (this._depth(a.path) !== this._depth(b.path)) return this._depth(a.path) - this._depth(b.path);
        if ((a.ctime || 0) !== (b.ctime || 0)) return (a.ctime || 0) - (b.ctime || 0);
        return String(a.fs_id).localeCompare(String(b.fs_id));
      });
      const first = sorted[0];
      const second = sorted[1];
      if (first && second && this._protected(first.path, plan) === this._protected(second.path, plan) && this._depth(first.path) === this._depth(second.path) && (first.ctime || 0) === (second.ctime || 0)) ambiguous++;
      const extras = sorted.slice(1).filter((f) => !this._protected(f.path, plan));
      duplicateExtras += extras.length;
      duplicateBytes += extras.reduce((sum, f) => sum + f.size, 0);
      if (samples.duplicates.length < 20) samples.duplicates.push({ keeper: first.path, remove: extras.slice(0, 5).map((f) => f.path) });
    }

    const byParent = new Map();
    for (const f of ctx.files) {
      if (!this._inScope(f, plan) || this._protected(f.path, plan) || !/^\d+$/.test(f.name.replace(/\.[^.]+$/, ''))) continue;
      if (!byParent.has(f.parent)) byParent.set(f.parent, []);
      byParent.get(f.parent).push(f);
    }
    let numericRenames = 0;
    const existing = new Set(ctx.files.map((f) => f.path));
    for (const [parent, files] of byParent) {
      const parentName = baseName(parent);
      if (GENERIC_PARENTS.has(parentName.toLowerCase()) || /^\d+$/.test(parentName)) continue;
      const maxNumber = Math.max(...files.map((f) => Number(f.name.replace(/\.[^.]+$/, ''))));
      const width = Math.max(2, String(maxNumber).length);
      for (const f of files) {
        const dot = f.name.lastIndexOf('.');
        const ext = dot > 0 ? f.name.slice(dot) : '';
        const number = dot > 0 ? f.name.slice(0, dot) : f.name;
        const newName = cleanName(files.length === 1 ? parentName : parentName + ' - ' + String(Number(number)).padStart(width, '0')) + ext;
        if (!newName || newName === f.name || existing.has(joinPath(parent, newName))) continue;
        existing.add(joinPath(parent, newName));
        numericRenames++;
        if (samples.renames.length < 20) samples.renames.push({ from: f.path, to: joinPath(parent, newName) });
      }
    }
    const llmRenameCandidates = ctx.files.filter((f) => this._inScope(f, plan) && !this._protected(f.path, plan) && GENERIC_FILE_STEM.test(f.name.replace(/\.[^.]+$/, '')) && !GENERIC_PARENTS.has(baseName(f.parent).toLowerCase())).length;

    const dirs = ctx.dirs.filter((d) => isUnder(d.path, root) && !isUnder(d.path, QUARANTINE_ROOT));
    const children = new Map();
    for (const d of dirs) { if (!children.has(d.parent)) children.set(d.parent, []); children.get(d.parent).push(d); }
    const filesByParent = new Map();
    for (const f of ctx.files) { if (!filesByParent.has(f.parent)) filesByParent.set(f.parent, []); filesByParent.get(f.parent).push(f); }
    const filesMemo = new Map();
    const filesOf = (dir) => { if (filesMemo.has(dir)) return filesMemo.get(dir); const all = [...(filesByParent.get(dir) || [])]; for (const child of children.get(dir) || []) all.push(...filesOf(child.path)); filesMemo.set(dir, all); return all; };
    const labelsMemo = new Map();
    const labelsOf = (dir) => { if (labelsMemo.has(dir)) return labelsMemo.get(dir); const labels = new Set(filesOf(dir).map((f) => f.label || '其他')); labelsMemo.set(dir, labels); return labels; };
    let classifyUnits = 0;
    for (const d of dirs.slice().sort((a, b) => this._depth(a.path) - this._depth(b.path))) {
      const labels = labelsOf(d.path);
      if (labels.size !== 1) continue;
      const unitFiles = filesOf(d.path);
      if (!unitFiles.length || unitFiles.some((f) => !this._inScope(f, plan) || this._protected(f.path, plan))) continue;
      const parentLabels = d.parent === root ? new Set() : labelsOf(d.parent);
      if (parentLabels.size === 1 && [...parentLabels][0] === [...labels][0]) continue;
      classifyUnits++;
      if (samples.moves.length < 20) samples.moves.push({ from: d.path, category: [...labels][0] });
    }
    const rootFiles = ctx.files.filter((f) => f.parent === root && this._inScope(f, plan) && !this._protected(f.path, plan)).length;
    return {
      available: true, readOnly: true, scannedAt: Date.now(), files: ctx.files.length, dirs: ctx.dirs.length,
      dedupe: { groups: duplicateGroups, extras: duplicateExtras, bytes: duplicateBytes, ambiguous },
      rename: { numeric: numericRenames, llmCandidates: llmRenameCandidates },
      classify: { units: classifyUnits, rootFiles },
      samples,
      notes: ['预演只读取工作区，不会修改网盘。', '实际执行时仍会重新扫描并再次校验。'],
    };
  }

  // ---------- 运行控制 ----------
  start({ planId }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行');
    if (this.isScanRunning()) throw new Error('全盘扫描正在进行，请等待扫描结束后再开始整理');
    if (!this.plan || this.plan.id !== planId) throw new Error('方案不存在或已过期');
    if (this.plan.status !== 'confirmed') throw new Error('请先确认方案');
    if (this.plan.hash !== planHash(this.plan.plan)) throw new Error('方案校验失败，请重新确认');
    this.control = { pause: false, cancel: false };
    this.running = true;
    this._run(this.plan.plan).catch(() => {});
    return { started: true, runId: this.state.runId };
  }
  pause() {
    if (this.running) this.control.pause = true;
    return { ok: true };
  }
  cancel() {
    if (this.running) this.control.cancel = true;
    return { ok: true };
  }
  _checkControl() {
    if (this.control.cancel) throw new ControlSignal('cancelled');
    if (this.control.pause) throw new ControlSignal('paused');
  }
  _phase(phase, progress = {}) {
    this._touch({ phase, progress: { ...this.state.progress, ...progress } });
    this._saveState();
  }

  async _run(plan) {
    const runId = crypto.randomBytes(6).toString('hex');
    this.state = { status: 'running', phase: 'preflight', runId, message: '', progress: {}, counts: {}, result: null, startedAt: Date.now(), updatedAt: Date.now() };
    this._saveState();
    this._log('run_started', { planHash: this.plan.hash });
    let ctx = null;
    try {
      const { client } = this.getClient();
      const llm = new LlmClient(this.getLlmConfig());
      await client.ensureDir(LIBRARY_ROOT);
      await client.ensureDir(QUARANTINE_ROOT);
      await this._recoverQuarantine(client);
      this._phase('scan', { done: 0, dirs: 0, files: 0 });
      ctx = await this._scan(client, plan.scope.root);
      if (ctx.errors && ctx.errors.length) {
        this.state.counts.scanErrors = ctx.errors.length;
        this._log('scan_partial', { errors: ctx.errors.slice(0, 50) });
        this._touch({ message: `有 ${ctx.errors.length} 个目录扫描失败，已跳过并继续处理其余部分` });
      }
      if (!ctx.files.length && !ctx.dirs.length) {
        const result = { files: 0, dirs: 0, ...this.state.counts, pending: this.pending.filter((p) => p.status === 'open').length };
        this._touch({ status: 'completed', phase: 'report', message: '资料库为空，未执行任何操作。工作区外文件不会自动迁入。', result });
        this._log('run_completed', result);
        return;
      }
      if (plan.operations.dedupe.enabled) await this._dedupe(client, ctx, plan, llm);
      if (plan.operations.rename.enabled) {
        if (plan.operations.rename.numericParent) await this._renameNumeric(client, ctx, plan);
        if (plan.operations.rename.llmAssist) await this._renameWithLlm(client, ctx, plan, llm);
      }
      if (plan.operations.classify.enabled) await this._classify(client, ctx, plan, llm);
      this._phase('verify', { files: ctx.files.length, dirs: ctx.dirs.length });
      for (const item of [...ctx.files, ...ctx.dirs]) this._assertOperationPath(item.path);
      this._log('verify', { files: ctx.files.length, dirs: ctx.dirs.length });
      const result = { files: ctx.files.length, dirs: ctx.dirs.length, ...this.state.counts, pending: this.pending.filter((p) => p.status === 'open').length };
      this._touch({ status: 'completed', phase: 'report', message: '整理完成', result });
      this._log('run_completed', result);
    } catch (e) {
      if (e instanceof ControlSignal) {
        this._touch({ status: e.kind === 'paused' ? 'paused' : 'cancelled', message: e.kind === 'paused' ? '已暂停，可重新开始' : '已取消' });
        this._log('run_' + e.kind);
      } else {
        this._touch({ status: 'failed', message: e.message || '整理失败' });
        this._log('run_failed', { message: e.message, errno: e.errno });
      }
    } finally {
      if (ctx) this._notifyChanged(ctx, plan.scope.root);
      this.running = false;
      this._savePending();
      this._saveState();
    }
  }

  async _scan(client, root = LIBRARY_ROOT, { silent = false } = {}) {
    const files = [];
    const dirs = [];
    const queue = [root];
    const inFlight = new Set();
    const errors = [];
    const worker = async () => {
      while (queue.length) {
        this._checkControl();
        const dir = queue.shift();
        inFlight.add(dir);
        try {
          let attempt = 0;
          let items;
          for (;;) {
            try {
              items = await client.listAll(dir);
              break;
            } catch (e) {
              attempt++;
              if (e instanceof BaiduApiError && isRetryableErrno(e.errno) && attempt <= 3) {
                await sleep(1500 * attempt);
                continue;
              }
              throw e;
            }
          }
          for (const it of items) {
            it.parent = dir;
            it.label = classify(it.category, it.name);
            if (it.isdir) { dirs.push(it); queue.push(it.path); } else files.push(it);
          }
        } catch (e) {
          errors.push({ path: dir, message: e.message });
        }
        inFlight.delete(dir);
        if (!silent) this._phase('scan', { done: files.length + dirs.length, dirs: dirs.length, files: files.length, pending: queue.length + inFlight.size });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // 个别目录失败不中止整个大任务：跳过失败目录，继续处理已成功扫描的部分，并把错误上报。
    return { files, dirs, errors };
  }

  _inScope(file, plan) {
    const root = plan.scope.root || LIBRARY_ROOT;
    if (!isUnder(file.path, root) || isUnder(file.path, QUARANTINE_ROOT)) return false;
    const rel = relativeTo(file.path, root);
    const match = (pattern) => pattern.startsWith('/') ? isUnder(file.path, pattern) : globToRegExp(pattern).test(rel);
    if (plan.scope.exclude.some(match)) return false;
    return plan.scope.include.some(match);
  }
  _protected(pathValue, plan) {
    return plan.protectedPaths.some((p) => isUnder(pathValue, p));
  }

  _assertOperationPath(p) {
    if (typeof p !== 'string' || !p.startsWith('/') || p.includes('//') || p.split('/').includes('..')) {
      throw new Error(`自动整理拒绝非法路径：${p}`);
    }
    const allowed = this.getAuthorizedPaths() || [];
    if (allowed.length && !allowed.some((a) => a === '/' || p === a || p.startsWith(a.replace(/\/$/, '') + '/'))) {
      throw new Error(`路径不在当前授权范围内：${p}`);
    }
  }

  async _applyBatch(client, opera, items, describe) {
    for (const item of items) {
      const payload = item.payload;
      const source = typeof payload === 'string' ? payload : payload.path;
      this._assertOperationPath(source);
      if (payload && typeof payload !== 'string' && payload.dest) this._assertOperationPath(payload.dest);
    }
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < items.length; i += BATCH) {
      this._checkControl();
      const batch = items.slice(i, i + BATCH);
      const pathOf = (x) => x.path || (x.payload && x.payload.path);
      // 调用一批并做整批退避重试；网络超时等非明确限流错误不重试，避免重复写入。
      const runChunk = async (chunk) => {
        let result = null;
        let batchError = null;
        for (let attempt = 0; attempt <= 3; attempt++) {
          try {
            result = await client.filemanager(opera, chunk.map((x) => x.payload));
            batchError = null;
            break;
          } catch (e) {
            batchError = e;
            if (e instanceof BaiduApiError && isRetryableErrno(e.errno) && attempt < 3) {
              await sleep(1500 * (attempt + 1));
              continue;
            }
            break;
          }
        }
        return { result, batchError };
      };
      const outcomes = new Array(batch.length).fill(null);
      const applyRes = (idxList, res, err) => {
        const info = res && Array.isArray(res.info) ? res.info : [];
        for (let k = 0; k < idxList.length; k++) {
          const r = info[k];
          if (err) outcomes[idxList[k]] = { ok: false, message: err.message };
          else if (!r) outcomes[idxList[k]] = { ok: false, message: '结果未确认' };
          else if (r.errno !== 0) outcomes[idxList[k]] = { ok: false, errno: r.errno, message: describeErrno(r.errno) };
          else outcomes[idxList[k]] = { ok: true };
        }
      };
      const allIdx = batch.map((_, j) => j);
      const first = await runChunk(batch);
      applyRes(allIdx, first.result, first.batchError);
      // 单项级频控/任务冲突（info[j].errno）只重试失败子集，避免误报并减少对成功项的重复请求。
      let pending = allIdx.filter((j) => !outcomes[j].ok && isRetryableErrno(outcomes[j].errno));
      for (let round = 1; round <= 3 && pending.length; round++) {
        await sleep(1500 * round);
        const retryItems = pending.map((j) => batch[j]);
        const r2 = await runChunk(retryItems);
        applyRes(pending, r2.result, r2.batchError);
        pending = pending.filter((j) => !outcomes[j].ok && isRetryableErrno(outcomes[j].errno));
      }
      const succeeded = [];
      const failedItems = [];
      for (let j = 0; j < batch.length; j++) {
        if (outcomes[j] && outcomes[j].ok) { batch[j].after && batch[j].after(); succeeded.push(batch[j]); }
        else failedItems.push({ path: pathOf(batch[j]), message: (outcomes[j] && outcomes[j].message) || '结果缺失' });
      }
      okCount += succeeded.length;
      failCount += failedItems.length;
      if (succeeded.length) this._log(opera, { count: succeeded.length, paths: succeeded.map((x) => x.path || x.payload.path) });
      if (failedItems.length) this._recordFailures(failedItems);
    }
    this.state.counts.failed = (this.state.counts.failed || 0) + failCount;
    return { ok: okCount, failed: failCount };
  }

  _recordFailures(list) {
    if (!this.state.failures) this.state.failures = [];
    for (const f of list) {
      if (this.state.failures.length < 200) this.state.failures.push(f);
      this._log('op_failed', f);
    }
  }

  _quarantineRecords() {
    const records = new Map();
    try {
      for (const file of fs.readdirSync(this.logDir).filter((f) => f.endsWith('.jsonl')).sort()) {
        for (const line of fs.readFileSync(path.join(this.logDir, file), 'utf8').split('\n')) {
          try {
            const record = JSON.parse(line);
            if (record.event !== 'quarantine' || !Array.isArray(record.items)) continue;
            for (const item of record.items) if (item.quarantine) records.set(item.quarantine, { keeper: record.keeper, original: item.original, key: record.key });
          } catch {}
        }
      }
    } catch {}
    return records;
  }

  async _findByPath(client, target) {
    try {
      return (await client.listAll(parentOf(target))).find((x) => x.path === target) || null;
    } catch {
      return null;
    }
  }

  /** 应用上次异常退出时，隔离区可能已有副本；只有日志能证明保留文件仍在时才继续删除。 */
  async _recoverQuarantine(client) {
    const records = this._quarantineRecords();
    let quarantine;
    try {
      quarantine = await this._scan(client, QUARANTINE_ROOT);
    } catch (e) {
      this._log('quarantine_recovery_skipped', { message: e.message });
      return;
    }
    for (const file of quarantine.files) {
      const record = records.get(file.path);
      const already = this.pending.some((p) => p.status === 'open' && p.payload && p.payload.path === file.path);
      if (!record) {
        if (!already) this._addPending({ kind: 'quarantine_unknown', title: '隔离区文件缺少记录', description: '无法证明该文件对应哪一份保留文件，因此不会自动删除。', payload: { path: file.path }, options: [{ id: 'skip', label: '保持隔离并跳过' }] });
        continue;
      }
      const keeper = await this._findByPath(client, record.keeper);
      if (!keeper) {
        if (!already) this._addPending({ kind: 'keeper_missing', title: '隔离区对应保留文件不存在', description: '保留文件无法确认，隔离副本不会删除。', payload: { path: file.path, keeper: record.keeper }, options: [{ id: 'skip', label: '保持隔离并跳过' }] });
        continue;
      }
      await this._applyBatch(client, 'delete', [{ path: file.path, payload: file.path }], '恢复隔离区');
      this._log('quarantine_recovered', { path: file.path, keeper: record.keeper });
    }
  }

  // ---------- 去重 ----------
  async _dedupe(client, ctx, plan, llm) {
    this._phase('dedupe', { groups: 0, processed: 0 });
    const groups = new Map();
    for (const f of ctx.files) {
      if (!this._inScope(f, plan) || !f.md5 || !f.size) continue;
      const key = f.md5 + ':' + f.size;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    const runId = this.state.runId;
    for (const [key, candidates] of groups) {
      if (candidates.length < 2) continue;
      this._checkControl();
      this._phase('dedupe', { groups: groups.size, processed: this.state.counts.deduped || 0 });
      const keeper = await this._chooseKeeper(candidates, plan, llm, key);
      if (!keeper) continue;
      const extras = candidates.filter((f) => f !== keeper && !this._protected(f.path, plan));
      if (!extras.length) continue;
      const scopeRoot = plan.scope.root;
      const moves = [];
      for (const f of extras) {
        const dest = quarantineDest(runId, f.path, scopeRoot);
        try { await client.ensureDir(dest); } catch (e) { this._recordFailures([{ path: f.path, message: '创建隔离目录失败：' + e.message }]); continue; }
        moves.push({ path: f.path, payload: { path: f.path, dest, newname: f.name }, after: () => { f.originalPath = f.path; f.quarantine = joinPath(dest, f.name); } });
      }
      await this._applyBatch(client, 'move', moves, '移入隔离区');
      // 只处理成功移入隔离区的副本；未移动的留在原处，绝不删除。
      const moved = extras.filter((f) => f.quarantine);
      const notMoved = extras.filter((f) => !f.quarantine);
      if (notMoved.length) this._addPending({ kind: 'quarantine_orphan', title: '部分副本未移入隔离区', description: '这些副本移动失败，仍留在原处，未被删除。', payload: { paths: notMoved.map((f) => f.path), keeper: keeper.path, key }, options: [{ id: 'skip', label: '保持现状并跳过' }] });
      if (!moved.length) continue;
      for (const f of moved) {
        f.path = f.quarantine;
        f.name = baseName(f.path);
        f.parent = parentOf(f.path);
      }
      this._log('quarantine', { key, keeper: keeper.path, items: moved.map((f) => ({ original: f.originalPath || f.path, quarantine: f.quarantine })) });
      const stillThere = await this._findFile(client, keeper);
      if (!stillThere) {
        await this._restore(client, moved);
        this._addPending({ kind: 'keeper_missing', title: '保留文件无法确认', description: `重复组 ${key} 的保留文件已不存在，隔离副本未删除。`, payload: { key, keeper: this._fileInfo(keeper), extras: moved.map((f) => this._fileInfo(f)) }, options: [{ id: 'skip', label: '保持隔离并跳过' }] });
        continue;
      }
      const deletes = moved.map((f) => ({ path: f.quarantine, payload: f.quarantine, after: () => { f.deleted = true; } }));
      await this._applyBatch(client, 'delete', deletes, '删除重复副本');
      for (const f of moved) {
        if (!f.deleted) continue;
        ctx.files.splice(ctx.files.indexOf(f), 1);
        this.state.counts.deduped = (this.state.counts.deduped || 0) + 1;
        this.state.counts.freed = (this.state.counts.freed || 0) + f.size;
      }
      const notDeleted = moved.filter((f) => !f.deleted);
      if (notDeleted.length) this._addPending({ kind: 'quarantine_orphan', title: '隔离区副本删除失败', description: '这些副本已移入隔离区但删除未完成；保留文件未被删除。', payload: { paths: notDeleted.map((f) => f.quarantine), keeper: keeper.path, key }, options: [{ id: 'skip', label: '保持隔离并跳过' }] });
      this._log('dedupe_group', { key, keeper: keeper.path, removed: moved.filter((f) => f.deleted).map((f) => f.path) });
    }
  }

  _fileInfo(f) {
    return { fs_id: f.fs_id, path: f.path, name: f.name, size: f.size, md5: f.md5, ctime: f.ctime };
  }
  async _findFile(client, file) {
    try {
      const items = await client.listAll(parentOf(file.path));
      return items.find((x) => String(x.fs_id) === String(file.fs_id) && x.size === file.size && x.md5 === file.md5) || null;
    } catch {
      return null;
    }
  }
  async _restore(client, files) {
    for (const f of files) {
      const original = f.originalPath || f.path;
      const dest = parentOf(original);
      try {
        await client.ensureDir(dest);
        let moved = false;
        for (let attempt = 0; attempt <= 3 && !moved; attempt++) {
          try {
            const res = await client.filemanager('move', [{ path: f.quarantine, dest, newname: baseName(original) }]);
            const itemRes = res && Array.isArray(res.info) ? res.info[0] : null;
            if (itemRes && Number(itemRes.errno || 0) !== 0) {
              if (isRetryableErrno(itemRes.errno) && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
              throw new Error(describeErrno(itemRes.errno));
            }
            moved = true;
          } catch (e) {
            if (e instanceof BaiduApiError && isRetryableErrno(e.errno) && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
            throw e;
          }
        }
        f.path = original;
        f.name = baseName(original);
        f.parent = dest;
        delete f.quarantine;
      } catch (e) {
        // 单个还原失败不中止其余；该副本留在隔离区（下次运行可恢复），并记录失败。
        this._recordFailures([{ path: f.quarantine, message: '还原失败：' + e.message }]);
        this._log('restore_failed', { path: f.quarantine, original, message: e.message });
      }
    }
  }
  _depth(p) {
    return p.split('/').filter(Boolean).length;
  }
  async _chooseKeeper(candidates, plan, llm, key) {
    const rules = (plan.operations.dedupe.keepRule && plan.operations.dedupe.keepRule.length) ? plan.operations.dedupe.keepRule : ['protected', 'shallower', 'older', 'fsid'];
    const cmpWith = (list) => (a, b) => {
      for (const r of list) {
        let d = 0;
        if (r === 'protected') d = (this._protected(a.path, plan) ? 0 : 1) - (this._protected(b.path, plan) ? 0 : 1);
        else if (r === 'shallower') d = this._depth(a.path) - this._depth(b.path);
        else if (r === 'older') d = (a.ctime || 0) - (b.ctime || 0);
        else if (r === 'newer') d = (b.ctime || 0) - (a.ctime || 0);
        else if (r === 'larger') d = (b.size || 0) - (a.size || 0);
        else if (r === 'smaller') d = (a.size || 0) - (b.size || 0);
        else if (r === 'fsid') d = String(a.fs_id).localeCompare(String(b.fs_id));
        if (d) return d;
      }
      return 0;
    };
    const sorted = candidates.slice().sort(cmpWith(rules));
    const first = sorted[0];
    const second = sorted[1];
    // fsid 只是排序兜底，不算“有意义差异”；其余规则都相同才视为需要人工判断的平局。
    const meaningfulTie = first && second && cmpWith(rules.filter((r) => r !== 'fsid'))(first, second) === 0;
    if (!meaningfulTie) return first;
    if (llm.enabled) {
      try {
        const answer = await llm.requestJson({ system: SYSTEM_PROMPT, user: JSON.stringify({ task: 'choose_keeper', key, candidates: sorted.slice(0, 20).map((f) => this._fileInfo(f)), output: { keeperFsid: 'string', confidence: 0.9, reason: 'string' } }), retries: 1 });
        const chosen = sorted.find((f) => String(f.fs_id) === String(answer.keeperFsid));
        if (chosen && Number(answer.confidence) >= 0.8) return chosen;
      } catch {}
    }
    this._addPending({ kind: 'keeper', title: '无法判断保留哪一份', description: `重复组 ${key} 的候选文件条件相同，继续删除可能保留错误副本。`, payload: { key, candidates: sorted.map((f) => this._fileInfo(f)), plan: { scope: plan.scope, protectedPaths: plan.protectedPaths } }, options: sorted.map((f) => ({ id: 'keep:' + f.fs_id, label: f.path })) });
    return null;
  }

  // ---------- 重命名 ----------
  async _renameNumeric(client, ctx, plan) {
    this._phase('rename_numeric', { candidates: 0, renamed: 0 });
    const byParent = new Map();
    for (const f of ctx.files) {
      if (!this._inScope(f, plan) || this._protected(f.path, plan)) continue;
      if (!/^\d+$/.test(f.name.replace(/\.[^.]+$/, ''))) continue;
      if (!byParent.has(f.parent)) byParent.set(f.parent, []);
      byParent.get(f.parent).push(f);
    }
    const existing = new Set(ctx.files.map((f) => f.path));
    const renames = [];
    for (const [parent, files] of byParent) {
      const parentName = baseName(parent);
      if (GENERIC_PARENTS.has(parentName.toLowerCase()) || /^\d+$/.test(parentName)) continue;
      const maxNumber = Math.max(...files.map((f) => Number(f.name.replace(/\.[^.]+$/, ''))));
      const width = Math.max(2, String(maxNumber).length);
      for (const f of files) {
        const dot = f.name.lastIndexOf('.');
        const ext = dot > 0 ? f.name.slice(dot) : '';
        const number = dot > 0 ? f.name.slice(0, dot) : f.name;
        const stem = files.length === 1 ? parentName : parentName + ' - ' + String(Number(number)).padStart(width, '0');
        const newName = cleanName(stem) + ext;
        const target = joinPath(parent, newName);
        if (!newName || newName === f.name || existing.has(target)) continue;
        existing.add(target);
        renames.push({ path: f.path, payload: { path: f.path, newname: newName }, after: () => { existing.delete(f.path); f.path = target; f.name = newName; existing.add(target); } });
      }
    }
    this._phase('rename_numeric', { candidates: renames.length, renamed: 0 });
    const renameResult = await this._applyBatch(client, 'rename', renames, '重命名');
    this.state.counts.renamed = (this.state.counts.renamed || 0) + renameResult.ok;
    this._phase('rename_numeric', { candidates: renames.length, renamed: renames.length });
  }

  async _renameWithLlm(client, ctx, plan, llm) {
    if (!llm.enabled) return;
    const candidates = ctx.files.filter((f) => this._inScope(f, plan) && !this._protected(f.path, plan) && GENERIC_FILE_STEM.test(f.name.replace(/\.[^.]+$/, '')) && !GENERIC_PARENTS.has(baseName(f.parent).toLowerCase()));
    if (!candidates.length) return;
    const existing = new Set(ctx.files.map((f) => f.path));
    for (let i = 0; i < candidates.length && llm.remaining > 0; i += llm.cfg.batchSize) {
      this._checkControl();
      const batch = candidates.slice(i, i + llm.cfg.batchSize);
      let answer;
      try {
        answer = await llm.requestJson({ system: SYSTEM_PROMPT, user: JSON.stringify({ task: 'suggest_renames', items: batch.map((f) => ({ path: f.path, name: f.name, parent: baseName(f.parent), siblings: ctx.files.filter((x) => x.parent === f.parent && x !== f).slice(0, 20).map((x) => x.name) })), output: { items: [{ path: 'string', suggestedName: 'string', confidence: 0.9, reason: 'string' }] } }), retries: 1 });
      } catch (e) {
        this._log('llm_rename_skipped', { message: e.message });
        continue;
      }
      const suggestions = new Map((Array.isArray(answer.items) ? answer.items : []).map((x) => [x.path, x]));
      const renames = [];
      for (const f of batch) {
        const s = suggestions.get(f.path);
        if (!s || Number(s.confidence) < 0.85) continue;
        const newName = cleanName(s.suggestedName);
        const target = joinPath(f.parent, newName);
        if (!newName || newName === f.name || existing.has(target) || extensionOf(newName) !== extensionOf(f.name)) continue;
        existing.add(target);
        renames.push({ path: f.path, payload: { path: f.path, newname: newName }, after: () => { existing.delete(f.path); f.path = target; f.name = newName; existing.add(target); } });
      }
      const llmRenameResult = await this._applyBatch(client, 'rename', renames, '大模型辅助重命名');
      this.state.counts.renamed = (this.state.counts.renamed || 0) + llmRenameResult.ok;
    }
  }

  // ---------- 分类 ----------
  async _classify(client, ctx, plan, llm) {
    this._phase('classify', { units: 0, moved: 0 });
    const root = plan.scope.root || LIBRARY_ROOT;
    const dirs = ctx.dirs.filter((d) => isUnder(d.path, root) && !isUnder(d.path, QUARANTINE_ROOT));
    const children = new Map();
    for (const d of dirs) {
      if (!children.has(d.parent)) children.set(d.parent, []);
      children.get(d.parent).push(d);
    }
    const filesByParent = new Map();
    for (const f of ctx.files) {
      if (!filesByParent.has(f.parent)) filesByParent.set(f.parent, []);
      filesByParent.get(f.parent).push(f);
    }
    const filesMemo = new Map();
    const filesOf = (dir) => {
      if (filesMemo.has(dir)) return filesMemo.get(dir);
      const all = [...(filesByParent.get(dir) || [])];
      for (const child of children.get(dir) || []) all.push(...filesOf(child.path));
      filesMemo.set(dir, all);
      return all;
    };
    const memo = new Map();
    const labelsOf = (dir) => {
      if (memo.has(dir)) return memo.get(dir);
      const labels = new Set(filesOf(dir).map((f) => f.label || '其他'));
      memo.set(dir, labels);
      return labels;
    };
    const units = [];
    const sorted = dirs.slice().sort((a, b) => this._depth(a.path) - this._depth(b.path));
    for (const d of sorted) {
      const labels = labelsOf(d.path);
      if (labels.size !== 1) continue;
      const unitFiles = filesOf(d.path);
      // 只有整个目录都落在方案范围内且不含受保护文件时才整体移动，避免把排除项带走。
      if (!unitFiles.length || unitFiles.some((f) => !this._inScope(f, plan) || this._protected(f.path, plan))) continue;
      const parentLabels = d.parent === root ? new Set() : labelsOf(d.parent);
      if (parentLabels.size === 1 && [...parentLabels][0] === [...labels][0]) continue;
      units.push({ path: d.path, name: d.name, category: [...labels][0] });
    }
    const rootFiles = ctx.files.filter((f) => f.parent === root && this._inScope(f, plan) && !this._protected(f.path, plan));
    this._phase('classify', { units: units.length + rootFiles.length, moved: 0 });

    const topic = new Map();
    if (plan.operations.classify.byTopic && llm.enabled) {
      const docs = units.filter((u) => u.category === '文档');
      for (let i = 0; i < docs.length && llm.remaining > 0; i += llm.cfg.batchSize) {
        const batch = docs.slice(i, i + llm.cfg.batchSize);
        try {
          const answer = await llm.requestJson({ system: SYSTEM_PROMPT, user: JSON.stringify({ task: 'classify_folders', allowed: plan.subcategories, items: batch.map((u) => ({ path: u.path, name: u.name, files: ctx.files.filter((f) => isUnder(f.path, u.path)).slice(0, 20).map((f) => f.name) })), output: { items: [{ path: 'string', subcategory: 'string', confidence: 0.9, reason: 'string' }] } }), retries: 1 });
          for (const item of Array.isArray(answer.items) ? answer.items : []) {
            const subcategory = cleanName(item.subcategory, 40);
            if (Number(item.confidence) >= 0.8 && subcategory && plan.subcategories.includes(subcategory)) topic.set(item.path, subcategory);
          }
        } catch (e) {
          this._log('llm_classify_skipped', { message: e.message });
        }
      }
    }

    const existing = new Set([...ctx.files.map((f) => f.path), ...ctx.dirs.map((d) => d.path)]);
    const moves = [];
    for (const unit of units) {
      if (this._protected(unit.path, plan)) continue;
      const category = TOP_CATEGORIES.includes(unit.category) ? unit.category : '其他';
      const suggested = topic.get(unit.path);
      const sub = suggested && plan.subcategories.includes(suggested) ? suggested : '';
      const rel = relativeTo(unit.path, root);
      const baseRel = rel === category ? '' : rel.startsWith(category + '/') ? rel.slice(category.length + 1) : rel;
      const target = joinPath(root, category + (sub ? '/' + sub : '') + (baseRel ? '/' + baseRel : ''));
      if (target === unit.path || existing.has(target)) continue;
      const dest = parentOf(target);
      try { await client.ensureDir(dest); } catch (e) { this._recordFailures([{ path: unit.path, message: '创建分类目录失败：' + e.message }]); continue; }
      existing.add(target);
      moves.push({ path: unit.path, payload: { path: unit.path, dest, newname: unit.name }, after: () => this._moveInMemory(ctx, unit.path, target) });
    }
    for (const f of rootFiles) {
      const category = TOP_CATEGORIES.includes(f.label) ? f.label : '其他';
      const target = joinPath(root, category + '/' + f.name);
      if (existing.has(target)) continue;
      try { await client.ensureDir(parentOf(target)); } catch (e) { this._recordFailures([{ path: f.path, message: '创建分类目录失败：' + e.message }]); continue; }
      existing.add(target);
      moves.push({ path: f.path, payload: { path: f.path, dest: parentOf(target), newname: f.name }, after: () => this._moveInMemory(ctx, f.path, target) });
    }
    const classifyResult = await this._applyBatch(client, 'move', moves, '分类移动');
    this.state.counts.classified = (this.state.counts.classified || 0) + classifyResult.ok;
    this._phase('classify', { units: units.length + rootFiles.length, moved: moves.length });
  }

  _moveInMemory(ctx, oldPath, newPath) {
    for (const list of [ctx.files, ctx.dirs]) {
      for (const item of list) {
        if (item.path === oldPath || item.path.startsWith(oldPath + '/')) {
          item.path = newPath + item.path.slice(oldPath.length);
          item.name = baseName(item.path);
          item.parent = parentOf(item.path);
        }
      }
    }
  }

  // ---------- 待确认 ----------
  _addPending(item) {
    const pending = { id: crypto.randomBytes(6).toString('hex'), status: 'open', createdAt: Date.now(), ...item };
    this.pending.push(pending);
    this._savePending();
    this._log('pending_created', { id: pending.id, kind: pending.kind });
    return pending;
  }
  async resolvePending({ id, choice }) {
    if (this.running || this.resolving) throw new Error('整理任务正在运行，暂不能处理待确认事项');
    const item = this.pending.find((p) => p.id === id && p.status === 'open');
    if (!item) throw new Error('待确认事项不存在或已处理');
    const option = item.options.find((o) => o.id === choice);
    if (!option) throw new Error('无效的处理选项');
    this.resolving = true;
    item.status = 'processing';
    this._savePending();
    let changed = null;
    try {
      if (item.kind === 'keeper' && choice.startsWith('keep:')) {
        const { client } = this.getClient();
        // 待确认期间文件可能已被重命名或移动，因此按文件 ID 重新扫描，不能使用旧路径直接操作。
        changed = await this._scan(client, item.payload.plan?.scope?.root || LIBRARY_ROOT);
        const current = new Map(changed.files.map((f) => [String(f.fs_id), f]));
        const keyOf = (f) => f.md5 + ':' + f.size;
        const keeper = current.get(choice.slice(5));
        if (!keeper || keyOf(keeper) !== item.payload.key) throw new Error('保留文件不存在或内容已变化，未执行删除');
        const plan = item.payload.plan || { scope: { include: ['**/*'], exclude: [] }, protectedPaths: [] };
        const candidates = item.payload.candidates.map((f) => current.get(String(f.fs_id)));
        if (candidates.some((f) => !f || keyOf(f) !== item.payload.key)) throw new Error('部分重复副本不存在或内容已变化，未执行删除');
        // 重新应用范围和保护目录，人工确认不能扩大自动整理的权限。
        const extras = candidates.filter((f) => f !== keeper && this._inScope(f, plan) && !this._protected(f.path, plan));
        if (extras.length) {
          const runId = 'pending-' + item.id;
          const scopeRoot = item.payload.plan?.scope?.root || LIBRARY_ROOT;
          const moves = [];
          for (const f of extras) {
            const dest = quarantineDest(runId, f.path, scopeRoot);
            try { await client.ensureDir(dest); } catch (e) { this._recordFailures([{ path: f.path, message: '创建隔离目录失败：' + e.message }]); continue; }
            moves.push({ path: f.path, payload: { path: f.path, dest, newname: f.name }, after: () => { f.originalPath = f.path; f.quarantine = joinPath(dest, f.name); } });
          }
          await this._applyBatch(client, 'move', moves, '移入隔离区');
          const moved = extras.filter((f) => f.quarantine);
          const notMoved = extras.filter((f) => !f.quarantine);
          if (notMoved.length) this._addPending({ kind: 'quarantine_orphan', title: '部分副本未移入隔离区', description: '这些副本移动失败，仍留在原处，未被删除。', payload: { paths: notMoved.map((f) => f.path), keeper: keeper.path, key: item.payload.key }, options: [{ id: 'skip', label: '保持现状并跳过' }] });
          if (!moved.length) { item.status = 'resolved'; item.choice = choice; item.resolvedAt = Date.now(); this._savePending(); return { ok: true }; }
          for (const f of moved) {
            f.path = f.quarantine;
            f.name = baseName(f.path);
            f.parent = parentOf(f.path);
          }
          this._log('quarantine', { key: item.payload.key, keeper: keeper.path, items: moved.map((f) => ({ original: f.originalPath || f.path, quarantine: f.quarantine })) });
          if (!(await this._findFile(client, keeper))) {
            await this._restore(client, moved);
            throw new Error('保留文件无法确认，隔离副本已恢复');
          }
          await this._applyBatch(client, 'delete', moved.map((f) => ({ path: f.quarantine, payload: f.quarantine, after: () => { f.deleted = true; } })), '删除重复副本');
          for (const f of moved) if (f.deleted) changed.files.splice(changed.files.indexOf(f), 1);
          const notDeleted = moved.filter((f) => !f.deleted);
          if (notDeleted.length) this._addPending({ kind: 'quarantine_orphan', title: '隔离区副本删除失败', description: '这些副本已移入隔离区但删除未完成；保留文件未被删除。', payload: { paths: notDeleted.map((f) => f.quarantine), keeper: keeper.path, key: item.payload.key }, options: [{ id: 'skip', label: '保持隔离并跳过' }] });
        }
      }
      item.status = 'resolved';
      item.choice = choice;
      item.resolvedAt = Date.now();
      if (changed) this._notifyChanged(changed, item.payload.plan?.scope?.root || LIBRARY_ROOT);
      this._savePending();
      this._log('pending_resolved', { id, choice });
      return { ok: true };
    } catch (e) {
      item.status = 'open';
      this._savePending();
      throw e;
    } finally {
      this.resolving = false;
    }
  }

  logs(limit = 200) {
    try {
      const files = fs.readdirSync(this.logDir).filter((f) => f.endsWith('.jsonl')).sort().reverse();
      const out = [];
      for (const file of files) {
        const lines = fs.readFileSync(path.join(this.logDir, file), 'utf8').trim().split('\n').filter(Boolean).reverse();
        for (const line of lines) {
          try { out.push(JSON.parse(line)); } catch {}
          if (out.length >= limit) return out;
        }
      }
      return out;
    } catch {
      return [];
    }
  }
}

module.exports = { AutomationEngine, ControlSignal };
