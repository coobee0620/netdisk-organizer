'use strict';
/* 整理：统一工作台。目标 = 去重 / 归类 / 重命名 / 智能整理，共用 预览→执行→撤销 流程。 */

const DEFAULT_RULES = [
  ['视频', '视频', true], ['图片', '图片', true], ['音频', '音乐', true], ['文档', '文档', true],
  ['压缩包', '压缩包', true], ['安装包', '安装包', true], ['种子', '种子', true], ['字体', '字体', false], ['代码', '代码', false], ['其他', '其他', false],
];

VIEWS.organize = async (view) => {
  if (!S.status || !S.status.snapshot) return noSnapshot(view);
  const root = h('div', { class: 'view-inner organize-root' });
  view.append(root);
  const goals = [['dedupe', '去重'], ['categorize', '归类'], ['rename', '重命名'], ['ai', '方案整理']];
  const tabBar = h('div', { class: 'goal-tabs' });
  const host = h('div', { class: 'organize-host' });
  root.append(tabBar, host);

  function renderTabs() {
    tabBar.replaceChildren(...goals.map(([key, label]) =>
      h('button', { class: 'goal-tab' + (S.organizeGoal === key ? ' active' : ''), onClick: () => { S.organizeGoal = key; renderTabs(); renderGoal(); } }, label)));
  }
  function renderGoal() {
    // 仅去重页使用满高弹性布局（列表内滚、底部操作栏常驻可见）；其他目标保持常规页面滚动
    if (view.parentElement) view.parentElement.classList.toggle('view-fill', S.organizeGoal === 'dedupe');
    host.replaceChildren();
    if (S.organizeGoal === 'dedupe') renderDedupe(host);
    else if (S.organizeGoal === 'categorize') renderCategorize(host);
    else if (S.organizeGoal === 'rename') renderRename(host);
    else renderAI(host);
  }
  renderTabs();
  renderGoal();
};

