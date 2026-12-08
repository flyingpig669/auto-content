import { mountWorkspace } from './workspace.js';

const byId = id => document.getElementById(id);
const providerForms = [...document.querySelectorAll('[data-provider]')];

async function api(path, data) {
  const options = data === undefined ? {} : {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data),
  };
  const response = await fetch(path, {...options, cache:'no-store'});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error ?? '无法连接本机服务。');
  return result;
}

function message(node, text, error = false) {
  node.textContent = text;
  node.dataset.error = String(error);
}

async function action(root, feedback, work) {
  const buttons = [...root.querySelectorAll('button')];
  buttons.forEach(button => {button.disabled = true;});
  message(feedback, '正在处理…');
  try {
    const result = await work();
    message(feedback, result.message, result.error);
  } catch (error) {
    message(feedback, error.message, true);
  } finally {
    buttons.forEach(button => {button.disabled = false;});
  }
}

function renderAccounts(accounts) {
  const list = byId('account-list');
  list.replaceChildren();
  byId('account-count').textContent = String(accounts.filter(account => account.handle).length);
  if (accounts.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = '还没有登记账号。';
    list.append(empty);
    return;
  }
  for (const {name, handle} of accounts) {
    const row = document.createElement('li');
    const details = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = name;
    const subtitle = document.createElement('small');
    subtitle.textContent = handle ? `已绑定 · ${handle}` : '等待扫码和绑定';
    details.append(title,subtitle);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'button secondary';
    open.textContent = '打开窗口';
    open.addEventListener('click', () => action(row,byId('browser-result'),async () => {
      message(byId('browser-result'), `正在打开 ${name} 的抖音 Chrome 窗口（若发布队列正在执行，将在当前条完成后弹出）…`);
      await api('/api/douyin/browser',{account:name});
      return {message:`已打开 ${name} 的抖音 Chrome 窗口（可在桌面或程序坞切换查看）。`};
    }));
    row.append(details,open);
    list.append(row);
  }
}

function renderProviders(providers) {
  const apiMode = providers?.mode === 'api';
  byId('search-mode').value = apiMode ? 'api' : 'free';
  byId('provider-grid').hidden = !apiMode;
  byId('mode-detail').textContent = apiMode
    ? 'Codex MCP 优先使用 X API，其次使用 Brave。测试连接会发送一次搜索请求。'
    : '网页工作台通过 X 专用 Chrome 搜索，第三方 API 已停用。';
  byId('source-mode').textContent = !providers ? '状态未知' : !apiMode ? 'X 网页搜索'
    : providers.xApi ? 'X API' : providers.braveIndex ? 'Brave Search' : 'Codex 网页搜索';
  for (const form of providerForms) {
    const ready = form.dataset.provider === 'x' ? providers?.xApi : providers?.braveIndex;
    const status = form.querySelector('.status');
    status.dataset.state = ready ? 'ready' : 'idle';
    status.textContent = ready ? '已配置' : providers ? '未配置' : '状态未知';
  }
}

const TRANSLATION_PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.0-flash-001' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
};

let balanceRequest = 0;
const translationBalance = document.createElement('span');
translationBalance.setAttribute('role', 'status');
translationBalance.hidden = true;
byId('translation-mode-overview').after(translationBalance);

async function renderTranslationBalance(provider) {
  const node = translationBalance;
  const request = ++balanceRequest;
  node.hidden = !provider;
  if (!provider) return;
  if (provider === 'gateway') {
    node.textContent = '余额请在当前网关查看';
    return;
  }
  node.textContent = '查询 DeepSeek 余额…';
  try {
    const { balance } = await api('/api/trends/translation/balance');
    if (request !== balanceRequest) return;
    const totals = balance?.balance_infos.map(({ currency, total_balance }) =>
      `${currency === 'CNY' ? '¥' : '$'}${total_balance}`).join(' / ');
    node.textContent = totals ? `余额 ${totals}${balance.is_available ? '' : '（余额不足）'}` : '暂无余额数据';
  } catch (error) {
    if (request === balanceRequest) node.textContent = error.message;
  }
}

