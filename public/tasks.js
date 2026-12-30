'use strict';
/* 任务队列与可后台化执行窗口：任务由后端队列串行执行，弹窗关闭/放后台不影响任务本身。 */

const TASK_ACTIVE = (t) => t && (t.status === 'queued' || t.status === 'running');
const TASK_DONE = (t) => t && !TASK_ACTIVE(t);

const taskUi = {
  tasks: [],
  counts: { running: 0, queued: 0, active: 0 },
  knownActive: new Set(),
  doneWaiters: new Map(), // taskId -> Set<fn(result)>
  listeners: new Set(),   // 任务列表/进度每次刷新后的订阅者
  pollTimer: null,
  dockEl: null,
  modalApi: null,         // 当前打开的任务窗口控制柄 { close, isOpen, refreshFromList }
};

function taskStatusChip(t) {
  if (t.status === 'running') return h('span', { class: 'status-chip info', text: t.stopRequested ? '正在停止后续批次' : '执行中' });
  if (t.status === 'queued') return h('span', { class: 'status-chip', text: '排队中' });
  if (t.status === 'cancelled') return h('span', { class: 'status-chip', text: '已取消' });
  if (t.status === 'error') return h('span', { class: 'status-chip off', text: '执行失败' });
  if (t.stopped) return h('span', { class: 'status-chip mock', text: '已提前停止' });
  return h('span', { class: t.failed ? 'status-chip mock' : 'status-chip ok', text: t.failed ? '部分失败' : '已完成' });
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

function waitForTaskResult(taskId) {
  const existing = taskUi.tasks.find((t) => t.id === taskId && TASK_DONE(t));
  if (existing) return Promise.resolve(existing.status === 'done' ? { ok: existing.ok, failed: existing.failed, batchId: existing.batchId, stopped: existing.stopped } : null);
  return new Promise((resolve) => {
    if (!taskUi.doneWaiters.has(taskId)) taskUi.doneWaiters.set(taskId, new Set());
    taskUi.doneWaiters.get(taskId).add(resolve);
    scheduleTaskPoll(true);
  });
}

function taskListSignature(tasks) {
  return tasks.map((t) => `${t.id}:${t.status}:${t.done}:${t.ok}:${t.stopRequested}`).join('|');
}

async function refreshTaskCenter({ notify = true } = {}) {
  let data;
  try { data = await api('/api/tasks'); } catch { return; }
  const prevSig = taskListSignature(taskUi.tasks);
  taskUi.tasks = data.tasks || [];
  taskUi.counts = { running: data.running || 0, queued: data.queued || 0, active: data.active || 0 };

  let anyFinished = false;
  for (const t of taskUi.tasks) {
    if (TASK_ACTIVE(t)) { taskUi.knownActive.add(t.id); continue; }
    const wasActive = taskUi.knownActive.delete(t.id);
    if (wasActive) {
      anyFinished = true;
      if (notify) {
        if (t.status === 'done') {
          toast(`「${t.title}」${t.stopped ? '已提前停止' : '已完成'}：成功 ${t.ok} 项${t.failed ? `，失败 ${t.failed} 项` : ''}`, t.failed || t.stopped ? 'info' : 'success', 6000);
        } else if (t.status === 'error') {
          toast(`「${t.title}」执行失败：${t.error || '未知错误'}`, 'error', 9000);
        }
      }
    }
    const ws = taskUi.doneWaiters.get(t.id);
    if (ws) {
      taskUi.doneWaiters.delete(t.id);
      const res = t.status === 'done' ? { ok: t.ok, failed: t.failed, batchId: t.batchId, stopped: t.stopped } : null;
      for (const fn of ws) fn(res);
    }
  }
  if (anyFinished) { S.analysis = null; refreshStatus(); reloadCurrentView(); }

  renderTaskNavBadge();
  renderTaskDock();
  const newSig = taskListSignature(taskUi.tasks);
  for (const fn of [...taskUi.listeners]) {
    try { fn(newSig !== prevSig || anyFinished); } catch {}
  }
  scheduleTaskPoll();
}

function scheduleTaskPoll(forceSoon = false) {
  clearTimeout(taskUi.pollTimer);
  const modalOpen = !!(taskUi.modalApi && taskUi.modalApi.isOpen());
  const delay = forceSoon ? 150 : (taskUi.counts.active > 0 || modalOpen || S.view === 'tasks' ? 1500 : 5000);
  taskUi.pollTimer = setTimeout(() => refreshTaskCenter(), delay);
}

function renderTaskNavBadge() {
  const el = document.getElementById('nav-task-badge');
  if (!el) return;
  const n = taskUi.counts.active;
  el.classList.toggle('hidden', !n);
  el.textContent = n > 99 ? '99+' : String(n);
  el.title = `任务队列：${taskUi.counts.running} 个执行中，${taskUi.counts.queued} 个排队中`;
}

function renderTaskDock() {
  const dock = taskUi.dockEl;
  if (!dock) return;
  const active = taskUi.counts.active;
  const modalOpen = !!(taskUi.modalApi && taskUi.modalApi.isOpen());
  const show = active > 0 && !modalOpen && S.view !== 'tasks';
  dock.classList.toggle('hidden', !show);
  if (!show) return;

  const running = taskUi.tasks.find((t) => t.status === 'running');
  const firstQueued = taskUi.tasks.find((t) => t.status === 'queued');
  const cur = running || firstQueued;
  if (!cur) { dock.classList.add('hidden'); return; }
  const pct = running && cur.total ? Math.min(100, (cur.done / cur.total) * 100) : 0;
  const info = h('div', { style: 'flex:1;min-width:0' },
    h('div', { class: 'row', style: 'gap:6px;margin-bottom:6px' },
      h('span', { class: 'status-chip info', style: 'flex-shrink:0', text: running ? '执行中' : '队列等待' }),
      h('b', { class: 'small', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: cur.title, text: cur.title }),
      h('span', { class: 'spacer' }),
      active > 1 ? h('span', { class: 'muted small', style: 'flex-shrink:0', text: `队列共 ${active} 个` }) : null),
    running ? h('div', { class: 'progress-outer', style: 'margin-bottom:6px' }, h('div', { class: 'progress-inner', style: `width:${pct}%` })) : null,
    h('div', { class: 'muted small', text: running ? `已处理 ${cur.done} / ${cur.total} 项 · 成功 ${cur.ok}` : `排队等待中，轮到后自动执行` }));
  dock.replaceChildren(info,
    h('button', { class: 'btn small primary', onClick: () => openTaskModal(cur.id) }, '调出窗口'),
    h('button', { class: 'btn small', onClick: () => showView('tasks') }, '队列'));
}

async function cancelOrStopTask(taskId) {
  return api(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
}

function enqueueUndoForBatch(batchId) {
  return api('/api/tasks', { method: 'POST', body: JSON.stringify({ type: 'undo', batchId }) });
}

async function retryFailedTask(taskId) {
  return api(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: 'POST' });
}

function openTaskModal(taskId) {
  if (taskUi.modalApi && taskUi.modalApi.isOpen()) taskUi.modalApi.close(true);

  const bodyBox = h('div', { class: 'small muted', text: '正在加载任务状态…' });
  const m = modal({
    title: '任务执行', body: bodyBox, footer: [h('span')], wide: true, closable: true,
    onClose: () => {
      if (closed) return;
      closed = true;
      taskUi.listeners.delete(onTick);
      if (taskUi.modalApi === handle) taskUi.modalApi = null;
      refreshStatus();
      const t = taskUi.tasks.find((x) => x.id === taskId);
      if (t && TASK_DONE(t)) { S.analysis = null; showView(S.view, true); }
      renderTaskDock();
      scheduleTaskPoll();
    },
  });
  const footEl = m.el.querySelector('footer');
  const titleEl = m.el.querySelector('header span');
  let closed = false;
  let renderedFinal = false;
  let detailInFlight = false;
  let lastStatus = '';
  let lastStopReq = false;
  let progText = null, progFill = null, progMeta = null;

  const handle = {
    isOpen: () => !closed && m.el.isConnected,
    close: () => { if (!closed) m.close(); },
    refreshFromList: (changed) => {
      if (!handle.isOpen()) return;
      const t = taskUi.tasks.find((x) => x.id === taskId);
      if (!t) { loadDetail(); return; }
      if (TASK_ACTIVE(t)) {
        if (progText && lastStatus === 'running' && t.status === 'running' && progFill && progMeta) {
          progText.textContent = `已处理 ${t.done} / ${t.total} 项`;
          progFill.style.width = (t.total ? Math.min(100, (t.done / t.total) * 100) : 0).toFixed(1) + '%';
          progMeta.textContent = `成功 ${t.ok} 项 · 失败 ${Math.max(0, t.done - t.ok)} 项 · 已用时 ${fmtElapsed(Date.now() - (t.startedAt || Date.now()))}`;
          if (lastStopReq !== t.stopRequested) loadDetail();
          return;
        }
        loadDetail();
      } else if (!renderedFinal || lastStatus !== t.status) {
        loadDetail();
      }
    },
  };

  async function loadDetail() {
    if (detailInFlight) return;
    detailInFlight = true;
    let d;
    try { d = await api('/api/tasks/' + encodeURIComponent(taskId)); } catch (e) {
      detailInFlight = false;
      if (handle.isOpen()) { bodyBox.replaceChildren(h('p', { class: 'muted', text: e.message })); }
      return;
    }
    detailInFlight = false;
    if (!handle.isOpen()) return;
    const { task, detail } = d;
    lastStatus = task.status;
    lastStopReq = task.stopRequested;
    titleEl.textContent = task.title;
    renderedFinal = TASK_DONE(task);

    if (TASK_ACTIVE(task)) {
      bodyBox.classList.remove('muted');
      const isRun = task.status === 'running';
      const pct = isRun && task.total ? Math.min(100, (task.done / task.total) * 100) : 0;
      progText = h('p', { style: 'margin:0 0 8px;font-size:14px;font-weight:600', text: isRun ? `已处理 ${task.done} / ${task.total} 项` : '排队等待中，轮到后自动开始执行' });
      progFill = h('div', { class: 'progress-inner', style: `width:${pct}%` });
      progMeta = h('p', { class: 'muted small', style: 'margin:8px 0 0', text: isRun ? `成功 ${task.ok} 项 · 失败 ${Math.max(0, task.done - task.ok)} 项 · 已用时 ${fmtElapsed(Date.now() - (task.startedAt || Date.now()))}` : `总项目数 ${task.total} 项` });

      const posText = (() => {
        if (isRun) return '';
        const queuedBefore = taskUi.tasks.filter((x) => x.status === 'queued' && (x.createdAt < task.createdAt || (x.createdAt === task.createdAt && x.id < task.id))).length;
        const ahead = (taskUi.counts.running ? 1 : 0) + queuedBefore;
        return ahead > 0 ? `前面还有 ${ahead} 个任务。` : '';
      })();

      bodyBox.replaceChildren(
        h('div', { class: 'row', style: 'margin-bottom:10px' },
          taskStatusChip(task), h('span', { class: 'muted small', text: posText + '关闭本窗口不会中断任务。' })),
        progText,
        h('div', { class: 'progress-outer' }, progFill),
        progMeta,
        h('p', { class: 'muted small', style: 'margin:14px 0 0;padding:10px 12px;background:var(--fill);border-radius:8px',
          text: isRun ? '关闭本窗口不影响执行，可在「任务队列」或右下角进度卡随时调出。' : '关闭本窗口不影响排队，开始执行或完成后会显示进度。' }));

      const stopSlot = h('div', { class: 'row', style: 'gap:6px' });
      if (task.stopRequested) {
        stopSlot.append(h('span', { class: 'muted small', text: '当前这一小批完成后停止…' }));
      } else {
        const stopBtn = h('button', { class: 'btn', text: '停止后续批次', title: '已完成的不受影响，当前正在执行的一批会做完，剩余批次不再执行', onClick: () => {
          stopBtn.replaceWith(
            h('button', { class: 'btn danger small', text: '确认停止后续批次', onClick: () => doCancelOrStop(task.id, true) }),
            h('button', { class: 'btn small', text: '再想想', onClick: () => loadDetail() }));
        } });
        stopSlot.append(stopBtn);
      }
      if (isRun) {
        footEl.replaceChildren(stopSlot, h('span', { class: 'spacer' }), h('button', { class: 'btn primary', text: '放到后台运行', onClick: () => m.close() }));
      } else {
        footEl.replaceChildren(h('button', { class: 'btn danger', text: '取消排队任务', onClick: () => doCancelOrStop(task.id, false) }), h('span', { class: 'spacer' }), h('button', { class: 'btn primary', text: '放到后台（队列里查看）', onClick: () => m.close() }));
      }
      return;
    }

    // 已结束状态
    progText = null; progFill = null; progMeta = null;
    const nodes = [];
    if (task.status === 'cancelled') {
      nodes.push(h('div', { class: 'row', style: 'margin-bottom:10px' }, taskStatusChip(task), h('span', { class: 'muted small', text: '任务在排队阶段被取消，未对网盘执行任何修改。' })));
    } else if (task.status === 'error') {
      nodes.push(h('div', { class: 'row', style: 'margin-bottom:10px' }, taskStatusChip(task), h('span', { class: 'muted small', text: task.error || '任务执行失败' })));
    } else if (detail) {
      const donePct = task.total ? Math.min(100, (task.done / task.total) * 100) : 100;
      nodes.push(
        h('div', { class: 'row', style: 'margin-bottom:10px' }, taskStatusChip(task),
          task.stopped ? h('span', { class: 'muted small', text: `已处理 ${task.done} / ${task.total} 项后停止` }) : h('span', { class: 'muted small', text: `共处理 ${detail.ok + detail.failed} 项` })),
        h('div', { class: 'progress-outer', style: 'margin-bottom:10px' }, h('div', { class: 'progress-inner', style: `width:${donePct}%` })),
        h('div', { class: 'result' },
          h('span', { class: 'result-pill ok' }, icon('check-circle', 13), `成功 ${detail.ok}`),
          detail.failed ? h('span', { class: 'result-pill bad' }, icon('x-circle', 13), `失败 ${detail.failed}`) : null),
      );
      if (task.stopped) {
        nodes.push(h('p', { class: 'small', style: 'margin:0 0 8px;color:var(--orange)' }, '已按你的要求完成当前批次后提前停止，未执行的剩余项未做任何改动。'));
      }
      if (detail.verified > 0) {
        nodes.push(h('p', { class: 'muted small', style: 'margin:0 0 8px', text: `其中 ${detail.verified} 项接口响应超时，已核实文件在网盘中删除成功。` }));
      }
      if (detail.failed) {
        nodes.push(h('p', { class: 'muted small', style: 'margin:0 0 6px', text: '以下条目需要留意：' }));
        nodes.push(h('div', { class: 'failure-summary' }, detail.reasons.map((r) => h('div', { class: 'failure-reason' }, h('b', { text: `${r.count} 项` }), h('span', { text: r.reason })))));
        nodes.push(h('div', { class: 'failure-list' }, detail.fails.map((x) => h('div', { class: 'failure-row' }, h('div', { class: 'mono', text: x.path || '' }), h('div', { class: 'muted small', text: x.message })))));
        if (detail.failed > detail.fails.length) {
          nodes.push(h('p', { class: 'muted small', text: `还有 ${detail.failed - detail.fails.length} 项未显示（完整明细可在“设置 → 关于 → 导出日志”查看）` }));
        }
      }
      if (detail.skippedTotal) {
        nodes.push(h('details', { style: 'margin-top:10px' },
          h('summary', { class: 'muted small', style: 'cursor:pointer', text: `另有 ${detail.skippedTotal} 项未处理或保留（点击展开查看）` }),
          h('div', { class: 'small muted', style: 'margin-top:6px;max-height:160px;overflow:auto' },
            detail.skipped.map((s) => h('div', { class: 'mono', text: `${s.path || ''}　${s.reason}` })),
            detail.skippedTotal > detail.skipped.length ? h('div', { text: `…其余 ${detail.skippedTotal - detail.skipped.length} 项见操作历史` }) : null)));
      }
      nodes.push(h('p', { class: 'muted small', style: 'margin:12px 0 0', text: `完成于 ${fmtDate(task.finishedAt / 1000)} · 用时 ${task.startedAt ? fmtElapsed(task.finishedAt - task.startedAt) : '-'}` }));
    }
    bodyBox.replaceChildren(...nodes);
    bodyBox.classList.remove('muted');

    const footerBtns = [h('button', { class: 'btn', text: '查看任务队列', onClick: () => { m.close(); showView('tasks'); } })];
    if (task.canUndo && task.batchId) {
      const ub = h('button', { class: 'btn', text: '撤销这次操作', onClick: async () => {
        ub.disabled = true; ub.textContent = '正在加入撤销…';
        try {
          const r = await enqueueUndoForBatch(task.batchId);
          S.analysis = null;
          refreshTaskCenter({ notify: false });
          openTaskModal(r.taskId);
          toast('撤销任务已加入队列', 'success');
        } catch (e) {
          toast(e.message, 'error');
          ub.disabled = false; ub.textContent = '撤销这次操作';
        }
      } });
      footerBtns.push(ub);
    }
    if (task.canRetry && detail && detail.failed > 0) {
      const rb = h('button', { class: 'btn', text: `重试失败项（${detail.failed}）`, onClick: async () => {
        rb.disabled = true; rb.textContent = '正在加入队列…';
        try {
          const r = await retryFailedTask(task.id);
          S.analysis = null;
          await refreshTaskCenter({ notify: false });
          openTaskModal(r.taskId);
          toast('失败项已重新加入任务队列', 'success');
        } catch (e) {
          toast(e.message, 'error');
          rb.disabled = false; rb.textContent = `重试失败项（${detail.failed}）`;
        }
      } });
      footerBtns.push(rb);
    }
    footerBtns.push(h('button', { class: 'btn primary', text: '完成', onClick: () => m.close() }));
    footEl.replaceChildren(...footerBtns);
  }

  async function doCancelOrStop(id, isStop) {
    try {
      await cancelOrStopTask(id);
      await refreshTaskCenter({ notify: false });
      await loadDetail();
      if (isStop) toast('已请求停止后续批次：当前正在执行的一小批完成后即停止', 'info', 5000);
    } catch (e) { toast(e.message, 'error'); }
  }

  function onTick(changed) { handle.refreshFromList(changed); }
  taskUi.listeners.add(onTick);
  taskUi.modalApi = handle;
  loadDetail();
  scheduleTaskPoll(true);
}

// ---------- 任务队列页面 ----------
VIEWS.tasks = async (view) => {
  const listHost = h('div');
  const headInfo = h('span', { class: 'muted small' });
  const refreshBtn = h('button', { class: 'btn small', onClick: () => refreshTaskCenter({ notify: false }) }, icon('refresh', 13), '刷新');
  view.append(
    h('div', { class: 'panel' },
      h('div', { class: 'row' }, h('h2', { style: 'margin:0', text: '任务队列' }), headInfo, h('span', { class: 'spacer' }), refreshBtn),
      h('p', { class: 'desc', style: 'margin:8px 0 0', text: '任务按提交顺序执行。关闭窗口不会中断任务，可随时调出；退出软件前请确认队列已执行完。' })),
    listHost);

  function renderList() {
    const tasks = taskUi.tasks;
    const active = tasks.filter(TASK_ACTIVE);
    const finished = tasks.filter(TASK_DONE);
    headInfo.textContent = taskUi.counts.active ? `${taskUi.counts.running} 个执行中 · ${taskUi.counts.queued} 个排队中` : '当前空闲';

    const rowFor = (t) => {
      const pct = t.total ? Math.min(100, (t.done / t.total) * 100) : 0;
      const buttons = [];
      if (TASK_ACTIVE(t)) {
        buttons.push(h('button', { class: 'btn small primary', text: '调出', onClick: () => openTaskModal(t.id) }));
        if (t.status === 'queued') {
          buttons.push(h('button', { class: 'btn small', text: '取消排队', onClick: async (e) => {
            e.currentTarget.disabled = true;
            try { await cancelOrStopTask(t.id); await refreshTaskCenter({ notify: false }); } catch (err) { toast(err.message, 'error'); }
          } }));
        } else {
          buttons.push(h('button', { class: 'btn small', text: t.stopRequested ? '停止中…' : '停止后续批次', disabled: !!t.stopRequested, onClick: async (e) => {
            e.currentTarget.disabled = true;
            try { await cancelOrStopTask(t.id); await refreshTaskCenter({ notify: false }); } catch (err) { toast(err.message, 'error'); }
          } }));
        }
      } else {
        buttons.push(h('button', { class: 'btn small', text: t.status === 'cancelled' ? '查看' : '查看结果', onClick: () => openTaskModal(t.id) }));
        if (t.canRetry && t.failed > 0) {
          buttons.push(h('button', { class: 'btn small', text: `重试失败（${t.failed}）`, onClick: async (e) => {
            const b = e.currentTarget; b.disabled = true;
            try { await retryFailedTask(t.id); await refreshTaskCenter({ notify: false }); toast('失败项已重新加入任务队列', 'success'); }
            catch (err) { toast(err.message, 'error'); b.disabled = false; }
          } }));
        }
      }
      return h('div', { class: 'task-row' },
        h('div', { style: 'flex:1;min-width:240px' },
          h('div', { class: 'row', style: 'margin-bottom:6px;gap:8px' }, taskStatusChip(t), h('b', { text: t.title }), h('span', { class: 'muted small', text: t.status === 'queued' ? `提交于 ${fmtDate(t.createdAt / 1000)}` : t.startedAt ? `开始于 ${fmtDate(t.startedAt / 1000)}` : '' })),
          TASK_ACTIVE(t) ? h('div', { class: 'progress-outer', style: 'margin-bottom:6px;max-width:520px' }, h('div', { class: 'progress-inner', style: `width:${t.status === 'queued' ? 0 : pct}%` })) : null,
          h('div', { class: 'muted small', text: taskRowSubText(t) })),
        h('div', { class: 'row', style: 'gap:8px;flex-shrink:0' }, ...buttons));
    };

    listHost.replaceChildren(
      h('div', { class: 'panel' },
        h('h2', { text: `正在执行与排队（${active.length}）` }),
        active.length ? h('div', null, active.map(rowFor)) : h('div', { class: 'empty', text: '当前没有正在执行或排队等待的任务' })),
      h('div', { class: 'panel' },
        h('h2', { text: `最近完成（${finished.length}）` }),
        finished.length ? h('div', null, finished.map(rowFor)) : h('div', { class: 'empty', text: '还没有执行完成的批量任务' })));
  }

  renderList();
  refreshTaskCenter({ notify: false }).then(renderList);
  const onTick = () => { if (!view.isConnected) { taskUi.listeners.delete(onTick); return; } renderList(); };
  taskUi.listeners.add(onTick);
};

function taskRowSubText(t) {
  if (t.status === 'cancelled') return '未执行即取消';
  if (t.status === 'error') return t.error || '任务执行失败';
  if (t.status === 'queued') return `共 ${t.total} 项等待执行`;
  if (t.status === 'running') return `进度 ${t.done} / ${t.total} 项 · 成功 ${t.ok} · 失败 ${Math.max(0, t.done - t.ok)}${t.startedAt ? ` · 已用时 ${fmtElapsed(Date.now() - t.startedAt)}` : ''}`;
  if (t.stopped) return `已提前停止：已处理 ${t.done} / ${t.total} 项 · 成功 ${t.ok} · 失败 ${t.failed}`;
  return `共处理 ${t.ok + t.failed} 项 · 成功 ${t.ok} · 失败 ${t.failed} · 完成于 ${fmtDate(t.finishedAt / 1000)}`;
}

function initTaskUi() {
  if (taskUi.dockEl) return;
  taskUi.dockEl = h('div', { id: 'task-dock', class: 'task-dock hidden' });
  document.body.append(taskUi.dockEl);
  refreshTaskCenter({ notify: false });
  scheduleTaskPoll();
}
document.addEventListener('DOMContentLoaded', initTaskUi);