// ---------- 去重 ----------
async function renderDedupe(host) {
  let a = await loadAnalysis(false, true, false);
  if (!a) { host.append(noSnapshotInline()); return; }
  S.dupSel.clear();
  let keepStrategy = 'older';
  let dupProtected = [];
  let zeroKeepCount = 0;
  let visibleCheckable = [];
  let rowRefs = [];

  const isDupProtected = (p) => dupProtected.some((d) => p === d || p.startsWith(d.replace(/\/$/, '') + '/'));
  const stratSort = (x, y) => {
    if (keepStrategy === 'newer') return (y.ctime || 0) - (x.ctime || 0);
    if (keepStrategy === 'larger') return (y.size || 0) - (x.size || 0);
    if (keepStrategy === 'shallower') return (x.path.split('/').length - y.path.split('/').length) || ((x.ctime || 0) - (y.ctime || 0));
    return (x.ctime || 0) - (y.ctime || 0);
  };

  const currentGroups = () => {
    if (S.dupTab === 'content') return a.duplicates.map((g) => ({ ...g, name: g.files[0] ? g.files[0].name : '' }));
    if (S.dupTab === 'sameName') return a.sameName;
    return [{ name: '空文件夹', files: a.emptyDirs, count: a.emptyDirs.length, isEmpty: true }];
  };
  const keeperPathOf = (files) => {
    const first = [...files].sort(stratSort).find((f) => !isDupProtected(f.path));
    return first ? first.path : null;
  };
  // 只在初始进入、切换标签、显式切换策略或点“恢复默认勾选”时重置默认选择；普通重绘绝不覆盖手动勾选。
  function applyDefaults() {
    S.dupSel.clear();
    if (S.dupTab !== 'content') return; // 同名文件与空文件夹默认不勾选，防误删
    for (const g of a.duplicates) {
      const keep = keeperPathOf(g.files);
      for (const f of g.files) if (!isDupProtected(f.path) && f.path !== keep) S.dupSel.add(f.path);
    }
  }
  function pruneProtected() {
    for (const p of [...S.dupSel]) if (isDupProtected(p)) S.dupSel.delete(p);
  }

  const keepSel = h('select', null,
    h('option', { value: 'older', text: '保留最早' }), h('option', { value: 'newer', text: '保留最新' }),
    h('option', { value: 'larger', text: '保留最大' }), h('option', { value: 'shallower', text: '保留路径最短' }));
  keepSel.addEventListener('change', () => { keepStrategy = keepSel.value; applyDefaults(); render(); });
  const protChips = h('span', { class: 'prot-list' });
  const renderProtChips = () => {
    protChips.replaceChildren(...dupProtected.map((d) => h('span', { class: 'prot-chip' }, icon('shield', 12), d,
      h('button', { class: 'prot-x', onClick: () => { dupProtected = dupProtected.filter((x) => x !== d); pruneProtected(); renderProtChips(); render(); } }, '×'))));
  };
  const addProtBtn = h('button', { class: 'btn small', onClick: async () => {
    const d = await pickFolder({ title: '选择要保护的目录（不去重）', value: '/' });
    if (d) { dupProtected = [...new Set([...dupProtected, d])]; pruneProtected(); renderProtChips(); render(); }
  } }, icon('shield', 13), '保护目录');

  const body = h('div', { class: 'scroll dedupe-body' });
  const summary = h('span', { class: 'muted small' });
  const riskWarn = h('span', { class: 'small risk-warn', style: 'color:var(--orange,#d97706)' });
  const execBtn = h('button', { class: 'btn danger', disabled: true }, icon('trash', 13), '删除所选');
  const masterCb = h('input', { type: 'checkbox' });
  const filterInput = h('input', { type: 'text', placeholder: '筛选文件名或路径…', style: 'width:200px' });
  const filterScopeHint = h('span', { class: 'muted small' });
  let filterTimer = null;
  filterInput.addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(() => render(), 200); });

  masterCb.addEventListener('change', () => {
    if (masterCb.checked) visibleCheckable.forEach((p) => S.dupSel.add(p));
    else visibleCheckable.forEach((p) => S.dupSel.delete(p));
    update();
  });

  const tabs = h('div', { class: 'pill-tabs' });
  const renderDupTabs = () => tabs.replaceChildren(...[['content', '内容重复', a.duplicatesTotal ?? a.duplicates.length], ['sameName', '同名文件', a.sameNameTotal ?? a.sameName.length], ['empty', '空文件夹', a.emptyDirs.length]].map(([k, t, n]) =>
    h('button', { class: S.dupTab === k ? 'active' : '', onClick: () => { S.dupTab = k; applyDefaults(); renderDupTabs(); render(); } }, `${t} ${n}`)));
  renderDupTabs();

  const clearSelBtn = h('button', { class: 'btn small', text: '取消全选', title: '清空当前标签页的全部勾选（包括筛选未显示的项）', onClick: () => { S.dupSel.clear(); update(); } });
  const defaultSelBtn = h('button', { class: 'btn small ghost', text: '恢复默认勾选', onClick: () => { applyDefaults(); update(); } });

  const intro = h('div', { class: 'panel dedupe-intro' });
  // replaceChildren 不会像 h() 那样过滤 null，必须先过滤，否则说明面板会出现字面量 "null"
  const renderIntro = () => intro.replaceChildren(...[
    h('h2', { text: '去重与清理' }),
    h('p', { class: 'desc', text: '内容重复按哈希判定；同名文件内容可能不同，请核对后再删。删除后可在网盘回收站恢复。' }),
    a.duplicatesRemaining > 0 ? h('p', { class: 'desc', text: `重复较多，本次载入 ${a.duplicates.length} / ${a.duplicatesTotal} 组；处理完当前批次后再进入本页继续。未载入的文件不会被选中或删除。` }) : null,
    a.sameNameRemaining > 0 ? h('p', { class: 'desc', text: `同名文件较多，本次载入 ${a.sameName.length} / ${a.sameNameTotal} 组，需要逐组核对后再删。` }) : null,
  ].filter(Boolean));
  renderIntro();
  host.append(
    intro,
    h('div', { class: 'panel dedupe-panel' },
      h('div', { class: 'row wrap', style: 'margin-bottom:10px' }, tabs, h('span', { class: 'spacer' }), summary),
      h('div', { class: 'row wrap', style: 'margin-bottom:10px' }, h('label', { class: 'check small' }, '保留策略', keepSel), defaultSelBtn, addProtBtn, protChips),
      h('div', { class: 'row wrap selection-bar', style: 'margin-bottom:10px' },
        h('label', { class: 'check small', style: 'font-weight:600;color:var(--text)', title: '勾选/取消当前显示的所有可选项目（若设置了筛选，仅作用于筛选结果）' }, masterCb, '全选当前显示'),
        clearSelBtn, h('span', { class: 'sep' }), filterInput, filterScopeHint, h('span', { class: 'spacer' }), riskWarn),
      body,
      h('div', { class: 'sticky-actions' }, execBtn, h('span', { class: 'muted small', text: '勾选项将被删除；「默认保留」仅作建议可改选，保护目录不受影响' }))));

  function update() {
    let n = 0, bytes = 0;
    for (const p of S.dupSel) if (selInfo.has(p)) { n++; bytes += selInfo.get(p).size || 0; }
    summary.textContent = n ? `已选 ${n} 项 · 约 ${fmtSize(bytes)}` : '未选择项目';
    execBtn.disabled = !n;
    for (const r of rowRefs) {
      const on = S.dupSel.has(r.path);
      if (r.cb) r.cb.checked = on;
      r.tr.classList.toggle('sel', on);
    }
    const selVis = visibleCheckable.filter((p) => S.dupSel.has(p)).length;
    masterCb.checked = visibleCheckable.length > 0 && selVis === visibleCheckable.length;
    masterCb.indeterminate = selVis > 0 && selVis < visibleCheckable.length;
    filterScopeHint.textContent = filterInput.value.trim() ? `当前显示 ${currentVisibleGroupCount} 组` : '';

    zeroKeepCount = 0;
    if (S.dupTab !== 'empty') {
      for (const g of currentGroups()) {
        if (g.filesTruncated) continue; // 未显示全的组本来就有未列出的副本
        const unprot = g.files.filter((f) => !isDupProtected(f.path));
        if (unprot.length && unprot.every((f) => S.dupSel.has(f.path))) zeroKeepCount++;
      }
    }
    riskWarn.textContent = zeroKeepCount ? `注意：${zeroKeepCount} 组全部未保护副本都被勾选，将一份不留` : '';
  }

  let selInfo = new Map();
  let currentVisibleGroupCount = 0;
  // 分批渲染状态：visGroups 是筛选后的全部分组，renderedGroups 是已插入 DOM 的组数
  const GROUP_PAGE = 50;
  let visGroups = [];
  let renderedGroups = 0;
  let moreHint = null;
  function fileRows(files, keeperPath) {
    const sorted = [...files].sort(stratSort);
    return sorted.map((f) => {
      const prot = isDupProtected(f.path);
      const isDefaultKeeper = !prot && f.path === keeperPath;
      const cb = prot ? null : h('input', { type: 'checkbox', checked: S.dupSel.has(f.path) });
      if (cb) cb.addEventListener('change', () => { cb.checked ? S.dupSel.add(f.path) : S.dupSel.delete(f.path); update(); });
      const tag = prot ? h('span', { class: 'tag' }, '保护')
        : isDefaultKeeper ? h('span', { class: 'tag', title: '按当前策略优先保留，可改选' }, '默认保留') : null;
      const tr = h('tr', { 'data-path': f.path, class: S.dupSel.has(f.path) ? 'sel' : '' },
        h('td', { class: 'nowrap', style: 'width:112px' }, cb, tag ? h('span', { style: cb ? 'margin-left:6px' : '' }, tag) : null),
        h('td', { class: 'mono', style: 'user-select:text' }, f.path),
        f.isdir ? h('td', { class: 'num muted', text: '文件夹' }) : h('td', { class: 'num', text: fmtSize(f.size) }),
        h('td', { class: 'num muted small nowrap', text: fmtDate(f.ctime || f.mtime) }));
      rowRefs.push({ tr, cb, path: f.path });
      return tr;
    });
  }

  function render() {
    body.replaceChildren();
    rowRefs = [];
    visibleCheckable = [];
    visGroups = [];
    renderedGroups = 0;
    moreHint = null;
    const q = filterInput.value.trim().toLowerCase();
    const groups = currentGroups();

    if (S.dupTab === 'empty') {
      if (!a.emptyDirs.length) { currentVisibleGroupCount = 0; return update(); }
      const dirs = q ? a.emptyDirs.filter((d) => d.path.toLowerCase().includes(q)) : a.emptyDirs;
      currentVisibleGroupCount = dirs.length ? 1 : 0;
      selInfo = new Map(a.emptyDirs.map((d) => [d.path, d]));
      if (!dirs.length) body.append(h('div', { class: 'empty', text: '没有匹配筛选条件的空文件夹' }));
      else {
        body.append(h('table', { class: 'list' }, h('tbody', null, dirs.map((d) => {
          const cb = h('input', { type: 'checkbox', checked: S.dupSel.has(d.path) });
          cb.addEventListener('change', () => { cb.checked ? S.dupSel.add(d.path) : S.dupSel.delete(d.path); update(); });
          const tr = h('tr', { 'data-path': d.path, class: S.dupSel.has(d.path) ? 'sel' : '' },
            h('td', { style: 'width:30px' }, cb),
            h('td', null, h('div', { class: 'cell-name' }, icon('folder-open', 14), h('span', { class: 'mono', style: 'user-select:text' }, d.path))),
            h('td', { class: 'muted small', text: '空文件夹' }));
          visibleCheckable.push(d.path);
          rowRefs.push({ tr, cb, path: d.path });
          return tr;
        }))));
      }
      return update();
    }

    const isContent = S.dupTab === 'content';
    selInfo = new Map();
    for (const g of groups) for (const f of g.files) selInfo.set(f.path, f);
    visGroups = groups
      .map((g) => ({ ...g, viewFiles: q ? g.files.filter((f) => (f.name || '').toLowerCase().includes(q) || f.path.toLowerCase().includes(q)) : g.files }))
      .filter((g) => g.viewFiles.length);
    currentVisibleGroupCount = visGroups.length;
    if (!groups.length) { body.append(h('div', { class: 'empty' }, icon('check-circle', 18), isContent ? ' 没有内容重复的文件' : ' 没有同名文件')); return update(); }
    if (!visGroups.length) { body.append(h('div', { class: 'empty', text: '没有符合筛选条件的分组' })); return update(); }
    appendMoreGroups();
  }

  // 分组可能有上万组（真实网盘实测 1.7 万组）：DOM 分批渲染，滚到底部继续加载，避免一次插入几万行卡住页面。
  function appendMoreGroups() {
    if (moreHint) { moreHint.remove(); moreHint = null; }
    const isContent = S.dupTab === 'content';
    const q = filterInput.value.trim().toLowerCase();
    const next = visGroups.slice(renderedGroups, renderedGroups + GROUP_PAGE);
    for (const g of next) {
      const keeperPath = keeperPathOf(g.files);
      const unprotPaths = g.files.filter((f) => !isDupProtected(f.path)).map((f) => f.path);
      const gHead = h('div', { class: 'group-head' },
        h('b', { text: g.name }), h('span', { class: 'meta', text: isContent ? `${g.count} 个副本 · 每个 ${fmtSize(g.size)}` : `${g.count} 个同名文件，内容可能不同，请核对后勾选` }),
        isContent ? h('span', { class: 'meta', text: `可释放 ${fmtSize(g.wasted)}` }) : null,
        g.filesTruncated ? h('span', { class: 'tag', text: `仅显示 ${g.files.length}/${g.count}` }) : null,
        q ? h('span', { class: 'meta', text: `筛选出 ${g.viewFiles.length} 项` }) : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn tiny', text: '本组全选', onClick: () => { unprotPaths.forEach((p) => S.dupSel.add(p)); update(); } }),
        h('button', { class: 'btn tiny', text: '本组取消', onClick: () => { for (const f of g.files) S.dupSel.delete(f.path); update(); } }));
      body.append(h('div', { class: 'group' }, gHead, h('table', { class: 'plain' }, h('tbody', null, fileRows(g.viewFiles, keeperPath)))));
      visibleCheckable.push(...g.viewFiles.filter((f) => !isDupProtected(f.path)).map((f) => f.path));
    }
    renderedGroups += next.length;
    if (renderedGroups < visGroups.length) {
      moreHint = h('div', { class: 'muted small', style: 'padding:12px 2px;text-align:center', text: `已显示 ${renderedGroups} / ${visGroups.length} 组，向下滚动继续加载` });
      body.append(moreHint);
    }
    update();
  }

  body.addEventListener('scroll', () => {
    if (renderedGroups < visGroups.length && body.scrollTop + body.clientHeight >= body.scrollHeight - 240) appendMoreGroups();
  });

  // 任务（删除 / 撤销 / 队列）完成后由 core 回调：重新取分析数据并就地重绘，
  // 保留保留策略、保护目录、筛选与页签，不再需要手动切走再切回本页。
  const dedupeReloader = async () => {
    if (!body.isConnected) return;
    const fresh = await loadAnalysis(false, true, false);
    if (!fresh || !body.isConnected) return;
    a = fresh;
    body.scrollTop = 0;
    renderIntro();
    renderDupTabs();
    applyDefaults();
    render();
  };
  // 若 await loadAnalysis 期间用户已切走本页，host 已脱离文档，不注册覆盖新页面的重载回调
  if (host.isConnected) setViewReloader(dedupeReloader);

  applyDefaults();
  renderProtChips();
  render();
  execBtn.addEventListener('click', async () => {
    if (!S.dupSel.size) return toast('请先勾选要删除的项目');
    if (zeroKeepCount > 0) {
      const yes = await confirmDialog('部分分组将一份不留',
        h('div', null,
          h('p', { style: 'margin:0 0 8px' }, `当前勾选会让 ${zeroKeepCount} 个分组的未保护副本全部被删除（组内不再保留任何一份）。`),
          h('p', { class: 'muted small', style: 'margin:0' }, '如需每组保留一份，可点击“取消全选”后改用“恢复默认勾选”；确认无误也可继续删除（文件进入网盘回收站）。')),
        { okText: '确认这些组不留副本，继续', danger: true });
      if (!yes) return;
    }
    const paths = [...S.dupSel];
    const isDir = S.dupTab === 'empty';
    if (await runPlan(paths.map((p) => ({ type: 'delete', path: p, isdir: isDir })), { title: `删除 ${paths.length} 项` })) S.analysis = null;
  });
}
function noSnapshotInline() { return h('div', { class: 'empty', text: '还没有扫描数据，请先在首页扫描网盘' }); }