function renderTranslation(translation) {
  void renderTranslationBalance(translation?.balanceProvider);
  const status = byId('translation-status');
  const overview = byId('translation-mode-overview');
  const ribbon = byId('ribbon-translation');
  if (!translation) {
    status.dataset.state = 'idle';
    status.textContent = '状态未知';
    if (overview) overview.textContent = '状态未知';
    if (ribbon) ribbon.textContent = '未知';
    return;
  }
  byId('translation-provider').value = translation.provider ?? 'auto';
  byId('llm-base-url').value = translation.llmBaseUrl ?? '';
  byId('llm-model').value = translation.llmModel ?? '';
  const keyInput = byId('llm-api-key');
  keyInput.placeholder = translation.llmConfigured
    ? `已配置（${translation.llmKeyHint ?? '已隐藏'}，留空则保持不变）`
    : '输入 API Key（本机 Ollama 可填 ollama）';
  let shortLabel = '免费翻译';
  if (translation.provider === 'google') {
    status.dataset.state = 'ready';
    status.textContent = '内置免费翻译';
    shortLabel = '内置免费';
  } else if (translation.llmConfigured) {
    status.dataset.state = 'ready';
    status.textContent = `${translation.provider === 'llm' ? '仅大模型' : '大模型优先'} · ${translation.llmModel}`;
    shortLabel = translation.llmModel || '大模型';
  } else if (translation.provider === 'llm') {
    status.dataset.state = 'idle';
    status.textContent = '未配置 Key';
    shortLabel = '未配 Key';
  } else {
    status.dataset.state = 'ready';
    status.textContent = '内置免费翻译（免 Key）';
    shortLabel = '内置免费';
  }
  if (overview) overview.textContent = shortLabel;
  if (ribbon) ribbon.textContent = shortLabel;
}

function renderGlobalTelemetry({ accounts, summary, runtime }) {
  const dot = byId('ribbon-service-dot');
  const serviceEl = byId('ribbon-service');
  const accountEl = byId('ribbon-account');
  const colEl = byId('ribbon-collection');
  const musicEl = byId('ribbon-music');
  const stagingEl = byId('ribbon-staging');
  const sidebarRuntime = byId('sidebar-runtime');
  if (dot) dot.dataset.state = 'ready';
  if (serviceEl) serviceEl.textContent = runtime ? `在线 :${runtime.port}` : '在线';
  if (sidebarRuntime && runtime) {
    sidebarRuntime.textContent = `本机服务 v${runtime.version} · :${runtime.port}`;
  }
  const bound = (accounts ?? []).filter(a => a.handle);
  if (accountEl) accountEl.textContent = bound.length ? bound.map(a => a.name).join(',') : '未绑定';
  if (colEl && summary) {
    colEl.textContent = `${summary.collectionTotal ?? summary.archivesTotal ?? 0} 条`;
  }
  if (musicEl && summary) {
    musicEl.textContent = summary.musicTotal ? `${summary.musicEnabled} / ${summary.musicTotal} 首` : '未加载';
  }
  if (stagingEl && summary) {
    stagingEl.textContent = `${summary.stagingCount ?? 0} 待发`;
  }
}

let cachedLogs = [];
function renderLogs() {
  const box = byId('service-log-box');
  if (!box) return;
  const errorsOnly = Boolean(byId('logs-errors-only')?.checked);
  const filtered = errorsOnly
    ? cachedLogs.filter(line => /->\s*[45]\d\d|err=|失败|异常|\(\d{4,}ms\)/u.test(line))
    : cachedLogs;
  box.textContent = filtered.length
    ? filtered.join('\n')
    : (errorsOnly ? '暂无错误或慢请求记录。' : '暂无日志输出。');
  box.scrollTop = box.scrollHeight;
}

