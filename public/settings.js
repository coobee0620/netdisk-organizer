'use strict';
/* 设置：常用项在前，AppKey / 大模型收进“高级设置”（渐进披露） */

VIEWS.settings = async (view) => {
  const st = S.status || (await api('/api/status').catch(() => null));
  const cfg = st || {};
  const appKey = h('input', { type: 'text', class: 'wide', placeholder: '在开放平台创建应用后获得', spellcheck: 'false' });
  const appSecret = h('input', { type: 'password', class: 'wide', placeholder: '只保存在本机', spellcheck: 'false' });
  const redirect = h('input', { type: 'text', class: 'wide', value: cfg.redirectUri || 'http://127.0.0.1:8765/callback', spellcheck: 'false' });
  const saveBtn = h('button', { class: 'btn primary', text: '保存应用设置' });
  const authBtn = h('button', { class: 'btn primary', text: '发起授权' });
  const manualBox = h('div', { class: 'field hidden' });
  const tokenBox = h('div');
  const keyState = h('span', { class: 'muted small', text: cfg.appKeySet ? '已保存 AppKey（不回显）' : '尚未保存' });
  const llm = cfg.llm || {};
  const llmEnabled = h('input', { type: 'checkbox', checked: !!llm.enabled });
  const llmProvider = h('select', null, h('option', { value: 'openai', text: 'OpenAI 兼容接口' }), h('option', { value: 'ollama', text: 'Ollama 本地模型' }));
  llmProvider.value = llm.provider || 'openai';
  const llmBase = h('input', { type: 'text', class: 'wide', value: llm.baseUrl || 'https://api.openai.com/v1', spellcheck: 'false' });
  const llmModel = h('input', { type: 'text', class: 'wide', value: llm.model || '', placeholder: '模型名称', spellcheck: 'false' });
  const llmKey = h('input', { type: 'password', class: 'wide', placeholder: llm.apiKeySet ? '已保存，留空表示不修改' : 'API Key（只保存在本机）', spellcheck: 'false' });
  const llmState = h('span', { class: 'muted small', text: llm.apiKeySet ? '已保存 API Key（不回显）' : '尚未保存 API Key' });
  const llmTest = h('button', { class: 'btn', text: '测试连接' });
  const llmSave = h('button', { class: 'btn primary', text: '保存大模型设置' });

  function renderToken() {
    tokenBox.replaceChildren();
    if (cfg.token) {
      tokenBox.append(h('div', { class: 'row', style: 'margin-bottom:8px' }, h('span', { class: 'status-chip ok', text: '已授权' }),
        h('button', { class: 'btn small', style: 'margin-left:auto', onClick: async () => {
          if (!(await confirmDialog('解除授权', h('p', { style: 'margin:0' }, '解除后需要重新授权才能访问网盘。'), { okText: '解除授权', danger: true }))) return;
          await api('/api/auth/logout', { method: 'POST' });
          toast('已解除授权', 'success'); refreshStatus(); showView('settings', true);
        } }, '解除授权')),
        h('div', { class: 'kv' },
          h('span', { class: 'k', text: '权限' }), h('span', { class: 'v', text: cfg.token.scope || '-' }),
          h('span', { class: 'k', text: '目录范围' }), h('span', { class: 'v', text: (cfg.token.authorizedPaths || []).join('　') || '未返回' }),
          h('span', { class: 'k', text: '有效期至' }), h('span', { class: 'v', text: cfg.token.expiresAt ? fmtDate(cfg.token.expiresAt / 1000) : '-' })));
    } else {
      tokenBox.append(h('p', { class: 'desc', style: 'margin:0' }, '尚未授权。先在“高级设置”填写 AppKey 和 SecretKey 并保存，再点击“发起授权”。'));
    }
  }
  renderToken();

  saveBtn.addEventListener('click', async () => {
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify({ appKey: appKey.value, appSecret: appSecret.value, redirectUri: redirect.value }) });
      toast('应用设置已保存', 'success'); appSecret.value = ''; await refreshStatus(); showView('settings', true);
    } catch (e) { toast(e.message, 'error'); }
  });
  function showManualCode(...intro) {
    manualBox.classList.remove('hidden'); manualBox.replaceChildren();
    const code = h('input', { type: 'text', class: 'wide', placeholder: '粘贴回调地址里 code= 后面的那一串', spellcheck: 'false' });
    manualBox.append(...intro, h('div', { class: 'row', style: 'margin-top:6px' }, code, h('button', { class: 'btn small', text: '提交', onClick: async () => {
      if (!code.value.trim()) return toast('请先粘贴授权码');
      try { await api('/api/auth/code', { method: 'POST', body: JSON.stringify({ code: code.value.trim() }) }); toast('授权成功', 'success'); manualBox.classList.add('hidden'); cfg.token = (await api('/api/status')).token; renderToken(); refreshStatus(); }
      catch (e) { toast(e.message, 'error'); }
    } })));
    code.focus();
  }
  const manualLink = h('a', { href: '#', style: 'font-size:12px', text: '授权页没有自动跳回？手动粘贴授权码', onClick: (e) => { e.preventDefault(); showManualCode(h('label', { text: '复制跳转后地址中 code= 后面、& 之前的那一串，粘贴到这里：' })); } });
  authBtn.addEventListener('click', async () => {
    authBtn.disabled = true; authBtn.textContent = '等待授权…'; manualBox.classList.add('hidden');
    try {
      const r = await api('/api/auth/start', { method: 'POST' });
      if (r.manual) { showManualCode(h('label', { text: '先打开下面的授权页并确认，再把跳转后地址里的授权码粘贴到这里。' }), h('a', { href: r.authorizeUrl, target: '_blank', text: r.authorizeUrl, style: 'word-break:break-all;font-size:12px' })); return; }
      const w = await api('/api/auth/wait'); cfg.token = w.token; toast('授权成功', 'success'); renderToken(); refreshStatus();
    } catch (e) { toast(e.message, 'error'); }
    finally { authBtn.disabled = false; authBtn.textContent = '发起授权'; }
  });
  llmTest.addEventListener('click', async () => {
    llmTest.disabled = true;
    try { const r = await api('/api/llm/test', { method: 'POST', body: JSON.stringify({ llm: { enabled: true, provider: llmProvider.value, baseUrl: llmBase.value, model: llmModel.value, apiKey: llmKey.value } }) }); toast(`连接成功：${r.model}`, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    llmTest.disabled = false;
  });
  llmSave.addEventListener('click', async () => {
    llmSave.disabled = true;
    try { await api('/api/config', { method: 'POST', body: JSON.stringify({ llm: { enabled: llmEnabled.checked, provider: llmProvider.value, baseUrl: llmBase.value, model: llmModel.value, apiKey: llmKey.value } }) }); llmKey.value = ''; llmState.textContent = '已保存 API Key（不回显）'; toast('大模型设置已保存', 'success'); await refreshStatus(); }
    catch (e) { toast(e.message, 'error'); }
    llmSave.disabled = false;
  });
  const advanced = h('details', { class: 'advanced' },
    h('summary', null, icon('gear', 14), '高级设置（AppKey / 大模型）'),
    h('div', { class: 'advanced-body' },
      h('div', { class: 'panel' }, h('h2', { text: '开放平台应用' }),
        h('div', { class: 'form-grid' },
          h('label', { text: 'AppKey' }), h('div', { class: 'row' }, appKey, keyState),
          h('label', { text: 'SecretKey' }), appSecret,
          h('label', { text: '授权回调地址' }), redirect,
          h('span'), h('div', { class: 'row' }, saveBtn, h('span', { class: 'muted small', text: '回调地址需与开放平台后台完全一致' })))),
      h('div', { class: 'panel' }, h('h2', { text: '大模型辅助' }),
        h('p', { class: 'desc', text: '用于梳理整理意图、处理规则难以判断的重命名和分类。只提供建议，不能删除文件。' }),
        h('div', { class: 'form-grid' },
          h('label', { text: '启用' }), h('label', { class: 'check' }, llmEnabled, '启用大模型辅助'),
          h('label', { text: '服务类型' }), llmProvider,
          h('label', { text: '服务地址' }), llmBase,
          h('label', { text: '模型名称' }), llmModel,
          h('label', { text: 'API Key' }), h('div', { class: 'row' }, llmKey, llmState),
          h('span'), h('div', { class: 'row wrap' }, llmSave, llmTest, h('span', { class: 'muted small', text: '本地 Ollama 通常不需要 API Key' })))),
      h('div', { class: 'panel' }, h('h2', { text: '如何获取 AppKey' }),
        h('ol', { class: 'steps' },
          h('li', null, '打开 ', h('a', { href: 'https://pan.baidu.com/union', target: '_blank', text: '百度网盘开放平台' }), '，登录并完成实名认证。'),
          h('li', null, '控制台「创建应用」：用途选「个人使用」，类别选「软件」，填名称和至少 30 字描述。'),
          h('li', null, '在应用详情页记录 AppKey 和 SecretKey，填到上方并保存。'),
          h('li', null, '在「安全设置」添加回调地址 ', h('code', { class: 'k', text: 'http://127.0.0.1:8765/callback' }), '，修改后最多 1 小时生效。'),
          h('li', null, '回到上方点「发起授权」，在打开的页面选择全盘授权并确认。')))));

  const versionText = cfg.version ? `v${cfg.version}` : '';
  const aboutPanel = h('div', { class: 'panel' },
    h('div', { class: 'row' }, h('h2', { style: 'margin:0', text: '关于' }), h('span', { class: 'status-chip ok', text: `网盘整理 ${versionText}` }), h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onClick: exportOrganizeLogs }, icon('doc', 13), '导出日志'),
      h('a', { class: 'btn small', href: 'https://github.com/coobee0620/netdisk-organizer/releases/latest', target: '_blank', text: '前往 GitHub 查看新版本' })),
    h('p', { class: 'desc', text: '百度网盘文件整理工具：支持内容查重、空目录清理、按类型归类、文件批量管理与 AI 辅助整理。配置和令牌只保存在本机，不会上传。' }),
    h('div', { class: 'kv' },
      h('span', { class: 'k', text: '当前版本' }), h('span', { class: 'v', text: versionText || '未知' }),
      h('span', { class: 'k', text: '数据目录' }), h('span', { class: 'v', text: cfg.dataDir || '-' }),
      h('span', { class: 'k', text: '反馈与更新' }), h('span', { class: 'v' }, h('a', { href: 'https://github.com/coobee0620/netdisk-organizer/releases', target: '_blank', text: 'GitHub Releases（下载安装包）' }))));

  view.append(
    h('div', { class: 'panel' }, h('h2', { text: '百度网盘授权' }), tokenBox,
      h('div', { class: 'row', style: 'margin-top:12px' }, authBtn, h('span', { class: 'muted small', text: '点击后打开浏览器，请在授权页选择「全盘授权」。' })),
      h('div', { style: 'margin-top:8px' }, manualLink), manualBox),
    advanced,
    aboutPanel);
};

// ---------- 启动 ----------
document.addEventListener('DOMContentLoaded', () => {
  mountIcons();
  document.querySelectorAll('#nav button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#scan-btn').addEventListener('click', () => startScan(true));
  $('#scan-cancel').addEventListener('click', () => api('/api/scan/cancel', { method: 'POST' }).catch(() => {}));
  showView('home');
  refreshStatus();
});