// ---------- 归类 ----------
async function renderCategorize(host) {
  await loadAnalysis();
  const labels = [...new Set([...(S.analysis ? S.analysis.byCategory.map((c) => c.label) : []), ...DEFAULT_RULES.map((r) => r[0])])];
  const rules = labels.map((l) => { const d = DEFAULT_RULES.find((r) => r[0] === l); return { label: l, folder: d ? d[1] : l, on: d ? d[2] : false }; });
  let source = '/', target = '/整理';
  const sourceBtn = h('button', { class: 'btn wide path-btn', onClick: async () => { const p = await pickFolder({ title: '选择来源目录', value: source }); if (p) { source = p; sourceBtn.replaceChildren(icon('folder', 14), source); } } }, icon('folder', 14), source);
  const targetBtn = h('button', { class: 'btn wide path-btn', onClick: async () => { const p = await pickFolder({ title: '选择目标目录', value: target }); if (p) { target = p; targetBtn.replaceChildren(icon('folder', 14), target); } } }, icon('folder', 14), target);
  const recursive = h('input', { type: 'checkbox' });
  const byYear = h('input', { type: 'checkbox' });
  const preview = h('div', { class: 'scroll', style: 'max-height:44vh' });
  const summary = h('span', { class: 'muted small' });
  const execBtn = h('button', { class: 'btn primary', text: '执行归类', disabled: true });
  let plan = [];
  const ruleTable = h('table', { class: 'list' },
    h('thead', null, h('tr', null, h('th', { style: 'width:36px' }), h('th', { text: '文件类型' }), h('th', { text: '归入的文件夹（位于目标目录下）' }))),
    h('tbody', null, rules.map((r) => {
      const cb = h('input', { type: 'checkbox', checked: r.on });
      const inp = h('input', { type: 'text', value: r.folder, style: 'width:240px' });
      cb.addEventListener('change', () => (r.on = cb.checked));
      inp.addEventListener('input', () => (r.folder = inp.value.trim()));
      return h('tr', null, h('td', null, cb),
        h('td', null, h('span', { class: 'tag', text: r.label })),
        h('td', null, inp));
    })));
  host.append(
    h('div', { class: 'panel' }, h('h2', { text: '按类型归类' }),
      h('p', { class: 'desc', text: '把来源目录里的文件按类型移入目标目录下的对应文件夹，不移动文件夹本身。' }),
      h('div', { class: 'inline-fields' },
        h('div', { class: 'field', style: 'flex:1;min-width:200px' }, h('label', { text: '来源目录' }), sourceBtn),
        h('div', { class: 'field', style: 'flex:1;min-width:200px' }, h('label', { text: '目标目录' }), targetBtn),
        h('div', { class: 'field' }, h('label', { text: ' ' }), h('label', { class: 'check' }, recursive, '包含子文件夹')),
        h('div', { class: 'field' }, h('label', { text: ' ' }), h('label', { class: 'check' }, byYear, '再按年份分文件夹'))),
      h('div', { style: 'margin:12px 0 4px' }, ruleTable)),
    h('div', { class: 'panel' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0' }, '预览'), h('button', { class: 'btn', onClick: () => generate() }, '生成预览'), summary),
      preview,
      h('div', { class: 'sticky-actions' }, execBtn, h('span', { class: 'muted small', text: '执行前会再次确认，执行后可撤销' }))));
  async function generate() {
    preview.replaceChildren(); summary.textContent = '计算中…'; plan = [];
    try {
      const { files } = await api(`/api/files?parent=${encodeURIComponent(source)}&recursive=${recursive.checked ? 1 : 0}`);
      const rootPath = target.replace(/\/$/, '');
      const active = new Map(rules.filter((r) => r.on && r.folder).map((r) => [r.label, r.folder]));
      const moves = []; const skipped = { inTarget: 0, noRule: 0 };
      for (const f of files) {
        if (f.path.startsWith(rootPath + '/')) { skipped.inTarget++; continue; }
        const folder = active.get(f.label);
        if (!folder) { skipped.noRule++; continue; }
        let dest = joinPath(rootPath, folder.replace(/^\/+|\/+$/g, ''));
        if (byYear.checked && f.mtime) dest += '/' + new Date(f.mtime * 1000).getFullYear();
        moves.push({ type: 'mkdir', path: dest }, { type: 'move', path: f.path, dest, label: f.label });
      }
      const seen = new Set();
      plan = moves.filter((o) => o.type !== 'mkdir' || (!seen.has(o.path) && seen.add(o.path)));
      const moveOps = plan.filter((o) => o.type === 'move');
      summary.textContent = `将移动 ${moveOps.length} 个文件${skipped.noRule ? ` · ${skipped.noRule} 个未匹配` : ''}${skipped.inTarget ? ` · ${skipped.inTarget} 个已在目标` : ''}`;
      preview.append(moveOps.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', { text: '文件' }), h('th', { text: '现在位置' }), h('th', { text: '移动到' }))),
        h('tbody', null, moveOps.slice(0, 300).map((o) => h('tr', null,
          h('td', null, h('div', { class: 'cell-name' }, iconForEntry({ label: o.label, isdir: false }), h('span', { class: 'name', text: baseName(o.path) }))),
          h('td', { class: 'mono muted', text: parentOf(o.path) }),
          h('td', { class: 'mono diff-new', text: o.dest }))))) : h('div', { class: 'empty', text: '没有匹配的文件' }));
      if (moveOps.length > 300) preview.append(h('div', { class: 'muted small', style: 'padding:8px' }, `还有 ${moveOps.length - 300} 项未显示`));
      execBtn.disabled = !moveOps.length;
    } catch (e) { summary.textContent = ''; toast(e.message, 'error'); }
  }
  execBtn.addEventListener('click', async () => { if (await runPlan(plan, { title: '自动归类' })) generate(); });
}