async function loadLogs() {
  const meta = byId('logs-meta');
  const box = byId('service-log-box');
  if (!box) return;
  try {
    const data = await api('/api/logs?limit=120');
    cachedLogs = data.lines ?? [];
    if (meta) {
      meta.textContent = data.updatedAt
        ? `最近 ${cachedLogs.length} / ${data.total} 行 · 更新于 ${new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
        : '日志文件尚未生成。';
    }
    renderLogs();
  } catch (error) {
    if (meta) meta.textContent = error.message;
  }
}

byId('logs-refresh')?.addEventListener('click', () => void loadLogs());
byId('logs-errors-only')?.addEventListener('change', renderLogs);

async function refresh() {
  const {accounts,providers,translation,summary,runtime,providerError} = await api('/api/status');
  renderAccounts(accounts);
  workspace.setAccounts(accounts);
  renderProviders(providers);
  renderTranslation(translation);
  renderGlobalTelemetry({ accounts, summary, runtime });
  byId('service-state').textContent = '运行中';
  message(byId('provider-error'), providerError ?? '', Boolean(providerError));
}

const refreshButton = byId('refresh');
async function refreshOverview(showSuccess) {
  refreshButton.disabled = true;
  try {
    await refresh();
    message(byId('global-result'), showSuccess ? '状态已刷新。' : '');
  } catch (error) {
    byId('service-state').textContent = '连接失败';
    message(byId('global-result'), error.message, true);
  } finally {
    refreshButton.disabled = false;
  }
}
refreshButton.addEventListener('click', () => refreshOverview(true));

const accountForm = byId('douyin-form');
accountForm.addEventListener('submit', event => {
  event.preventDefault();
  const account = byId('account').value.trim();
  const handle = byId('handle').value.trim();
  const binding = event.submitter?.value === 'bind';
  if (binding && !handle) {
    message(byId('douyin-result'),'请先填写要核验的抖音号。',true);
    byId('handle').focus();
    return;
  }
  void action(accountForm,byId('douyin-result'),async () => {
    const result = await api('/api/douyin/connect',{account,...(binding && {expectedHandle:handle})});
    await refresh();
    if (result.state === 'connected') {
      byId('handle').value = '';
      return {message:`已验证并绑定 ${result.account}。`};
    }
    return {message:result.message ?? '窗口已打开。',error:result.state === 'needs_login_or_identity'};
  });
});

const modeForm = byId('mode-form');
modeForm.addEventListener('submit', event => {
  event.preventDefault();
  void action(modeForm,byId('mode-result'),async () => {
    const mode = byId('search-mode').value;
    const settings = await api('/api/trends/mode',{mode});
    renderProviders(settings);
    return {message:mode === 'free' ? '免费模式已开启。' : 'API 模式已开启。'};
  });
});

for (const form of providerForms) {
  const provider = form.dataset.provider;
  const key = provider === 'x' ? 'xToken' : 'braveToken';
  const input = form.querySelector('input');
  const feedback = form.querySelector('.provider-result');

  form.addEventListener('submit', event => {
    event.preventDefault();
    const token = input.value.trim();
    if (!token) {
      message(feedback,'请输入凭据后再保存。',true);
      input.focus();
      return;
    }
    void action(form,feedback,async () => {
      const providers = await api('/api/trends/credentials',{[key]:token});
      input.value = '';
      renderProviders(providers);
      message(byId('provider-error'),'');
      return {message:'已保存，下次搜索时生效。'};
    });
  });

  form.querySelector('[data-action=test]').addEventListener('click', () => action(form,feedback,async () => {
    const result = await api('/api/trends/test',{provider});
    return {message:result.message,error:!result.ok};
  }));

  form.querySelector('[data-action=disable]').addEventListener('click', () => {
    if (!window.confirm('停用此搜索来源的凭据？')) return;
    void action(form,feedback,async () => {
      const providers = await api('/api/trends/credentials',{[key]:null});
      input.value = '';
      renderProviders(providers);
      message(byId('provider-error'),'');
      return {message:'已停用该来源的凭据。'};
    });
  });
}

const translationForm = byId('translation-form');
const translationPreset = byId('translation-preset');
translationPreset.addEventListener('change', () => {
  const preset = TRANSLATION_PRESETS[translationPreset.value];
  if (!preset) return;
  byId('llm-base-url').value = preset.baseUrl;
  byId('llm-model').value = preset.model;
  if (byId('translation-provider').value === 'google') {
    byId('translation-provider').value = 'auto';
  }
});

translationForm.addEventListener('submit', event => {
  event.preventDefault();
  const provider = byId('translation-provider').value;
  const llmBaseUrl = byId('llm-base-url').value.trim();
  const llmModel = byId('llm-model').value.trim();
  const llmApiKey = byId('llm-api-key').value.trim();
  void action(translationForm, byId('translation-result'), async () => {
    const payload = {
      provider,
      llmBaseUrl: llmBaseUrl || null,
      llmModel: llmModel || null,
      ...(llmApiKey ? { llmApiKey } : {}),
    };
    const status = await api('/api/trends/translation', payload);
    byId('llm-api-key').value = '';
    translationPreset.value = '';
    renderTranslation(status);
    return { message: '翻译配置已保存并立即生效。' };
  });
});

byId('translation-test').addEventListener('click', () => action(translationForm, byId('translation-result'), async () => {
  const result = await api('/api/trends/translation/test', {});
  return { message: result.message, error: !result.ok };
}));

byId('translation-clear-key').addEventListener('click', () => {
  if (!window.confirm('清除已保存的大模型 API Key？（清除后将自动使用内置免费翻译）')) return;
  void action(translationForm, byId('translation-result'), async () => {
    const status = await api('/api/trends/translation', { llmApiKey: null });
    byId('llm-api-key').value = '';
    renderTranslation(status);
    return { message: '已清除大模型 API Key。' };
  });
});

const workspace = mountWorkspace({api,byId,message,action,onStatusChanged:()=>void refresh(),loadLogs});
void refreshOverview(false);
