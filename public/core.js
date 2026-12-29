'use strict';
/* 通用工具、状态管理与弹窗 */

const S = {
  status: null,
  analysis: null,
  view: 'overview',
  cwd: '/',
  sel: new Set(),
  dupTab: 'content',
  dupSel: new Set(),
  dupWritableOnly: true,
  organizeGoal: 'dedupe',
  pollTimer: null,
  autoTimer: null,
};

const VIEW_TITLES = { home: '首页', organize: '整理', files: '文件', settings: '设置' };
const VIEWS = {};

// ---------- DOM 辅助 ----------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel) => document.querySelector(sel);

function fmtSize(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i];
}
function fmtDate(ts) {
  if (!ts) return '-';
  const d = new Date(ts * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function baseName(p) {
  return p.split('/').filter(Boolean).pop() || '/';
}
function parentOf(p) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}
function joinPath(dir, name) {
  return (dir === '/' ? '' : dir.replace(/\/+$/, '')) + '/' + name;
}

// ---------- 提示 ----------
const TOAST_ICONS = { info: 'info-circle', error: 'x-circle', success: 'check-circle' };
function toast(msg, kind = 'info', ms) {
  const root = $('#banner-root');
  root.replaceChildren(h('div', { class: 'banner ' + kind }, icon(TOAST_ICONS[kind] || 'info-circle', 15), h('span', { text: msg })));
  clearTimeout(toast._t);
  toast._t = setTimeout(() => root.replaceChildren(), ms || (kind === 'error' ? 8000 : 3500));
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`服务返回异常（HTTP ${res.status}）`);
  }
  if (!res.ok || data.error) {
    if (data.needAuth) showView('settings');
    const e = new Error(data.error || `请求失败（HTTP ${res.status}）`);
    e.needAuth = data.needAuth;
    throw e;
  }
  return data;
}

// ---------- 弹窗 ----------
function modal({ title, body, footer, onClose, wide = false, closable = true }) {
  const root = $('#modal-root');
  root.replaceChildren();
  const close = () => {
    root.replaceChildren();
    document.removeEventListener('keydown', escHandler, true);
    onClose && onClose();
  };
  const escHandler = (e) => {
    if (e.key === 'Escape' && closable) { e.stopPropagation(); close(); }
  };
  document.addEventListener('keydown', escHandler, true);
  const box = h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog' },
    h('header', null, h('span', { text: title }), closable ? h('button', { class: 'btn small', title: '关闭', onClick: close }, icon('x-circle', 15)) : null),
    h('div', { class: 'body' }, body),
    footer ? h('footer', null, footer) : null,
  );
  const bg = h('div', { class: 'modal-bg', onClick: (e) => e.target === bg && closable && close() }, box);
  root.append(bg);
  return { close, el: box };
}

function confirmDialog(title, body, { okText = '确认', cancelText = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let keyHandler = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (keyHandler) document.removeEventListener('keydown', keyHandler);
      resolve(v);
    };
    const m = modal({
      title,
      body,
      footer: [
        h('button', { class: 'btn', text: cancelText, onClick: () => { done(false); m.close(); } }),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), text: okText, onClick: () => { done(true); m.close(); } }),
      ],
      onClose: () => done(false),
    });
    keyHandler = (e) => {
      if (e.key === 'Enter') { done(true); m.close(); }
    };
    document.addEventListener('keydown', keyHandler);
    setTimeout(() => m.el.querySelector('footer .btn:last-child')?.focus(), 30);
  });
}

function promptDialog(title, label, value = '') {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const input = h('input', { type: 'text', class: 'wide', value, spellcheck: 'false' });
    const m = modal({
      title,
      body: h('div', { class: 'field', style: 'margin-top:4px' }, h('label', { text: label }), input),
      footer: [
        h('button', { class: 'btn', text: '取消', onClick: () => { m.close(); done(null); } }),
        h('button', { class: 'btn primary', text: '确定', onClick: () => { const v = input.value.trim(); done(v); m.close(); } }),
      ],
      onClose: () => done(null),
    });
    const ok = m.el.querySelector('footer .btn.primary');
    const submit = () => { if (input.value.trim()) { done(input.value.trim()); m.close(); } };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
    input.addEventListener('input', () => (ok.disabled = !input.value.trim()));
    ok.disabled = !input.value.trim();
    setTimeout(() => { input.focus(); input.select(); }, 30);
  });
}