// ---------- 重命名 ----------
function applyRule(rule, name) {
  const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : '';
  const stem = ext ? name.slice(0, -ext.length) : name;
  switch (rule.type) {
    case 'replace': {
      if (!rule.find) return name;
      try { return rule.regex ? stem.replace(new RegExp(rule.find, 'g'), rule.replace || '') + ext : stem.split(rule.find).join(rule.replace || '') + ext; } catch { return name; }
    }
    case 'prefix': return (rule.text || '') + name;
    case 'suffix': return stem + (rule.text || '') + ext;
    case 'cleanup': return stem.replace(/\s*[-－—_]?\s*(副本|copy|\(\d+\)|（\d+）|\[\d+\])/gi, '').replace(/\s+/g, ' ').trim() + ext;
    case 'lowercase': return name.toLowerCase();
    case 'uppercase': return name.toUpperCase();
    case 'fullwidth': return name.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    default: return name;
  }
}
async function renderRename(host) {
  let folder = '/';
  const folderBtn = h('button', { class: 'btn wide path-btn', onClick: async () => { const p = await pickFolder({ title: '选择目标文件夹', value: folder }); if (p) { folder = p; folderBtn.replaceChildren(icon('folder', 14), folder); } } }, icon('folder', 14), folder);
  const recursive = h('input', { type: 'checkbox' });
  const ruleType = h('select', { style: 'width:100%' },
    h('option', { value: 'replace', text: '查找替换' }), h('option', { value: 'prefix', text: '添加前缀' }), h('option', { value: 'suffix', text: '添加后缀' }),
    h('option', { value: 'cleanup', text: '清理“副本”“(1)”等标记' }), h('option', { value: 'lowercase', text: '转为小写' }), h('option', { value: 'uppercase', text: '转为大写' }),
    h('option', { value: 'fullwidth', text: '全角字母数字转半角' }), h('option', { value: 'archive', text: '按年份归档（移动到年份文件夹）' }));
  const find = h('input', { type: 'text', placeholder: '要查找的文字', style: 'flex:1;min-width:120px' });
  const replace = h('input', { type: 'text', placeholder: '替换为（可留空）', style: 'flex:1;min-width:120px' });
  const regex = h('input', { type: 'checkbox' });
  const text = h('input', { type: 'text', placeholder: '前缀或后缀文字', class: 'wide' });
  const ruleBox = h('div', { class: 'row', style: 'margin-top:6px' });
  const preview = h('div', { class: 'scroll', style: 'max-height:48vh' });
  const summary = h('span', { class: 'muted small' });
  const execBtn = h('button', { class: 'btn primary', text: '执行', disabled: true });
  let plan = [];
  function updateRuleBox() {
    ruleBox.replaceChildren();
    const t = ruleType.value;
    if (t === 'replace') ruleBox.append(find, h('span', { class: 'muted' }, '→'), replace, h('label', { class: 'check small' }, regex, '正则表达式'));
    else if (t === 'prefix' || t === 'suffix') ruleBox.append(text);
    else ruleBox.append(h('span', { class: 'muted small', text: t === 'archive' ? '根据修改时间，把文件移动到同级年份文件夹' : '这条规则不需要额外参数' }));
  }
  ruleType.addEventListener('change', updateRuleBox); updateRuleBox();
  host.append(
    h('div', { class: 'panel' }, h('h2', { text: '批量重命名' }),
      h('div', { class: 'inline-fields', style: 'margin-top:0' },
        h('div', { class: 'field', style: 'flex:1;min-width:200px' }, h('label', { text: '目标文件夹' }), folderBtn),
        h('div', { class: 'field', style: 'width:220px' }, h('label', { text: '规则' }), ruleType),
        h('div', { class: 'field' }, h('label', { text: ' ' }), h('label', { class: 'check' }, recursive, '包含子文件夹'))),
      ruleBox),
    h('div', { class: 'panel' },
      h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0' }, '预览'), h('button', { class: 'btn', onClick: () => generate() }, '生成预览'), summary),
      preview,
      h('div', { class: 'sticky-actions' }, execBtn, h('span', { class: 'muted small', text: '执行前会再次确认，执行后可撤销' }))));
  async function generate() {
    preview.replaceChildren(); summary.textContent = '计算中…'; plan = [];
    try {
      const { files } = await api(`/api/files?parent=${encodeURIComponent(folder)}&recursive=${recursive.checked ? 1 : 0}`);
      const t = ruleType.value; const rows = []; const mkdirs = new Set();
      const existing = new Set(files.map((f) => f.path)); let collisions = 0;
      for (const f of files) {
        if (t === 'archive') {
          if (!f.mtime) continue;
          const dest = joinPath(f.parent, String(new Date(f.mtime * 1000).getFullYear()));
          mkdirs.add(dest); plan.push({ type: 'move', path: f.path, dest });
          rows.push(h('tr', null, h('td', null, h('div', { class: 'cell-name' }, iconForEntry(f), h('span', { class: 'name', text: f.name }))), h('td', { class: 'mono muted', text: f.parent }), h('td', { class: 'mono diff-new', text: dest })));
          continue;
        }
        const nn = applyRule({ type: t, find: find.value, replace: replace.value, regex: regex.checked, text: text.value }, f.name);
        if (nn === f.name || !nn) continue;
        const key = joinPath(f.parent, nn);
        if (existing.has(key)) {
          collisions++;
          rows.push(h('tr', { class: 'muted' }, h('td', null, h('div', { class: 'cell-name' }, iconForEntry(f), h('span', { class: 'diff-old', text: f.name }), h('span', { class: 'muted' }, '→'), h('span', { class: 'diff-new', text: nn }), h('span', { class: 'small', style: 'color:#c42b1c', text: '同名已存在，跳过' }))), h('td', { class: 'mono muted', text: f.parent })));
          continue;
        }
        plan.push({ type: 'rename', path: f.path, newname: nn });
        rows.push(h('tr', null, h('td', null, h('div', { class: 'cell-name' }, iconForEntry(f), h('span', { class: 'diff-old', text: f.name }), h('span', { class: 'muted' }, '→'), h('span', { class: 'diff-new', text: nn }))), h('td', { class: 'mono muted', text: f.parent })));
      }
      plan = [...[...mkdirs].map((p) => ({ type: 'mkdir', path: p })), ...plan];
      const changes = plan.filter((o) => o.type !== 'mkdir').length;
      summary.replaceChildren(changes ? `共 ${changes} 项变更` : '没有需要变更的文件');
      if (collisions) summary.append(h('span', { style: 'color:var(--red)' }, `　${collisions} 项因同名已存在被跳过`));
      preview.append(rows.length ? h('table', { class: 'list' },
        h('thead', null, h('tr', null, h('th', { text: t === 'archive' ? '文件' : '变更' }), h('th', { text: '位置' }), t === 'archive' ? h('th', { text: '移动到' }) : null)),
        h('tbody', null, rows.slice(0, 300))) : h('div', { class: 'empty' }, icon('check-circle', 18), ' 没有匹配的变更'));
      if (rows.length > 300) preview.append(h('div', { class: 'muted small', style: 'padding:8px' }, `还有 ${rows.length - 300} 项未显示`));
      execBtn.disabled = !plan.length;
    } catch (e) { summary.textContent = ''; toast(e.message, 'error'); }
  }
  execBtn.addEventListener('click', async () => { if (await runPlan(plan, { title: '批量重命名' })) generate(); });
}

