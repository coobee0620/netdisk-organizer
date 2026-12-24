'use strict';
/**
 * 整理意图模板与方案规范化。
 * 模板和模型输出都只是“建议”，最终会被 normalizePlan 收敛到本地允许的能力集合。
 */
const crypto = require('node:crypto');

const WORKSPACE_ROOT = '/apps/网盘整理';
const LIBRARY_ROOT = WORKSPACE_ROOT + '/资料库';
const QUARANTINE_ROOT = WORKSPACE_ROOT + '/_隔离区';
const TOP_CATEGORIES = ['视频', '图片', '音频', '文档', '压缩包', '安装包', '代码', '字体', '种子', '其他'];
const STAGES = ['preflight', 'scan', 'dedupe', 'rename_numeric', 'rename_llm', 'classify_type', 'classify_topic', 'verify', 'report'];
const KEEP_RULES = ['protected', 'shallower', 'older', 'newer', 'larger', 'smaller', 'fsid'];

const TEMPLATES = [
  {
    id: 'dedupe-only', version: 1, name: '只去重', risk: 'low',
    description: '只处理内容完全相同的文件，不改名、不移动。',
    intent: '只去重，不要改名，不要移动文件。',
    scope: { include: ['**/*'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'conservative', version: 1, name: '保守整理', risk: 'low',
    description: '去重、数字文件重命名和类型分类；不确定内容保持原位。',
    intent: '去重；把纯数字文件名按上级目录命名；按文件类型分类；混合文件夹和不确定项保持原位。',
    scope: { include: ['**/*'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'rename_numeric', 'classify_type', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'ebooks', version: 1, name: '电子书整理', risk: 'medium',
    description: '去重，根据上级目录命名数字文件，再按主题整理电子书。',
    intent: '去重；把纯数字 PDF、EPUB、MOBI 按上级目录命名；文档按电子书主题分类；混合文件夹保持原位。',
    scope: { include: ['**/*.pdf', '**/*.epub', '**/*.mobi'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'rename_numeric', 'rename_llm', 'classify_type', 'classify_topic', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: true, classify: true },
  },
  {
    id: 'courses', version: 1, name: '课程资料', risk: 'medium',
    description: '保留课程文件夹结构，整理重复文件和数字章节名称。',
    intent: '去重；把纯数字章节文件按课程目录命名；同一课程文件夹整体保留，不拆散章节。',
    scope: { include: ['**/*'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'rename_numeric', 'classify_topic', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: true, classify: true },
  },
  {
    id: 'videos', version: 1, name: '视频媒体', risk: 'low',
    description: '去重并按视频类型归类，不主动改名。',
    intent: '去重；视频文件单独归类；不要主动改名，不合并不同来源的文件夹。',
    scope: { include: ['**/*.mp4', '**/*.mkv', '**/*.avi', '**/*.mov', '**/*.wmv'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'classify_type', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'photos', version: 1, name: '图片相册', risk: 'low',
    description: '去重并按图片类型归类，不根据文件名推断拍摄内容。',
    intent: '去重；图片单独归类；不要重命名图片，不按文件名推断拍摄内容。',
    scope: { include: ['**/*.jpg', '**/*.jpeg', '**/*.png', '**/*.gif', '**/*.heic', '**/*.webp'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'classify_type', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'work-docs', version: 1, name: '工作文档', risk: 'medium',
    description: '去重、辅助重命名和文档主题分类；敏感目录默认保护。',
    intent: '去重；整理工作文档；合同和项目资料目录保持原位；不确定文件不改名。',
    scope: { include: ['**/*.doc', '**/*.docx', '**/*.pdf', '**/*.xls', '**/*.xlsx', '**/*.ppt', '**/*.pptx'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'rename_llm', 'classify_type', 'classify_topic', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: true, classify: true },
    protectedPaths: [LIBRARY_ROOT + '/合同', LIBRARY_ROOT + '/项目资料'],
  },
  {
    id: 'downloads', version: 1, name: '下载目录整理', risk: 'low',
    description: '去重并按类型归类安装包、压缩包等文件，不删除唯一文件。',
    intent: '去重；安装包、压缩包、图片和文档按类型归类；不要删除唯一文件。',
    scope: { include: ['**/*'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'classify_type', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'full-disk-dedupe', version: 1, name: '全盘去重（高风险）', risk: 'high',
    description: '在全盘范围内只处理内容重复文件；不重命名、不分类，保留至少一份。',
    intent: '只对全盘内容重复文件去重；不重命名，不分类；每组保留一份，其余副本隔离并删除。',
    scope: { root: '/', include: ['**/*'], exclude: [] },
    stages: ['preflight', 'scan', 'dedupe', 'verify', 'report'],
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: false, classify: false },
  },
  {
    id: 'full-disk-organize', version: 1, name: '全盘整理（高风险）', risk: 'high',
    description: '在全盘范围内执行去重、重命名和分类；每一步都受方案确认和安全日志约束。',
    intent: '整理全盘：去重、按规则重命名、按类型和主题分类；不确定项保持原位。',
    scope: { root: '/', include: ['**/*'], exclude: [] },
    stages: STAGES.slice(),
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: true, classify: true },
  },
  {
    id: 'full', version: 1, name: '全量整理', risk: 'medium',
    description: '启用全部已实现阶段；所有不确定项保持原位或进入待确认。',
    intent: '执行全部整理阶段：去重、数字重命名、辅助重命名、类型分类和主题分类；不确定项保持原位。',
    scope: { include: ['**/*'], exclude: [] },
    stages: STAGES.slice(),
    keepRule: ['protected', 'shallower', 'older', 'fsid'],
    llmAssist: { rename: true, classify: true },
  },
];

function cleanText(value, max = 400) {
  return String(value || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function cleanName(value, max = 180) {
  return cleanText(value, max).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').replace(/^\.+|\.+$/g, '').trim();
}

function isUnder(path, root) {
  return path === root || path.startsWith(root.replace(/\/$/, '') + '/');
}

function normalizeScopePath(value) {
  const text = cleanText(value, 300);
  if (!text) return null;
  if (text.includes('*')) {
    // 通配范围只允许相对路径模式，不能越出资料库；限制长度和复杂度，避免正则失控。
    if (text.length > 200 || (text.match(/\*\*/g) || []).length > 4) return null;
    let pattern = text.replace(/^\/+/, '').replace(/\.\.+/g, '');
    const prefixes = [WORKSPACE_ROOT.replace(/^\/+/, '') + '/', LIBRARY_ROOT.replace(/^\/+/, '') + '/', '资料库/'];
    for (const prefix of prefixes) if (pattern.startsWith(prefix)) pattern = pattern.slice(prefix.length);
    return pattern || '**/*';
  }
  if (!text.startsWith('/')) return LIBRARY_ROOT + '/' + text.replace(/^\/+/, '');
  if (!isUnder(text, WORKSPACE_ROOT)) return null;
  return text.replace(/\/$/, '') || WORKSPACE_ROOT;
}

function normalizeQuestion(q, index) {
  if (!q || typeof q !== 'object') return null;
  const question = cleanText(q.question, 300);
  if (!question) return null;
  const options = (Array.isArray(q.options) ? q.options : []).map((o) => cleanText(o, 160)).filter(Boolean).slice(0, 8);
  return { id: cleanText(q.id, 60) || 'q' + (index + 1), question, options, recommended: cleanText(q.recommended, 160), critical: q.critical === true };
}

function stageSet(value, fallback) {
  const allowed = new Set(STAGES);
  const list = (Array.isArray(value) ? value : fallback).filter((s) => allowed.has(s));
  return [...new Set(list)];
}

function planFromTemplate(template) {
  const stages = new Set(template.stages || STAGES);
  return {
    summary: template.description,
    scope: { root: template.scope?.root === '/' ? '/' : LIBRARY_ROOT, include: template.scope?.include || ['**/*'], exclude: template.scope?.exclude || [] },
    operations: {
      dedupe: { enabled: stages.has('dedupe'), keepRule: template.keepRule || KEEP_RULES },
      rename: { enabled: stages.has('rename_numeric') || stages.has('rename_llm'), numericParent: stages.has('rename_numeric'), llmAssist: !!template.llmAssist?.rename && stages.has('rename_llm') },
      classify: { enabled: stages.has('classify_type') || stages.has('classify_topic'), byType: stages.has('classify_type'), byTopic: stages.has('classify_topic'), moveMixedFolders: false },
    },
    taxonomy: TOP_CATEGORIES.slice(),
    subcategories: [],
    protectedPaths: template.protectedPaths || [],
    assumptions: [],
    questions: [],
    confidence: 1,
    unsupported: [],
    stages: [...stages],
  };
}

/** 将模型或本地解析结果收敛为可执行方案；未知能力一律丢弃。 */
function normalizePlan(raw, { template, intent = '' } = {}) {
  const base = planFromTemplate(template || TEMPLATES[1]);
  const scopeRoot = template && template.scope && template.scope.root === '/' ? '/' : LIBRARY_ROOT;
  const src = raw && typeof raw === 'object' ? raw : {};
  const ops = src.operations && typeof src.operations === 'object' ? src.operations : {};
  const dedupe = ops.dedupe && typeof ops.dedupe === 'object' ? ops.dedupe : {};
  const rename = ops.rename && typeof ops.rename === 'object' ? ops.rename : {};
  const classify = ops.classify && typeof ops.classify === 'object' ? ops.classify : {};
  const keepRule = (Array.isArray(dedupe.keepRule) ? dedupe.keepRule : base.operations.dedupe.keepRule).filter((r) => KEEP_RULES.includes(r));
  const scope = src.scope && typeof src.scope === 'object' ? src.scope : {};
  const include = (Array.isArray(scope.include) ? scope.include : base.scope.include).map(normalizeScopePath).filter(Boolean);
  const exclude = (Array.isArray(scope.exclude) ? scope.exclude : base.scope.exclude).map(normalizeScopePath).filter(Boolean);
  const protectedPaths = (Array.isArray(src.protectedPaths) ? src.protectedPaths : base.protectedPaths).map(normalizeScopePath).filter((p) => p && !p.includes('*'));
  const subcategories = (Array.isArray(src.subcategories) ? src.subcategories : []).map((s) => cleanName(s, 40)).filter(Boolean).slice(0, 30);
  const stages = stageSet(src.stages, base.stages);
  const stage = new Set(stages);

  const plan = {
    summary: cleanText(src.summary, 600) || cleanText(intent, 600) || base.summary,
    intent: cleanText(intent, 4000),
    scope: { root: scopeRoot, include: include.length ? include : ['**/*'], exclude: [...new Set(exclude)] },
    operations: {
      dedupe: { enabled: (typeof dedupe.enabled === 'boolean' ? dedupe.enabled : base.operations.dedupe.enabled) && stage.has('dedupe'), keepRule: keepRule.length ? [...new Set(keepRule)] : KEEP_RULES.slice() },
      rename: { enabled: (typeof rename.enabled === 'boolean' ? rename.enabled : base.operations.rename.enabled) && (stage.has('rename_numeric') || stage.has('rename_llm')), numericParent: (typeof rename.numericParent === 'boolean' ? rename.numericParent : base.operations.rename.numericParent) && stage.has('rename_numeric'), llmAssist: (typeof rename.llmAssist === 'boolean' ? rename.llmAssist : base.operations.rename.llmAssist) && stage.has('rename_llm') },
      classify: { enabled: (typeof classify.enabled === 'boolean' ? classify.enabled : base.operations.classify.enabled) && (stage.has('classify_type') || stage.has('classify_topic')), byType: (typeof classify.byType === 'boolean' ? classify.byType : base.operations.classify.byType) && stage.has('classify_type'), byTopic: (typeof classify.byTopic === 'boolean' ? classify.byTopic : base.operations.classify.byTopic) && stage.has('classify_topic'), moveMixedFolders: false },
    },
    taxonomy: TOP_CATEGORIES.slice(),
    subcategories: [...new Set(subcategories)],
    protectedPaths: [...new Set(protectedPaths.filter((p) => isUnder(p, WORKSPACE_ROOT)))],
    assumptions: (Array.isArray(src.assumptions) ? src.assumptions : []).map((s) => cleanText(s, 300)).filter(Boolean).slice(0, 20),
    // 只有模型明确标记为关键、且本地没有安全默认值的问题才进入人工确认。
    questions: (Array.isArray(src.questions) ? src.questions : []).map(normalizeQuestion).filter((q) => q && q.critical),
    confidence: Math.max(0, Math.min(1, Number(src.confidence) || 0)),
    unsupported: (Array.isArray(src.unsupported) ? src.unsupported : []).map((s) => cleanText(s, 200)).filter((s) => s && !/去重不会执行删除|仅记录候选/.test(s)).slice(0, 20),
    stages,
  };
  if (!plan.operations.dedupe.enabled) plan.operations.dedupe.keepRule = [];
  return plan;
}

function planHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

/** 未接入模型时的保守本地解析，只识别少量明确关键词。 */
function buildLocalPlan(intent, template) {
  const plan = planFromTemplate(template || TEMPLATES[1]);
  const text = String(intent || '');
  if (/只去重|仅去重/.test(text)) {
    plan.operations.rename.enabled = false;
    plan.operations.classify.enabled = false;
    plan.stages = ['preflight', 'scan', 'dedupe', 'verify', 'report'];
  }
  if (/不要改名|不改名|不重命名/.test(text)) {
    plan.operations.rename.enabled = false;
    plan.operations.rename.numericParent = false;
    plan.operations.rename.llmAssist = false;
  }
  if (/不要移动|不移动|不要分类|不分类/.test(text)) {
    plan.operations.classify.enabled = false;
    plan.operations.classify.byType = false;
    plan.operations.classify.byTopic = false;
  }
  if (/不要去重|不去重/.test(text)) plan.operations.dedupe.enabled = false;
  if (/照片.*(不要|不动)|(不要|不动).*照片/.test(text)) plan.protectedPaths.push(LIBRARY_ROOT + '/照片');
  if (/合同.*(不要|不动)|(不要|不动).*合同/.test(text)) plan.protectedPaths.push(LIBRARY_ROOT + '/合同');
  plan.summary = cleanText(intent, 600) || plan.summary;
  plan.intent = cleanText(intent, 4000);
  plan.assumptions = ['未接入大模型，按本地关键词和模板默认值生成'];
  return normalizePlan(plan, { template, intent });
}

module.exports = {
  WORKSPACE_ROOT, LIBRARY_ROOT, QUARANTINE_ROOT, TOP_CATEGORIES, STAGES, KEEP_RULES, TEMPLATES,
  cleanText, cleanName, isUnder, normalizePlan, planFromTemplate, buildLocalPlan, planHash,
};
