'use strict';
/* 首页：连接引导 + 网盘体检报告 + 一键建议 + 空间分析 + 操作历史 */

VIEWS.home = async (view) => {
  const st = S.status || (await api('/api/status').catch(() => null));

  // 未连接：引导连接（问题：扫描/连接是隐藏前置，没有引导）
  if (st && !st.mock && !st.token) {
    view.append(emptyState('cloud', '先连接你的百度网盘',
      '连接后即可扫描并整理。也可以先用演示模式体验全部功能，不触碰真实网盘。',
      h('button', { class: 'btn primary', onClick: () => showView('settings') }, icon('key', 14), '去连接百度网盘'),
      h('button', { class: 'btn', onClick: async () => {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ mock: true }) });
        await refreshStatus(); showView('home', true);
      } }, '先用演示模式体验')));
    return;
  }

  // 未扫描：突出的扫描入口
  if (!st || !st.snapshot) {
    const hasProgress = !!(st && st.scan.hasProgress);
    view.append(emptyState('scan', hasProgress ? '上次扫描没有完成' : '扫描你的网盘',
      hasProgress ? '可以从中断处继续，不必重扫已读过的文件夹。扫描只读取信息，不会修改任何内容。' : '扫描会读取文件列表、大小和哈希，用于查重和空间分析。只读取，不修改。',
      h('button', { class: 'btn primary', onClick: () => startScan(true) }, icon(hasProgress ? 'refresh' : 'scan', 14), hasProgress ? '继续扫描' : '开始扫描'),
      hasProgress ? h('button', { class: 'btn', onClick: () => startScan(false) }, '重新扫描') : null));
    return;
  }

  const a = await loadAnalysis();
  if (!a) return noSnapshot(view);
  const t = a.totals;

  // 体检卡片
  const cards = h('div', { class: 'cards' });
  [
    ['file', '文件总数', t.files.toLocaleString(), `${t.dirs.toLocaleString()} 个文件夹${a.mock ? ' · 演示数据' : ''}`],
    ['archive', '总大小', fmtSize(t.bytes), `扫描于 ${fmtDate(a.scannedAt / 1000)}`],
    ['copies', '重复占用', fmtSize(t.duplicateWasted), `${t.duplicateGroups} 组内容相同`],
    ['folder-open', '空文件夹', String(t.emptyDirs), '可一次性清理'],
  ].forEach(([ic, k, v, s]) => cards.append(h('div', { class: 'card' }, h('div', { class: 'k' }, icon(ic, 13), k), h('div', { class: 'v', text: v }), h('div', { class: 's', text: s }))));
  view.append(cards);

  // 容量
  const quotaBox = h('div');
  view.append(h('div', { class: 'panel' }, h('h2', { text: '网盘容量' }), quotaBox));
  api('/api/quota').then((q) => {
    const pct = q.total ? Math.min(100, (q.used / q.total) * 100) : 0;
    quotaBox.append(
      h('div', { class: 'progress-outer', style: 'margin-top:8px' }, h('div', { class: 'progress-inner', style: `width:${pct}%` })),
      h('div', { class: 'row small muted' }, h('span', { text: `已用 ${fmtSize(q.used)}` }), h('span', { class: 'spacer' }), h('span', { text: `总计 ${fmtSize(q.total)} · ${pct.toFixed(1)}%` })));
  }).catch((e) => (quotaBox.textContent = e.message));

  // 一键建议（问题：概览只跳转不行动 → 每条建议直达对应整理目标）
  const go = (goal) => { S.organizeGoal = goal; showView('organize'); };
  const sug = h('div', { class: 'suggest' });
  const row = (ic, tone, text, sub, btnText, goal) => sug.append(h('div', { class: 'suggest-row' },
    h('span', { class: 'suggest-ic ' + tone }, icon(ic, 15)),
    h('div', { class: 'txt' }, text, sub ? h('div', { class: 'sub', text: sub }) : null),
    h('button', { class: 'btn small', onClick: () => go(goal) }, btnText, icon('chevron-right', 12))));
  if (t.duplicateWasted > 0) row('copies', 'red', `${t.duplicateGroups} 组内容相同的文件`, `去重可释放约 ${fmtSize(t.duplicateWasted)}`, '去重', 'dedupe');
  if (t.emptyDirs > 0) row('folder-open', 'orange', `${t.emptyDirs} 个空文件夹`, '可以一次性删除', '清理', 'dedupe');
  if (t.rootFiles > 10) row('inbox', 'blue', `根目录散落 ${t.rootFiles} 个文件`, '建议按类型归类', '归类', 'categorize');
  row('sparkle', 'blue', '让 AI 帮你制定整理方案', '描述你的需求，自动生成并预览', '智能整理', 'ai');
  view.append(h('div', { class: 'panel' }, h('h2', { text: '建议的整理动作' }), sug));

  // 空间分析（折叠进首页，减少独立入口）
  const max = Math.max(1, ...a.topFolders.map((d) => d.size));
  const catMax = Math.max(1, ...a.byCategory.map((c) => c.size));
  const spacePanel = h('div', { class: 'panel' }, h('h2', { text: '空间占用' }));
  const topHost = h('div');
  a.topFolders.slice(0, 8).forEach((d) => topHost.append(h('div', { class: 'hbar' },
    h('div', { class: 'lbl', title: d.path, text: baseName(d.path) }),
    h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${(d.size / max) * 100}%` })),
    h('div', { class: 'val', text: fmtSize(d.size) }))));
  const catHost = h('div', { style: 'margin-top:12px' });
  a.byCategory.forEach((c) => catHost.append(h('div', { class: 'hbar' },
    h('div', { class: 'lbl' }, icon(LABEL_ICONS[c.label] || 'file', 13), ' ', c.label),
    h('div', { class: 'track' }, h('div', { class: 'fill alt', style: `width:${(c.size / catMax) * 100}%` })),
    h('div', { class: 'val', text: `${fmtSize(c.size)} · ${c.count} 个` }))));
  spacePanel.append(h('div', { class: 'space-cols' }, h('div', null, h('div', { class: 'small muted', style: 'margin-bottom:6px', text: '顶层文件夹' }), topHost), h('div', null, h('div', { class: 'small muted', style: 'margin-bottom:6px', text: '按类型' }), catHost)));
  view.append(spacePanel);

  // 操作历史 / 撤销（问题：没有撤销）
  view.append(historySection());
};