// ---------- 智能整理（AI） ----------
async function renderAI(host) {
  let data = await api('/api/automation').catch((e) => { toast(e.message, 'error'); return null; });
  if (!data) return;
  let selectedTemplate = data.plan?.templateId || 'conservative';
  const intent = h('textarea', { class: 'intent-input', rows: 3, placeholder: '例如：只去重，不要改名，不要移动文件。', value: data.plan?.intent || '' });
  const templateSelect = h('select', { class: 'wide' }, ...(data.templates || []).map((t) => h('option', { value: t.id, text: `${t.name}（${t.risk === 'high' ? '高风险' : t.risk === 'low' ? '低风险' : '中风险'}）` })));
  templateSelect.value = selectedTemplate;
  templateSelect.addEventListener('change', () => { selectedTemplate = templateSelect.value; const t = (data.templates || []).find((x) => x.id === selectedTemplate); if (t) intent.value = t.intent; });
  const planHost = h('div'); const runHost = h('div'); const pendingHost = h('div');
  const wrap = h('div');
  host.append(wrap);

  async function refresh() { data = await api('/api/automation'); render(); }
  function render() {
    wrap.replaceChildren(
      h('div', { class: 'panel' },
        h('div', { class: 'row', style: 'margin-bottom:4px' }, h('span', { class: 'muted small', text: data.llm?.enabled ? `模型：${data.llm.model}` : '本地规则（未接入模型）' })),
        h('p', { class: 'desc', text: '选择模板或输入整理要求，先生成方案，确认后再执行。' }),
        h('div', { class: 'inline-fields' }, h('div', { class: 'field', style: 'flex:1;min-width:220px' }, h('label', { text: '模板' }), templateSelect)),
        h('div', { class: 'field', style: 'margin-top:10px' }, h('label', { text: '整理要求' }), intent),
        h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn primary', onClick: async () => {
          try { await api('/api/automation/plan', { method: 'POST', body: JSON.stringify({ intent: intent.value, templateId: selectedTemplate }) }); toast('方案已生成', 'success'); await refresh(); }
          catch (e) { toast(e.message, 'error'); }
        } }, '生成方案'))),
      planHost, runHost, pendingHost);
    renderPlan(); renderRun(); renderPending();
  }
  const KEEP_PRESETS = [
    { id: 'older', label: '保留最早的一份', rule: ['protected', 'shallower', 'older', 'fsid'] },
    { id: 'newer', label: '保留最新的一份', rule: ['protected', 'shallower', 'newer', 'fsid'] },
    { id: 'larger', label: '保留最大的一份', rule: ['protected', 'larger', 'fsid'] },
    { id: 'shallower', label: '保留路径最短的一份', rule: ['protected', 'shallower', 'fsid'] },
  ];
  async function patchPlan(patch) {
    const p = data.plan; if (!p) return;
    try { await api('/api/automation/plan/update', { method: 'POST', body: JSON.stringify({ planId: p.id, patch }) }); await refresh(); }
    catch (e) { toast(e.message, 'error'); }
  }
  const importInput = h('input', { type: 'file', accept: 'application/json,.json', style: 'display:none', onChange: async (e) => {
    const file = e.target.files && e.target.files[0]; e.target.value = ''; if (!file) return;
    try { const parsed = JSON.parse(await file.text()); await api('/api/automation/templates/import', { method: 'POST', body: JSON.stringify({ templates: parsed.templates || parsed }) }); toast('模板已导入', 'success'); await refresh(); }
    catch (err) { toast(err.message || '模板文件无法读取', 'error'); }
  } });
  async function exportTemplates() {
    try { const r = await api('/api/automation/templates/export'); const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }); const a = h('a', { href: URL.createObjectURL(blob), download: '网盘整理模板.json' }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
    catch (e) { toast(e.message, 'error'); }
  }
  function renderPlan() {
    planHost.replaceChildren();
    const p = data.plan; if (!p) return;
    const plan = p.plan;
    const editable = p.status !== 'confirmed' && data.status !== 'running';
    const actions = h('div', { class: 'row wrap', style: 'margin-top:12px' });
    actions.append(h('button', { class: 'btn', onClick: async () => {
      try { const pv = await api('/api/automation/preview', { method: 'POST', body: JSON.stringify({ planId: p.id }) }); showPreview(pv); }
      catch (e) { toast(e.message, 'error'); }
    } }, icon('eye', 14), '只读预演'));
    if (editable) {
      actions.append(h('button', { class: 'btn primary', onClick: async () => {
        try { await api('/api/automation/plan/confirm', { method: 'POST', body: JSON.stringify({ planId: p.id }) }); await api('/api/automation/start', { method: 'POST', body: JSON.stringify({ planId: p.id }) }); toast('已开始整理', 'success'); await refresh(); }
        catch (e) { toast(e.message, 'error'); }
      } }, '确认并开始整理'));
      actions.append(h('button', { class: 'btn ghost', onClick: async () => { try { await api('/api/automation/plan/discard', { method: 'POST' }); await refresh(); } catch (e) { toast(e.message, 'error'); } } }, '放弃'));
    } else if (p.status === 'confirmed' && data.status !== 'running') {
      actions.append(h('button', { class: 'btn primary', onClick: async () => { try { await api('/api/automation/start', { method: 'POST', body: JSON.stringify({ planId: p.id }) }); toast('开始整理', 'success'); await refresh(); } catch (e) { toast(e.message, 'error'); } } }, '开始整理'));
      actions.append(h('button', { class: 'btn', onClick: async () => {
        const name = await promptDialog('保存为模板', '模板名称'); if (!name) return;
        const description = await promptDialog('模板说明', '简短描述这个模板的用途', plan.summary || '');
        try { await api('/api/automation/template/save', { method: 'POST', body: JSON.stringify({ planId: p.id, name, description }) }); toast('模板已保存', 'success'); await refresh(); }
        catch (e) { toast(e.message, 'error'); }
      } }, '保存为模板'));
    }
    actions.append(h('button', { class: 'btn ghost', onClick: () => importInput.click() }, '导入模板'), h('button', { class: 'btn ghost', onClick: exportTemplates }, '导出模板'), importInput);

    // 可编辑控件：操作开关 / 保留策略 / 受保护目录
    let editBox = null;
    if (editable) {
      const op = (key, label, checked, onChange) => { const cb = h('input', { type: 'checkbox', checked }); cb.addEventListener('change', () => onChange(cb.checked)); return h('label', { class: 'check' }, cb, label); };
      const ops = plan.operations;
      const keepSel = h('select', null, ...KEEP_PRESETS.map((k) => h('option', { value: k.id, text: k.label })));
      const cur = KEEP_PRESETS.find((k) => JSON.stringify(k.rule) === JSON.stringify(ops.dedupe.keepRule));
      keepSel.value = cur ? cur.id : 'older';
      keepSel.disabled = !ops.dedupe.enabled;
      keepSel.title = ops.dedupe.enabled ? '' : '去重已关闭，保留策略不生效';
      keepSel.addEventListener('change', () => { const k = KEEP_PRESETS.find((x) => x.id === keepSel.value); patchPlan({ operations: { dedupe: { ...ops.dedupe, keepRule: k.rule } } }); });
      const protList = h('div', { class: 'prot-list' });
      const renderProt = () => {
        protList.replaceChildren(...(plan.protectedPaths || []).map((pp) => h('span', { class: 'prot-chip' }, icon('shield', 12), pp, h('button', { class: 'prot-x', title: '移除', onClick: () => patchPlan({ protectedPaths: (plan.protectedPaths || []).filter((x) => x !== pp) }) }, '×'))));
        if (!(plan.protectedPaths || []).length) protList.append(h('span', { class: 'muted small', text: '暂无受保护目录' }));
      };
      renderProt();
      const addProt = h('button', { class: 'btn small', onClick: async () => { const dir = await pickFolder({ title: '选择受保护目录', value: plan.scope.root }); if (dir) patchPlan({ protectedPaths: [...new Set([...(plan.protectedPaths || []), dir])] }); } }, icon('plus', 13), '添加受保护目录');
      editBox = h('div', { class: 'plan-edit' },
        h('div', { class: 'small muted', style: 'margin-bottom:6px', text: '整理内容' }),
        h('div', { class: 'plan-ops' },
          op('dedupe', '内容去重', ops.dedupe.enabled, (v) => patchPlan({ operations: { dedupe: { ...ops.dedupe, enabled: v } } })),
          op('rename', '数字文件名按上级目录重命名', ops.rename.enabled && ops.rename.numericParent, (v) => patchPlan({ operations: { rename: { ...ops.rename, enabled: v || ops.rename.llmAssist, numericParent: v } } })),
          op('renameLlm', '大模型辅助重命名', ops.rename.enabled && ops.rename.llmAssist, (v) => patchPlan({ operations: { rename: { ...ops.rename, enabled: v || ops.rename.numericParent, llmAssist: v } } })),
          op('classify', '按文件类型分类', ops.classify.enabled && ops.classify.byType, (v) => patchPlan({ operations: { classify: { ...ops.classify, enabled: v || ops.classify.byTopic, byType: v } } })),
          op('topic', '按主题分类', ops.classify.enabled && ops.classify.byTopic, (v) => patchPlan({ operations: { classify: { ...ops.classify, enabled: v || ops.classify.byType, byTopic: v } } }))),
        h('div', { class: 'inline-fields', style: 'margin-top:10px' }, h('div', { class: 'field', style: 'min-width:220px' }, h('label', { text: '去重时保留哪一份' }), keepSel)),
        h('div', { class: 'field', style: 'margin-top:10px' }, h('label', { text: '受保护目录（不会自动删除 / 移动 / 改名）' }), protList, h('div', { style: 'margin-top:6px' }, addProt)));
    }

    planHost.append(h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0', text: '整理方案' }), h('span', { class: 'spacer' }), h('span', { class: 'status-chip ' + (p.status === 'confirmed' ? 'ok' : 'mock'), text: p.status === 'confirmed' ? '已确认' : '待确认' })),
      h('p', { class: 'desc', text: plan.summary || '方案已生成' }),
      h('div', { class: 'plan-meta' }, h('span', { text: `范围：${plan.scope.root}` }), h('span', { text: `去重 ${plan.operations.dedupe.enabled ? '开' : '关'}` }), h('span', { text: `重命名 ${plan.operations.rename.enabled ? '开' : '关'}` }), h('span', { text: `分类 ${plan.operations.classify.enabled ? '开' : '关'}` })),
      editBox,
      plan.assumptions && plan.assumptions.length ? h('div', { class: 'assumption-box' }, h('b', { text: '本次假设' }), h('ul', null, ...plan.assumptions.map((x) => h('li', { text: x })))) : null,
      actions));
  }
  function showPreview(pv) {
    if (!pv.available) { toast(pv.message || '无法预演', 'error'); return; }
    const d = pv.dedupe, r = pv.rename, c = pv.classify;
    const m = modal({ title: '只读预演（不会修改网盘）', wide: true, body: h('div', null,
      h('div', { class: 'run-stats' }, h('span', { text: `重复组 ${d.groups}` }), h('span', { text: `待处理副本 ${d.extras}` }), h('span', { text: `预计释放 ${fmtSize(d.bytes)}` }), h('span', { text: `数字重命名 ${r.numeric}` }), h('span', { text: `分类目录 ${c.units}` })),
      d.ambiguous ? h('p', { class: 'desc', style: 'color:var(--orange)', text: `有 ${d.ambiguous} 组条件相同，可能进入待确认。` }) : null,
      h('p', { class: 'desc', text: '实际执行时会重新扫描并再次校验。' })) });
    const ok = h('button', { class: 'btn primary', text: '知道了', onClick: () => m.close() });
    m.el.append(h('footer', null, ok));
  }
  function renderRun() {
    runHost.replaceChildren();
    if (!['running', 'paused', 'completed', 'failed', 'cancelled', 'interrupted'].includes(data.status)) return;
    const running = data.status === 'running';
    const counts = data.counts || {};
    const phases = [['preflight', '检查'], ['scan', '扫描'], ['dedupe', '去重'], ['rename_numeric', '重命名'], ['rename_llm', '辅助重命名'], ['classify', '分类'], ['report', '结果']];
    const chipCls = running ? 'mock' : data.status === 'completed' ? 'ok' : (data.status === 'failed' || data.status === 'interrupted') ? 'off' : '';
    const chipText = { running: '运行中', paused: '已暂停', cancelled: '已取消', completed: '已完成', failed: '失败', interrupted: '已中断' }[data.status] || data.status;
    const canResume = !running && data.plan && data.plan.status === 'confirmed' && ['interrupted', 'paused', 'cancelled', 'failed'].includes(data.status);
    runHost.append(h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0', text: '运行状态' }), h('span', { class: 'spacer' }), h('span', { class: 'status-chip ' + chipCls, text: chipText })),
      h('div', { class: 'phase-list' }, ...phases.map(([k, l]) => h('span', { class: 'phase' + (data.phase === k ? ' active' : ''), text: l }))),
      h('div', { class: 'run-stats' }, h('span', { text: `去重 ${counts.deduped || 0}` }), h('span', { text: `重命名 ${counts.renamed || 0}` }), h('span', { text: `分类 ${counts.classified || 0}` }), h('span', { text: `释放 ${fmtSize(counts.freed || 0)}` }), (counts.failed || counts.scanErrors) ? h('span', { style: 'color:var(--red)', text: `跳过/失败 ${(counts.failed || 0) + (counts.scanErrors || 0)}` }) : null),
      data.message ? h('p', { class: 'desc', text: data.message }) : null,
      counts.scanErrors ? h('p', { class: 'desc', style: 'color:var(--orange)', text: `有 ${counts.scanErrors} 个目录扫描失败被跳过，其余部分已继续处理。` }) : null,
      (data.failures && data.failures.length) ? h('div', { class: 'assumption-box' }, h('b', { text: '部分失败项（已跳过，未影响其余）' }), h('ul', null, ...data.failures.slice(0, 10).map((f) => h('li', { text: `${f.path || ''} · ${f.message || ''}` })))) : null,
      running ? h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn', onClick: async () => { await api('/api/automation/pause', { method: 'POST' }); refresh(); } }, '暂停'), h('button', { class: 'btn danger', onClick: async () => { await api('/api/automation/cancel', { method: 'POST' }); refresh(); } }, '紧急停止')) : null,
      canResume ? h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn primary', onClick: async () => { try { await api('/api/automation/start', { method: 'POST', body: JSON.stringify({ planId: data.plan.id }) }); toast('已重新开始，正在重新扫描', 'success'); await refresh(); } catch (e) { toast(e.message, 'error'); } } }, '继续整理（重新扫描）')) : null));
  }
  function renderPending() {
    pendingHost.replaceChildren();
    const list = data.pending || []; if (!list.length) return;
    pendingHost.append(h('div', { class: 'panel' }, h('h2', { text: `待确认事项 ${list.length}` }),
      h('p', { class: 'desc', text: '只有规则和大模型都无法判断、且没有安全默认处理时才出现。相关文件暂停，其他继续。' }),
      ...list.map((item) => h('div', { class: 'pending-card' }, h('b', { text: item.title }), h('p', { text: item.description }),
        h('div', { class: 'row wrap' }, ...item.options.map((o) => h('button', { class: 'btn small', onClick: async () => {
          try { await api('/api/automation/resolve', { method: 'POST', body: JSON.stringify({ id: item.id, choice: o.id }) }); toast('已处理', 'success'); await refresh(); }
          catch (e) { toast(e.message, 'error'); }
        } }, o.label)))))));
  }
  clearInterval(S.autoTimer);
  S.autoTimer = setInterval(() => { if (S.view === 'organize' && S.organizeGoal === 'ai' && data && data.status === 'running') refresh(); }, 1200);
  render();
}