// ---------- 空状态 ----------
function emptyState(ic, title, desc, ...actions) {
  return h('div', { class: 'panel' }, h('div', { class: 'empty-state' },
    h('div', { class: 'glyph' }, icon(ic, 26)),
    h('h3', { text: title }),
    desc ? h('p', { text: desc }) : null,
    actions.length ? h('div', { class: 'row', style: 'justify-content:center' }, ...actions) : null));
}

// ---------- 状态刷新 ----------
async function refreshStatus() {
  try {
    S.status = await api('/api/status');
  } catch (e) {
    S.status = null;
  }
  renderStatus();
  clearTimeout(S.pollTimer);
  if (S.status && (S.status.scan.running || S.status.manualBusy)) S.pollTimer = setTimeout(refreshStatus, 1500);
  else if (S.status && S.analysis === undefined) {
    S.analysis = null;
    showView(S.view);
  }
}

function renderStatus() {
  const badge = $('#status-badge');
  const foot = $('#sidebar-foot');
  if (!S.status) {
    badge.className = 'status-chip off';
    badge.textContent = '服务未连接';
    return;
  }
  const st = S.status;
  if (st.mock) {
    badge.className = 'status-chip mock';
    badge.textContent = '演示模式';
  } else if (st.token) {
    badge.className = 'status-chip ok';
    badge.textContent = '已连接百度网盘';
  } else {
    badge.className = 'status-chip off';
    badge.textContent = '未授权';
  }
  const sp = st.snapshot;
  const verText = st.version ? `\n版本 v${st.version}` : '';
  foot.textContent = (sp
    ? `上次扫描 ${fmtDate(sp.scannedAt / 1000)}\n${sp.files.toLocaleString()} 个文件 · ${sp.dirs.toLocaleString()} 个文件夹`
    : '尚未扫描') + verText;
  const scanning = !!st.scan.running;
  $('#scan-progress').classList.toggle('hidden', !scanning);
  $('#scan-btn').classList.toggle('hidden', scanning);
  $('#scan-btn').disabled = !!st.manualBusy;
  const scanBtnLabel = $('#scan-btn .lbl');
  if (scanBtnLabel) scanBtnLabel.textContent = st.scan.hasProgress && !scanning ? '继续扫描' : '扫描网盘';
  if (scanning) {
    // 用最近 20 秒的采样估算速度和剩余时间
    const now = Date.now();
    S.scanSamples = (S.scanSamples || []).filter((s) => now - s.t < 20000);
    S.scanSamples.push({ t: now, done: st.scan.done });
    const first = S.scanSamples[0];
    const rate = now > first.t ? (st.scan.done - first.done) / ((now - first.t) / 1000) : 0;
    const etaSec = rate > 0 && st.scan.pending ? Math.round(st.scan.pending / rate) : null;
    let text = `已扫描 ${st.scan.done.toLocaleString()} 个文件夹，发现 ${st.scan.files.toLocaleString()} 个文件`;
    if (rate > 0) text += ` · ${rate.toFixed(1)} 个/秒`;
    if (etaSec !== null) text += ` · 预计还需 ${etaSec > 120 ? Math.round(etaSec / 60) + ' 分钟' : etaSec + ' 秒'}`;
    if (st.scan.throttled) text += ' · 百度接口限速中，已自动放慢';
    $('#scan-text').textContent = text;
  } else {
    S.scanSamples = [];
  }
}

