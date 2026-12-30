'use strict';
/* 文件：浏览（服务端分页/排序/过滤）+ 全局搜索 + 批量操作 */

const PAGE_SIZE = 200;

function crumbs(path, onNav) {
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

function thumbIcon(e) {
  const fallback = iconForEntry(e);
  const url = !e.isdir && e.thumbs && (e.thumbs.icon || e.thumbs.url1);
  if (!url) return fallback;
  const img = h('img', { class: 'thumb', src: url, loading: 'lazy', alt: '', title: '点击预览' });
  img.addEventListener('error', () => { img.replaceWith(fallback); }, { once: true });
  img.addEventListener('click', (ev) => { ev.stopPropagation(); previewImage(e); });
  return img;
}
function previewImage(e) {
  const big = e.thumbs && (e.thumbs.url3 || e.thumbs.url2 || e.thumbs.url1);
  if (!big) return;
  const img = h('img', { class: 'preview-img', src: big, alt: e.name });
  const wrap = h('div', { class: 'preview-wrap' }, img);
  img.addEventListener('error', () => { wrap.replaceChildren(h('div', { class: 'empty', text: '缩略图已过期或无法加载，重新扫描后可刷新。' })); }, { once: true });
  const m = modal({ title: e.name, wide: true, body: wrap });
  m.el.append(h('footer', null, h('span', { class: 'mono muted small', style: 'user-select:text', text: e.path }), h('span', { class: 'spacer' }), h('button', { class: 'btn', text: '关闭', onClick: () => m.close() })));
}

VIEWS.files = async (view) => {
  if (!S.status || !S.status.snapshot) return noSnapshot(view);
  S.sel.clear();
  const selCache = new Map();
  const clearSel = () => { S.sel.clear(); selCache.clear(); headerSel.checked = false; headerSel.indeterminate = false; };
  const tableBody = h('tbody');
  const countLabel = h('span', { class: 'muted small' });
  const selLabel = h('span', { class: 'muted small' });
  const headerSel = h('input', { type: 'checkbox' });
  const filter = h('input', { type: 'text', placeholder: '过滤当前目录…', style: 'width:170px' });
  const searchInput = h('input', { type: 'text', placeholder: '全局搜索文件名…', style: 'width:200px' });
  const searchBtn = h('button', { class: 'btn small', text: '搜索' });
  const backBtn = h('button', { class: 'btn small ghost', text: '返回浏览', style: 'display:none' });
  const moreBtn = h('button', { class: 'btn small', text: '加载更多', style: 'margin:10px auto;display:none' });
  const crumbHost = h('div');
  const sort = { key: 'name', dir: 1 };
  let mode = 'browse';        // 'browse' | 'search'
  let entries = [];           // 浏览模式：已加载的服务端分页条目
  let total = 0, hasMore = false, nextOffset = 0, loading = false;
  let searchResults = null;   // 搜索模式结果
  let searchKey = '';
  let visible = PAGE_SIZE;    // 搜索模式客户端分页
  let filterTimer = null;

  const currentList = () => (mode === 'search' ? searchResults : entries);
  const updateSel = () => {
    let shownChecked = 0, shownTotal = 0;
    [...tableBody.children].forEach((tr) => {
      const on = S.sel.has(tr.dataset.path);
      tr.classList.toggle('sel', on);
      const cb = tr.querySelector('input[type=checkbox]');
      if (cb) cb.checked = on;
      if (cb) { shownTotal++; if (on) shownChecked++; }
    });
    headerSel.checked = shownTotal > 0 && shownChecked === shownTotal;
    headerSel.indeterminate = shownChecked > 0 && shownChecked < shownTotal;
    selLabel.textContent = S.sel.size ? `已选 ${S.sel.size} 项` : '';
  };
  headerSel.addEventListener('change', () => {
    const boxes = [...tableBody.querySelectorAll('input[type=checkbox]')];
    boxes.forEach((cb) => {
      const p = cb.closest('tr').dataset.path;
      if (headerSel.checked) {
        S.sel.add(p);
        const found = entries.find((e) => e.path === p) || (searchResults || []).find((e) => e.path === p);
        if (found) selCache.set(p, found);
      } else S.sel.delete(p);
    });
    updateSel();
  });
  filter.addEventListener('input', () => {
    if (mode === 'search') { visible = PAGE_SIZE; renderRows(); }
    else { clearTimeout(filterTimer); filterTimer = setTimeout(() => { if (mode === 'browse') loadBrowse(true); }, 300); }
  });
  moreBtn.addEventListener('click', () => { if (mode === 'search') { visible += PAGE_SIZE; renderRows(); } else loadBrowse(false); });
  searchBtn.addEventListener('click', () => doSearch());
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  backBtn.addEventListener('click', () => { mode = 'browse'; searchResults = null; searchKey = ''; searchInput.value = ''; backBtn.style.display = 'none'; crumbHost.replaceChildren(crumbs(S.cwd, nav)); loadBrowse(true); });

  function browseQuery(offset) {
    return '/api/tree?path=' + encodeURIComponent(S.cwd) + '&sort=' + sort.key + '&dir=' + sort.dir +
      '&q=' + encodeURIComponent(filter.value.trim()) + '&offset=' + offset + '&limit=' + PAGE_SIZE;
  }
  async function loadBrowse(reset) {
    if (loading) return;
    loading = true;
    const offset = reset ? 0 : nextOffset;
    if (reset) { entries = []; nextOffset = 0; tableBody.replaceChildren(); countLabel.textContent = '加载中…'; }
    moreBtn.disabled = true;
    try {
      const r = await api(browseQuery(offset));
      if (mode !== 'browse' || S.cwd !== r.path) return;
      entries = reset ? r.entries : entries.concat(r.entries);
      r.entries.forEach((e) => selCache.set(e.path, e));
      total = r.total; hasMore = r.hasMore; nextOffset = offset + r.entries.length;
      renderRows();
    } catch (e) { countLabel.textContent = ''; toast(e.message, 'error'); }
    loading = false; moreBtn.disabled = false;
  }

  async function doSearch() {
    const key = searchInput.value.trim();
    if (!key) return toast('请输入搜索关键词');
    searchBtn.disabled = true; countLabel.textContent = '搜索中…';
    try {
      const r = await api('/api/search?key=' + encodeURIComponent(key));
      mode = 'search'; searchResults = r.list; searchKey = key; visible = PAGE_SIZE;
      r.list.forEach((e) => selCache.set(e.path, e));
      backBtn.style.display = '';
      crumbHost.replaceChildren(h('div', { class: 'crumbs' }, icon('search', 14), h('span', { class: 'cur', text: `搜索“${key}”` })));
      renderRows();
    } catch (e) { toast(e.message, 'error'); countLabel.textContent = ''; }
    searchBtn.disabled = false;
  }

  function clientSort(list) {
    return [...list].sort((x, y) => {
      if (!!x.isdir !== !!y.isdir) return x.isdir ? -1 : 1;
      let r = 0;
      if (sort.key === 'size') r = (x.size || 0) - (y.size || 0);
      else if (sort.key === 'mtime') r = (x.mtime || 0) - (y.mtime || 0);
      else r = x.name.localeCompare(y.name, 'zh-Hans-CN');
      return r * sort.dir;
    });
  }
  function renderRows() {
    tableBody.replaceChildren();
    let slice, list;
    if (mode === 'search') {
      const q = filter.value.trim().toLowerCase();
      list = q ? searchResults.filter((e) => e.name.toLowerCase().includes(q)) : searchResults;
      list = clientSort(list);
      slice = list.slice(0, visible);
    } else {
      list = entries; slice = entries; // 服务端已排序/过滤/分页
    }
    for (const e of slice) {
      const cb = h('input', { type: 'checkbox', checked: S.sel.has(e.path) });
      const nameCell = mode === 'search'
        ? h('div', { class: 'cell-name' }, thumbIcon(e), h('span', { class: 'name', title: e.path, text: e.name }))
        : h('div', { class: 'cell-name' }, thumbIcon(e), e.isdir ? h('a', { class: 'name', onClick: () => nav(e.path) }, e.name) : h('span', { class: 'name', title: e.path, text: e.name }));
      const tr = h('tr', { 'data-path': e.path, class: S.sel.has(e.path) ? 'sel' : '' },
        h('td', { style: 'width:30px' }, cb),
        h('td', null, nameCell, mode === 'search' ? h('div', { class: 'mono muted small', style: 'user-select:text', text: parentOf(e.path) }) : null),
        h('td', { style: 'width:90px' }, h('span', { class: 'tag ' + (e.isdir ? 'other' : e.label || 'other'), text: e.isdir ? '文件夹' : e.label || '其他' })),
        h('td', { class: 'num', style: 'width:110px', text: fmtSize(e.size) }),
        h('td', { class: 'num muted small nowrap', style: 'width:140px', text: fmtDate(e.mtime) }));
      cb.addEventListener('change', () => { if (cb.checked) { S.sel.add(e.path); selCache.set(e.path, e); } else S.sel.delete(e.path); tr.classList.toggle('sel', cb.checked); updateSel(); });
      tableBody.append(tr);
    }
    if (mode === 'search') {
      countLabel.textContent = `搜索到 ${searchResults.length} 项${list.length !== searchResults.length ? ` · 过滤后 ${list.length}` : ''}${visible < list.length ? ` · 显示 ${slice.length}` : ''}`;
      moreBtn.style.display = visible < list.length ? 'block' : 'none';
      moreBtn.textContent = `加载更多（还有 ${list.length - visible} 项）`;
    } else {
      const filtering = !!filter.value.trim();
      countLabel.textContent = `${filtering ? '过滤后 ' : '共 '}${total} 项 · 已加载 ${entries.length}`;
      moreBtn.style.display = hasMore ? 'block' : 'none';
      moreBtn.textContent = `加载更多（还有 ${Math.max(0, total - entries.length)} 项）`;
    }
    updateSel();
  }
  const th = (key, label, cls = '') => {
    const cell = h('th', { class: (cls + ' sortable').trim(), onClick: () => {
      if (sort.key === key) sort.dir = -sort.dir; else { sort.key = key; sort.dir = 1; }
      view.querySelectorAll('th.sortable').forEach((x) => x.classList.remove('sorted'));
      cell.classList.add('sorted');
      cell.replaceChildren(label, icon(sort.dir === 1 ? 'chevron-up' : 'chevron-down', 11));
      if (mode === 'search') renderRows(); else loadBrowse(true);
    } }, label);
    return cell;
  };
  const nav = async (p) => {
    mode = 'browse'; searchResults = null; backBtn.style.display = 'none';
    S.cwd = p; clearSel(); filter.value = '';
    crumbHost.replaceChildren(crumbs(p, nav));
    loadBrowse(true);
  };
  const action = (label, fn, cls = 'small') => h('button', { class: 'btn ' + cls, text: label, onClick: fn });
  view.append(
    h('div', { class: 'panel panel-flush' },
      h('div', { class: 'toolbar-row', style: 'padding:14px 18px 10px;margin:0' }, crumbHost, h('span', { class: 'spacer' }), searchInput, searchBtn, backBtn),
      h('div', { class: 'toolbar-row', style: 'padding:0 18px 10px;margin:0' },
        filter,
        action('全选', () => { headerSel.checked = true; headerSel.dispatchEvent(new Event('change')); }),
        action('取消选择', () => { headerSel.checked = false; headerSel.dispatchEvent(new Event('change')); }),
        h('span', { class: 'sep' }),
        action('新建文件夹', async () => {
          const name = await promptDialog('新建文件夹', '文件夹名称（可含多级，如 资料/2024）');
          if (!name) return;
          await runPlan([{ type: 'mkdir', path: joinPath(S.cwd, name) }], { title: '新建文件夹' });
          nav(S.cwd);
        }),
        action('移动到…', moveSelected),
        action('重命名', renameSelected),
        h('span', { class: 'sep' }),
        action('删除', deleteSelected, 'small danger'),
        h('span', { class: 'spacer' }),
        selLabel, countLabel,
        h('button', { class: 'btn small ghost', onClick: () => nav(S.cwd) }, icon('refresh', 13), '刷新')),
      h('table', { class: 'list' },
        h('thead', null, h('tr', null,
          h('th', { style: 'width:30px' }, headerSel),
          th('name', '名称'),
          h('th', { style: 'width:90px', text: '类型' }),
          th('size', '大小', 'num'),
          th('mtime', '修改时间', 'num'))),
        tableBody),
      moreBtn,
      h('p', { class: 'muted small', style: 'padding:10px 16px;margin:0' }, '点文件夹名进入；可全局搜索；跨页或筛选后已勾选的项目会保留。')),
  );
  // 任何任务（队列、撤销、其他页面发起）完成后就地重载当前列表，避免仍显示整理前的内容
  setViewReloader(async () => { if (!view.isConnected) return; clearSel(); if (mode === 'search') await doSearch(); else await loadBrowse(true); });
  nav(S.cwd);

  async function getSelectedEntries() {
    if (!S.sel.size) { toast('请先勾选文件或文件夹'); return null; }
    const ents = [...S.sel].map((p) => selCache.get(p)).filter(Boolean);
    if (ents.length !== S.sel.size) toast(`有 ${S.sel.size - ents.length} 个已勾选项目详情已不在当前列表，未包含在本次操作中`, 'info');
    return ents.length ? ents : (toast('勾选项目已失效，请重新勾选', 'error'), null);
  }
  async function moveSelected() {
    const ents = await getSelectedEntries(); if (!ents) return;
    const dest = await pickFolder({ title: `移动 ${ents.length} 项到…`, value: S.cwd });
    if (!dest) return;
    const r = await runPlan(ents.map((e) => ({ type: 'move', path: e.path, dest })), { title: '移动文件' });
    if (r) clearSel();
    mode === 'search' ? doSearch() : loadBrowse(true);
  }
  async function renameSelected() {
    const ents = await getSelectedEntries(); if (!ents) return;
    let r = null;
    if (ents.length === 1) {
      const name = await promptDialog('重命名', '新名称', ents[0].name);
      if (!name) return;
      r = await runPlan([{ type: 'rename', path: ents[0].path, newname: name }], { title: '重命名' });
    } else {
      const prefix = await promptDialog(`批量重命名（${ents.length} 项）`, '统一添加的前缀');
      if (!prefix) return;
      r = await runPlan(ents.map((e) => ({ type: 'rename', path: e.path, newname: prefix + e.name })), { title: '批量添加前缀' });
    }
    if (r) clearSel();
    mode === 'search' ? doSearch() : loadBrowse(true);
  }
  async function deleteSelected() {
    const ents = await getSelectedEntries(); if (!ents) return;
    const folders = ents.filter((e) => e.isdir).length;
    const r = await runPlan(ents.map((e) => ({ type: 'delete', path: e.path, isdir: !!e.isdir })), { title: `删除 ${ents.length} 项${folders ? `（含 ${folders} 个文件夹）` : ''}` });
    if (r) clearSel();
    mode === 'search' ? doSearch() : loadBrowse(true);
  }
};