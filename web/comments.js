import { button, el, formatTime, resultCard } from './workspace-ui.js';

export function mountComments({ api, byId, action, message, queue }) {
  const prefix = '/api/douyin/comments';
  const form = byId('comment-reply-form');
  const account = byId('comment-account');
  const work = byId('comment-work');
  const workSearch = byId('comment-work-search');
  const workMatches = byId('comment-work-matches');
  const preset = byId('comment-preset');
  const prompt = byId('comment-prompt');
  const resetPrompt = byId('comment-reset-prompt');
  const style = byId('comment-style');
  const confirm = byId('comment-confirm');
  const preview = byId('comment-preview');
  const feedback = byId('comment-feedback');
  const previewFeedback = byId('comment-preview-feedback');
  const results = byId('comment-results');
  const workStatus = byId('comment-work-status');
  const loadWorks = byId('comment-load-works');
  const pendingResults = byId('comment-pending-results');
  const defaultWork = () => new Option('最近发布的 5 个视频', '');
  let previewId = null;
  let accountSignature = null;
  let generation = 0;
  let workRequest = 0;
  let catalogue = [];
  let presets = [];
  let presetsRequest;

  function clearPreview() {
    generation++;
    previewId = null;
    results.replaceChildren();
    message(previewFeedback, '');
    preview.hidden = true;
  }

  function resetWorks() {
    workRequest++;
    clearPreview();
    catalogue = [];
    pendingResults.hidden = true;
    pendingResults.replaceChildren();
    workSearch.value = '';
    filterWorks();
    workStatus.textContent = '';
    loadWorks.textContent = '读取作品';
  }

  function searchText(value) { return value.normalize('NFKC').toLocaleLowerCase().trim(); }

  function filterWorks() {
    const selected = work.value;
    const query = searchText(workSearch.value);
    const terms = query ? query.split(/\s+/u) : [];
    const matched = catalogue.filter(item => terms.every(term => searchText(item.title).includes(term)));
    const included = catalogue.find(item => item.key === selected);
    const visible = included && !matched.includes(included) ? [included, ...matched] : matched;
    work.replaceChildren(defaultWork(), ...visible.map(item =>
      new Option(`${item.title}${item.publishedAt ? ` · ${item.publishedAt}` : ''}`, item.key)));
    if (included) work.value = selected;
    workMatches.hidden = !query;
    workMatches.textContent = matched.length ? `匹配 ${matched.length} 个作品` : '未找到匹配的作品';
  }

  function applyWorks({ items, updatedAt }) {
    const selected = work.value;
    catalogue = items;
    filterWorks();
    if (work.value !== selected) clearPreview();
    if (updatedAt == null) return;
    workStatus.textContent = `本机已保存 ${items.length} 个作品 · 更新于 ${formatTime(updatedAt)}`;
    loadWorks.textContent = '刷新作品';
  }

  function applyPreset() {
    const selected = presets.find(item => item.id === preset.value);
    if (selected) prompt.value = selected.prompt;
  }

  function loadPresets() {
    if (presetsRequest) return;
    presetsRequest = api(`${prefix}/presets`).then(({ items }) => {
      presets = items;
      preset.replaceChildren(...items.map(({ id, label }) => new Option(label, id)));
      if (!prompt.value) applyPreset();
      resetPrompt.disabled = !items.length;
    }).catch(() => {
      presetsRequest = undefined;
      prompt.placeholder = '预设暂未加载，可手动填写提示词';
    });
  }

  async function restoreWorks() {
    loadPresets();
    const name = account.value;
    if (!name) return;
    const version = ++workRequest;
    try {
      const data = await api(`${prefix}/works`, { account: name, mode: 'stored' });
      if (version === workRequest) applyWorks(data);
    } catch { /* 本机读取失败时保留当前下拉列表。 */ }
  }

  function showMode() {
    byId('comment-start').textContent = confirm.checked ? '抽取并生成预览' : '开始自动回复';
    byId('comment-mode').textContent = confirm.checked
      ? '生成后可编辑、跳过或重新生成，再确认发送。'
      : '开始后会入队并自动发送，遇到抖音验证码时暂停。';
  }

  function showPreview(data) {
    previewId = data.previewId;
    for (const item of data.items) {
      const card = el('div', undefined, 'panel result-card');
      const workTitle = el('p', item.work.title, 'meta');
      const heading = el('strong', [item.author, item.postedAt].filter(Boolean).join(' · '));
      const text = el('p', item.text);
      const checkRow = el('div', undefined, 'search-checks');
      const label = el('label');
      const checked = el('input');
      checked.type = 'checkbox';
      checked.checked = Boolean(item.reply);
      label.append(checked, ' 发送这条回复');
      checkRow.append(label);
      const reply = el('input');
      reply.type = 'text';
      reply.maxLength = 100;
      reply.value = item.reply ?? '';
      reply.placeholder = item.reply === null ? 'AI 建议跳过，可手动填写' : '编辑回复';
      reply.setAttribute('aria-label', '回复内容');
      const regenerate = button('重新生成', () => action(card, status, async () => {
        const result = await api(`${prefix}/regenerate`, { previewId, commentKey: item.key, prompt: prompt.value, style: style.value });
        reply.value = result.reply ?? '';
        checked.checked = Boolean(result.reply);
        return { message: result.reply === null ? 'AI 建议跳过这条评论。' : '已重新生成。' };
      }));
      const status = el('p', '', 'feedback');
      status.setAttribute('role', 'status');
      const actions = el('div', undefined, 'actions');
      actions.append(regenerate);
      card.dataset.commentKey = item.key;
      card.append(workTitle, heading, text, checkRow, reply, actions, status);
      results.append(card);
    }
    preview.hidden = !previewId;
  }

  resetWorks();
  showMode();
  account.addEventListener('change', () => { resetWorks(); void restoreWorks(); });
  work.addEventListener('change', clearPreview);
  workSearch.addEventListener('input', filterWorks);
  workSearch.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    work.focus();
  });
  preset.addEventListener('change', applyPreset);
  resetPrompt.addEventListener('click', applyPreset);
  confirm.addEventListener('change', () => { clearPreview(); showMode(); });

  loadWorks.addEventListener('click', () => action(form, feedback, async () => {
    if (!account.value) throw new Error('请先绑定抖音账号。');
    const name = account.value;
    const version = ++workRequest;
    const data = await api(`${prefix}/works`, { account: name, mode: 'refresh' });
    if (version !== workRequest) return { message: '' };
    applyWorks(data);
    const { items } = data;
    return { message: items.length ? `已读取 ${items.length} 个作品。` : '创作者中心当前没有可选作品。' };
  }));

  byId('comment-open-browser').addEventListener('click', () => action(form, feedback, async () => {
    if (!account.value) throw new Error('请先绑定抖音账号。');
    await api('/api/douyin/browser', { account: account.value });
    return { message: '已打开抖音窗口，可以登录或完成验证。' };
  }));

  async function loadPending(name) {
    const { items } = await api(`${prefix}/pending`, { account:name });
    if (account.value !== name) return { message:'' };
    pendingResults.replaceChildren(el('h2', `待核实回复（${items.length}）`));
    pendingResults.hidden = false;
    for (const item of items) {
      const card = resultCard();
      const controls = el('div', undefined, 'actions');
      const record = (sent) => void action(controls, feedback, async () => {
        await api(`${prefix}/manual-result`, { account:name, commentKey:item.key, sent });
        await loadPending(name);
        void queue.refresh();
        return { message:sent ? '已记录人工确认发送。' : '已记录未发送，可重新抽取这条评论。' };
      });
      card.append(el('strong',item.details?.workTitle ?? `历史评论 ${item.key.slice(0,12)}`),
        el('p',formatTime(item.updatedAt),'meta'));
      if (item.details) card.append(el('p',`${item.details.author} · ${item.details.comment}`), el('p',`待核实回复 · ${item.details.reply}`));
      controls.append(button('确认已发送',()=>record(true)),button('确认未发送',()=>record(false)));
      card.append(controls);
      pendingResults.append(card);
    }
    return { message:items.length ? '请在抖音后台核对实际发送结果后确认。' : '当前没有待核实回复。' };
  }

  byId('comment-review-pending').addEventListener('click', () => action(form, feedback, () => {
    if (!account.value) throw new Error('请先绑定抖音账号。');
    return loadPending(account.value);
  }));

  form.addEventListener('submit', event => {
    event.preventDefault();
    void action(form, feedback, async () => {
      if (workSearch.value.trim() && !work.value) throw new Error('请先选择搜到的作品，或清空搜索以使用最近发布的 5 个视频。');
      clearPreview();
      const stage = generation;
      const data = await api(`${prefix}/start`, {
        account: account.value, ...(work.value && { workKey: work.value }), count: byId('comment-count').valueAsNumber,
        style: style.value, prompt: prompt.value, confirm: confirm.checked,
      });
      if (data.task) {
        void queue.refresh();
        return { message: '自动回复已入队，可在队列查看进度。' };
      }
      if (stage !== generation) return { message: '选择已变更，请重新抽取。' };
      showPreview(data);
      if (!work.value) void restoreWorks();
      return { message: data.items.length ? `已检查 ${data.workCount} 个作品，抽取 ${data.items.length} 条评论。`
        : data.workCount ? `检查了 ${data.workCount} 个作品，没有可回复的未回复评论。` : '没有找到已发布的视频。' };
    });
  });

  preview.addEventListener('submit', event => {
    event.preventDefault();
    void action(preview, previewFeedback, async () => {
      const replies = Array.from(results.children).filter(card => card.querySelector('[type=checkbox]').checked)
        .map(card => ({ commentKey: card.dataset.commentKey, reply: card.querySelector('[type=text]').value.trim() }));
      if (!replies.length || replies.some(item => !item.reply)) throw new Error('请勾选要发送的评论并填写回复。');
      await api(`${prefix}/send`, { previewId, replies });
      clearPreview();
      message(feedback, '选中的回复已入队。');
      void queue.refresh();
      return { message: '' };
    });
  });

  return {
    restoreWorks,
    setAccounts(accounts) {
      const bound = accounts.filter(item => item.handle);
      const signature = JSON.stringify(bound);
      if (signature === accountSignature) return;
      accountSignature = signature;
      const selected = account.value;
      account.replaceChildren(...bound.map(item => new Option(`${item.name} · ${item.handle}`, item.name)));
      if (!bound.length) account.add(new Option('请先在设置中绑定账号', ''));
      if (bound.some(item => item.name === selected)) account.value = selected;
      resetWorks();
      if (!form.closest('[data-screen]').hidden) void restoreWorks();
    },
  };
}