async function startScan(resume = true) {
  const btn = $('#scan-btn');
  btn.disabled = true;
  try {
    await api('/api/scan', { method: 'POST', body: JSON.stringify({ root: '/', resume }) });
    S.analysis = undefined;
    S.scanSamples = [];
    toast(resume && S.status && S.status.scan.hasProgress ? '从中断处继续扫描' : '开始扫描，文件较多时需要几分钟', 'info');
    refreshStatus();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function loadAnalysis(force = false, details = false, writableOnly = false) {
  // 查重详情可能包含数万组文件，只在进入查重页时加载；服务端会缓存计算结果。
  if (details) {
    try {
      return await api('/api/analysis?details=1' + (writableOnly ? '&writable=1' : ''));
    } catch (e) {
      return null;
    }
  }
  if (S.analysis && !force) return S.analysis;
  try {
    S.analysis = await api('/api/analysis');
  } catch (e) {
    S.analysis = null;
  }
  return S.analysis;
}

// ---------- 执行整理计划 ----------
async function runPlan(ops, { allowTopLevel = false, title = '执行整理' } = {}) {
  if (S.planRunning) { toast('已有批量操作正在执行，请等待完成', 'info'); return null; }
  if (!ops.length) {
    toast('没有需要执行的操作');
    return null;
  }
  const counts = ops.reduce((m, o) => ((m[o.type] = (m[o.type] || 0) + 1), m), {});
  const names = { mkdir: '新建文件夹', move: '移动', rename: '重命名', delete: '删除' };
  const summary = Object.entries(counts).map(([k, v]) => `${names[k]} ${v} 项`).join('，');
  // 执行前按实际授权范围拦截；全盘授权（/）时允许操作全盘，不再硬编码应用目录。
  if (S.status && !S.status.mock) {
    const allowed = (S.status.token && S.status.token.authorizedPaths) || [];
    const permitted = (p) => allowed.some((a) => a === '/' || p === a || p.startsWith(a.replace(/\/$/, '') + '/'));
    const outside = allowed.length ? ops.filter((o) => !permitted(o.path) || (o.dest && !permitted(o.dest))) : [];
    if (outside.length) {
      toast(`有 ${outside.length} 项不在当前授权范围内，已阻止执行。`, 'error', 12000);
      return null;
    }
  }
  const deletes = ops.filter((o) => o.type === 'delete');
  const topDeletes = deletes.filter((o) => o.path.split('/').filter(Boolean).length === 1 && o.isdir !== false);
  let allow = allowTopLevel;
  if (topDeletes.length && !allow) {
    allow = await confirmDialog('包含顶层文件夹',
      h('div', null,
        h('p', { style: 'margin:0 0 8px', text: `将删除 ${topDeletes.length} 个顶层文件夹（连同其中的全部内容）：` }),
        h('div', { class: 'stack' }, topDeletes.slice(0, 6).map((o) => h('code', { class: 'k', style: 'justify-self:start' }, o.path)), topDeletes.length > 6 ? h('span', { class: 'muted small', text: `…以及另外 ${topDeletes.length - 6} 个` }) : null)),
      { okText: '仍然继续', danger: true });
    if (!allow) return null;
  }
  const ok = await confirmDialog(title,
    h('div', null,
      h('p', { style: 'margin:0 0 8px' }, `即将执行：${summary}。`),
      h('p', { class: 'muted', style: 'margin:0' }, '这些操作会直接应用到网盘，建议先确认预览内容无误。'),
      deletes.length ? h('p', { class: 'muted small', style: 'margin:8px 0 0' }, '删除的文件通常可以在百度网盘的回收站中找回，具体以网盘实际策略为准。') : null),
    { okText: '开始执行', danger: deletes.length > 0 });
  if (!ok) return null;

  S.planRunning = true;
  const progText = h('p', { class: 'muted', style: 'margin:0 0 8px', text: `正在执行：0 / ${ops.length} 项` });
  const progFill = h('div', { class: 'progress-inner', style: 'width:0%' });
  const progWrap = h('div', { style: 'margin-bottom:14px' },
    progText,
    h('div', { class: 'progress-outer' }, progFill),
    h('p', { class: 'muted small progress-tip', style: 'margin:6px 0 0' }, '操作期间请勿退出软件；移动和删除大量文件时百度后台可能需要一些时间。'));
  const resultBox = h('div');
  const list = h('div', null, progWrap, resultBox);
  const m = modal({ title: '执行结果', body: list, closable: false });
  const poll = setInterval(async () => {
    try {
      const st = await api('/api/status');
      const mj = st && st.manualJob;
      if (mj && mj.total) {
        const pct = Math.min(100, (mj.done / mj.total) * 100);
        progText.textContent = `正在执行：已处理 ${mj.done} / ${mj.total} 项`;
        progFill.style.width = pct.toFixed(1) + '%';
      } else {
        progText.textContent = `正在执行批量请求，已耗时 ${Math.round((Date.now() - t0) / 1000)} 秒…`;
      }
    } catch {}
  }, 1500);
  const t0 = Date.now();
  try {
    const r = await api('/api/execute', { method: 'POST', body: JSON.stringify({ ops, allowTopLevel: allow, title }) });
    clearInterval(poll);
    S.analysis = null;
    progFill.style.width = '100%';
    progText.textContent = `执行完成：共 ${r.results.length} 项`;
    const tip = progWrap.querySelector('.progress-tip');
    if (tip) tip.remove();
    resultBox.replaceChildren(
      h('div', { class: 'result' },
        h('span', { class: 'result-pill ok' }, icon('check-circle', 13), `成功 ${r.ok}`),
        r.failed ? h('span', { class: 'result-pill bad' }, icon('x-circle', 13), `失败 ${r.failed}`) : null),
    );
    const fails = r.results.filter((x) => !x.ok);
    if (fails.length) {
      const reasons = new Map();
      for (const x of fails) { const reason = x.message || '操作失败'; reasons.set(reason, (reasons.get(reason) || 0) + 1); }
      resultBox.append(
        h('p', { class: 'muted small', style: 'margin:0 0 6px', text: '以下条目需要留意：' }),
        h('div', { class: 'failure-summary' }, [...reasons.entries()].slice(0, 8).map(([reason, count]) => h('div', { class: 'failure-reason' }, h('b', { text: `${count} 项` }), h('span', { text: reason })))),
        h('div', { class: 'failure-list' }, fails.slice(0, 200).map((x) => h('div', { class: 'failure-row' }, h('div', { class: 'mono', text: x.op.path }), h('div', { class: 'muted small', text: x.message || '操作失败' })))));
      if (fails.length > 200) resultBox.append(h('p', { class: 'muted small', text: `还有 ${fails.length - 200} 项未显示（完整明细可在“设置 → 关于 → 导出日志”查看）` }));
    } else {
      resultBox.append(h('p', { style: 'margin:0' }, '全部操作已完成。'));
    }
    const closeBtn = h('button', { class: 'btn primary', text: '好' });
    const footer = [];
    if (r.batchId && r.ok > 0) {
      const undoBtn = h('button', { class: 'btn', text: '撤销这次操作' });
      undoBtn.addEventListener('click', async () => {
        undoBtn.disabled = true;
        const u = await undoBatch(r.batchId);
        m.close();
        if (u) { toast(`已撤销：成功 ${u.ok} 项${u.failed ? `，失败 ${u.failed} 项` : ''}`, u.failed ? 'error' : 'success'); await refreshStatus(); showView(S.view, true); }
      });
      footer.push(undoBtn);
    }
    footer.push(closeBtn);
    m.el.append(h('footer', null, ...footer));
    closeBtn.focus();
    closeBtn.addEventListener('click', () => m.close());
    await refreshStatus();
    showView(S.view, true);
    return r;
  } catch (e) {
    clearInterval(poll);
    m.close();
    toast(e.message, 'error');
    return null;
  } finally {
    S.planRunning = false;
  }
}

// ---------- 导航 ----------
function showView(name, force = false) {
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  S.view = name;
  $('#view-title').textContent = VIEW_TITLES[name] || '';
  const root = $('#view');
  root.scrollTop = 0;
  // 每次渲染用新的容器：页面函数里有 await，旧的渲染流程结束后会写入已被移除的容器，不会污染当前页面
  const view = h('div', { class: 'view-inner' });
  root.replaceChildren(view);
  const render = VIEWS[name];
  if (render) render(view, force);
}

function noSnapshot(view) {
  view.append(emptyState('cloud', '还没有扫描数据', '扫描会读取网盘里的文件列表和大小，只读取信息，不会修改任何内容。',
    h('button', { class: 'btn primary', onClick: () => startScan(true) }, icon('scan', 14), '扫描网盘')));
  return true;
}

// ---------- 撤销与历史 ----------
async function undoBatch(batchId) {
  try {
    const u = await api('/api/undo', { method: 'POST', body: JSON.stringify({ batchId }) });
    S.analysis = null;
    return u;
  } catch (e) {
    toast(e.message, 'error');
    return null;
  }
}

const KIND_NAMES = { mkdir: '新建文件夹', move: '移动', rename: '重命名', delete: '删除' };
async function exportOrganizeLogs() {
  try {
    const r = await api('/api/logs/export');
    if (!r.content) { toast('还没有整理日志', 'error'); return; }
    const blob = new Blob([r.content], { type: 'application/x-ndjson' });
    const a = h('a', { href: URL.createObjectURL(blob), download: '网盘整理日志.jsonl' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(r.truncated ? '日志已导出（仅最近部分）' : '整理日志已导出', 'success');
  } catch (e) { toast(e.message, 'error'); }
}
function historySection() {
  const exportBtn = h('button', { class: 'btn small ghost', onClick: async () => {
    try {
      const r = await api('/api/history');
      const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
      const a = h('a', { href: URL.createObjectURL(blob), download: '网盘整理操作历史.json' });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast('操作历史已导出', 'success');
    } catch (e) { toast(e.message, 'error'); }
  } }, icon('download', 13), '导出');
  const logsBtn = h('button', { class: 'btn small ghost', onClick: exportOrganizeLogs }, icon('doc', 13), '导出日志');
  const panel = h('div', { class: 'panel' }, h('div', { class: 'row' }, h('h2', { style: 'margin:0', text: '最近操作' }), h('span', { class: 'spacer' }), h('span', { class: 'muted small', text: '移动 / 重命名可撤销，删除请在回收站恢复' }), logsBtn, exportBtn));
  const body = h('div');
  panel.append(body);
  (async () => {
    const { batches } = await api('/api/history').catch(() => ({ batches: [] }));
    if (!batches.length) { body.append(h('div', { class: 'empty', text: '还没有执行过整理操作' })); return; }
    body.append(h('div', { class: 'history-list' }, ...batches.slice(0, 20).map((b) => {
      const kinds = Object.entries(b.kinds).map(([k, n]) => `${KIND_NAMES[k] || k} ${n}`).join(' · ');
      const row = h('div', { class: 'history-row' },
        h('div', { class: 'history-main' }, h('b', { text: b.title }), h('span', { class: 'muted small', text: `${fmtDate(b.ts / 1000)} · ${kinds}` })),
        b.undone ? h('span', { class: 'tag', text: '已撤销' })
          : b.reversible ? h('button', { class: 'btn small', onClick: async (e) => {
              const btn = e.currentTarget; btn.disabled = true;
              const u = await undoBatch(b.id);
              if (u) { toast(`已撤销：成功 ${u.ok} 项${u.failed ? `，失败 ${u.failed} 项` : ''}`, u.failed ? 'error' : 'success'); await refreshStatus(); showView(S.view, true); }
              else btn.disabled = false;
            } }, '撤销')
          : h('span', { class: 'muted small', text: '删除走回收站' }));
      return row;
    })));
  })();
  return panel;
}

// ---------- 文件夹选择器 ----------
function pickFolder({ title = '选择文件夹', value = '/' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let cur = value || '/';
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const list = h('div', { class: 'picker-list' });
    const crumbHost = h('div');
    const pathLabel = h('div', { class: 'mono small muted', style: 'margin:6px 0', text: cur });
    const selectBtn = h('button', { class: 'btn primary', text: '选择此文件夹' });
    const renderCrumb = () => {
      crumbHost.replaceChildren(crumbsForPicker(cur, (p) => { cur = p; load(); }));
      pathLabel.textContent = cur;
    };
    const load = async () => {
      renderCrumb();
      list.replaceChildren(h('div', { class: 'empty', text: '加载中…' }));
      try {
        const { entries } = await api('/api/tree?path=' + encodeURIComponent(cur));
        const dirs = entries.filter((e) => e.isdir);
        list.replaceChildren();
        if (!dirs.length) list.append(h('div', { class: 'empty', text: '此文件夹下没有子文件夹' }));
        for (const d of dirs) {
          list.append(h('button', { class: 'picker-item', onClick: () => { cur = d.path; load(); } }, icon('folder', 15), h('span', { text: d.name }), icon('chevron-right', 13)));
        }
      } catch (e) { list.replaceChildren(h('div', { class: 'empty', text: e.message })); }
    };
    const m = modal({
      title,
      wide: true,
      body: h('div', null, crumbHost, pathLabel, list),
      footer: [
        h('button', { class: 'btn', text: '取消', onClick: () => { m.close(); done(null); } }),
        selectBtn,
      ],
      onClose: () => done(null),
    });
    selectBtn.addEventListener('click', () => { done(cur); m.close(); });
    load();
  });
}
function crumbsForPicker(path, onNav) {
  const parts = path.split('/').filter(Boolean);
  const el = h('div', { class: 'crumbs' }, h('a', { onClick: () => onNav('/') }, icon('cloud', 14), '全部文件'));
  let cur = '';
  parts.forEach((p, i) => {
    cur += '/' + p;
    el.append(h('span', { class: 'sep' }, icon('chevron-right', 12)));
    if (i === parts.length - 1) el.append(h('span', { class: 'cur', text: p }));
    else el.append(h('a', { text: p, onClick: () => onNav(cur) }));
  });
  return el;
}

// ---------- 快捷键 ----------
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
  const idx = Number(e.key);
  const order = ['home', 'organize', 'files', 'settings'];
  if (idx >= 1 && idx <= order.length && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) {
    e.preventDefault();
    showView(order[idx - 1]);
  }
});
