import { chromeBridge } from './chrome-x.js';
import { button, el, externalLink, formatTime, openModal } from './workspace-ui.js';

const stageLabels = {
  collected: '收藏中（待精修）',
  staging: '已推送发布管理',
  published: '已发布',
};
const sourceLabels = {
  x_archive: 'X 采集',
  blog: '原创 Blog',
  manual: '手工作品',
};
const imgSourceLabels = {
  zh: '中文图',
  orig: '原版图',
  blog: 'Blog 卡片',
  upload: '上传图',
};

const imgUrl = path => `/api/collection/image?path=${encodeURIComponent(path)}`;
const segmenter = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'grapheme' }) : null;
function truncateUtf16(text, max = 20) {
  if (!segmenter) return text.slice(0, max).trim();
  let out = '';
  for (const { segment } of segmenter.segment(text)) {
    if (out.length + segment.length > max) break;
    out += segment;
  }
  return out.trim();
}

export function mountCollection({ api, byId, message, action, onStatusChanged }, hooks = {}) {
  const tabs = [...document.querySelectorAll('#collection-tabs [data-col-tab]')];
  const panes = {
    items: byId('collection-items-pane'),
    bookmarks: byId('collection-bookmarks-pane'),
    trash: byId('collection-trash-pane'),
  };
  const summaryBadge = byId('collection-summary');
  const feedback = byId('collection-feedback');
  const results = byId('collection-results');
  const searchInput = byId('col-search');
  const sourceFilter = byId('col-source-filter');
  const stageFilter = byId('col-stage-filter');
  const trashResults = byId('col-trash-results');
  const trashFeedback = byId('col-trash-feedback');

  let activeTab = 'items';
  let items = [];
  let counts = { total: 0, collected: 0, staging: 0, published: 0 };
  let trashItems = [];
  const selectedIds = new Set();

  function showTab(tab) {
    activeTab = panes[tab] ? tab : 'items';
    for (const btn of tabs) {
      btn.setAttribute('aria-selected', String(btn.dataset.colTab === activeTab));
    }
    for (const [key, pane] of Object.entries(panes)) {
      if (pane) pane.hidden = key !== activeTab;
    }
    if (activeTab === 'items') void load();
    else if (activeTab === 'bookmarks') hooks.loadBookmarks?.();
    else if (activeTab === 'trash') void loadTrash();
  }

  for (const btn of tabs) {
    btn.addEventListener('click', () => showTab(btn.dataset.colTab));
  }

  function needsChineseShot(item) {
    if (item.sourceType !== 'x_archive') return false;
    const lang = String(item.language ?? '').trim().toLowerCase();
    if (/^zh(?:[-_]|$)/u.test(lang)) return false;
    return !item.images.some(img => img.source === 'zh');
  }

  async function backfillChineseShot(item, progress) {
    const { item: full } = await api(`/api/trends/archives/${item.sourceId}`);
    if (!full) throw new Error('原 X 素材不存在或已删除。');
    let zhText = (full.translation?.text || '').trim();
    if (!zhText && full.text?.trim()) {
      progress?.('正在调用翻译引擎生成简体中文…');
      const res = await api('/api/trends/translate-text', { text: full.text, language: full.language || '' });
      zhText = (res?.text || '').trim();
    }
    if (!zhText) throw new Error('未能生成中文译文，请检查设置中的翻译引擎配置。');
    progress?.('正在通过 Chrome 扩展注入中文并截取中文图…');
    const zhShot = await chromeBridge('capture-translated', { url: full.url, translatedText: zhText });
    if (!zhShot?.translated?.length) throw new Error('未截取到中文图，请确认已授权 X 标签页。');
    await api(`/api/trends/archives/${full.id}/translated-images`, { translated: zhShot.translated, translatedText: zhText });
    await load();
    onStatusChanged?.();
    return { message: `已补齐 ${zhShot.translated.length} 张中文图与译文。` };
  }

  function openEditorModal(item) {
    const { dialog, body } = openModal(`精修作品 · ${item.title}`);
    body.classList.add('archive-detail');

    const info = el('p', '', 'feedback');
    info.setAttribute('role', 'status');

    const top = el('div', undefined, 'actions');
    const srcBadge = el('span', sourceLabels[item.sourceType] ?? item.sourceType, 'tag-badge');
    srcBadge.dataset.tone = 'info';
    top.append(srcBadge);
    if (item.sourceUrl) {
      const link = externalLink('打开 X 原帖', item.sourceUrl, ['x.com']);
      if (link) top.append(link);
    }
    top.append(button('关闭', () => dialog.close()));
    body.append(top, info);

    const form = el('form', undefined, 'stack');

    const titleHead = el('div', undefined, 'field-head');
    const titleLabel = el('label', '作品标题（抖音图文上限 20 UTF-16 码元）');
    titleLabel.htmlFor = 'col-edit-title';
    const titleTools = el('div', undefined, 'field-head-tools');
    const counter = el('span', '', 'char-counter');
    const trimBtn = button('安全截断至 20 字', () => {
      titleInput.value = truncateUtf16(titleInput.value.trim(), 20);
      syncCounter();
    }, 'quiet btn-xs');
    titleTools.append(counter, trimBtn);
    titleHead.append(titleLabel, titleTools);
    const titleInput = el('input');
    titleInput.id = 'col-edit-title';
    titleInput.maxLength = 120;
    titleInput.value = item.title;
    const syncCounter = () => {
      const len = titleInput.value.trim().length;
      counter.textContent = `${len} / 20`;
      counter.dataset.over = String(len > 20);
      trimBtn.hidden = len <= 20;
    };
    titleInput.addEventListener('input', syncCounter);
    syncCounter();

    const bodyLabel = el('label', '作品正文文案');
    bodyLabel.htmlFor = 'col-edit-body';
    const bodyInput = el('textarea');
    bodyInput.id = 'col-edit-body';
    bodyInput.rows = 6;
    bodyInput.maxLength = 20_000;
    bodyInput.value = item.body;

    const topicsLabel = el('label', '发布话题（逗号或换行分隔，自动加 #）');
    topicsLabel.htmlFor = 'col-edit-topics';
    const topicsInput = el('input');
    topicsInput.id = 'col-edit-topics';
    topicsInput.maxLength = 400;
    topicsInput.value = (item.topics ?? []).join('，');

    const aiActions = el('div', undefined, 'actions');
    const aiPreview = el('section', undefined, 'stack');
    aiPreview.hidden = true;
    const editorialFields = [
      { label: '作品标题', key: 'title', input: titleInput },
      { label: '作品正文', key: 'body', input: bodyInput },
      { label: '发布话题', key: 'topics', input: topicsInput },
    ];

    function suggestEdits(mode) {
      void action(form, info, async () => {
        const snapshot = editorialFields.map(field => ({ ...field, original: field.input.value }));
        const fields = snapshot.filter(field => mode === 'fill' ? !field.original.trim()
          : mode === 'polish' ? field.key === 'body' : field.key !== 'body');
        if (!fields.length) throw new Error('标题、正文和话题都已填写。可使用 AI 润色或生成新的标题与话题。');
        const source = bodyInput.value.trim() || (mode !== 'polish' ? item.body.trim() : '');
        const title = titleInput.value.trim() || item.title.trim();
        if (!source && (mode === 'polish' || !title)) throw new Error('请先填入一些正文或标题，供 AI 参考。');
        aiPreview.replaceChildren();
        aiPreview.hidden = true;
        message(info, '正在生成 AI 建议…');
        const draft = await api('/api/blogs/generate', {
          style: 'collection_edit',
          existingMarkdown: source || title,
          prompt: [
            title ? `参考标题：${title}` : '',
            mode === 'polish' ? '润色现有正文，保持原有长度和段落顺序。'
              : '从原稿提炼标题与话题，正文只能使用原稿中已有的信息。',
          ].filter(Boolean).join('\n'),
        });
        if (!dialog.open || !form.isConnected) return { message: '' };
        const suggestions = {
          title: truncateUtf16(draft.title || '', 20),
          body: draft.markdown || '',
          topics: (draft.topics ?? []).join('，'),
        };
        const changes = fields.filter(field => suggestions[field.key] && suggestions[field.key] !== field.original);
        if (!changes.length) return { message: 'AI 没有建议改动。' };
        aiPreview.append(el('h3', 'AI 建议预览'));
        for (const field of changes) {
          const label = el('label', field.label);
          const example = el('textarea');
          example.value = suggestions[field.key];
          example.readOnly = true;
          example.rows = field.key === 'body' ? 5 : 1;
          label.append(example);
          aiPreview.append(label);
        }
        const controls = el('div', undefined, 'actions');
        const closePreview = () => { aiPreview.hidden = true; aiPreview.replaceChildren(); };
        controls.append(button('应用 AI 建议', () => {
          if (snapshot.some(field => field.input.value !== field.original)) {
            closePreview();
            message(info, '文案已经变更。请基于当前版本重新生成 AI 建议。', true);
            return;
          }
          for (const field of changes) field.input.value = suggestions[field.key];
          syncCounter();
          closePreview();
          message(info, '已应用 AI 建议。请核对后保存。');
        }, 'primary'), button('保留当前内容', () => {
          closePreview();
          message(info, '');
        }));
        aiPreview.append(controls);
        aiPreview.hidden = false;
        return { message: '请预览 AI 建议并选择是否应用。' };
      });
    }

    aiActions.append(
      button('AI 填充空白字段', () => suggestEdits('fill'), 'secondary'),
      button('AI 润色正文', () => suggestEdits('polish'), 'secondary'),
      button('AI 生成标题与话题', () => suggestEdits('metadata'), 'secondary'),
    );

    const tagsLabel = el('label', '内部管理标签（逗号分隔）');
    tagsLabel.htmlFor = 'col-edit-tags';
    const tagsInput = el('input');
    tagsInput.id = 'col-edit-tags';
    tagsInput.maxLength = 400;
    tagsInput.value = (item.tags ?? []).join('，');

    // 图片顺序与增删/启用编辑器
    const draftImages = item.images.map(img => ({ ...img }));
    const imgHeader = el('div', undefined, 'field-head');
    const imgTitle = el('label', '图片顺序与选用管理（拖动顺序即抖音展示顺序，第一张启用图为封面）');
    const quickBtns = el('div', undefined, 'field-head-tools');
    if (draftImages.some(i => i.source === 'zh') && draftImages.some(i => i.source === 'orig')) {
      quickBtns.append(
        button('仅启用中文图', () => {
          for (const img of draftImages) img.enabled = img.source === 'zh';
          renderSorter();
        }, 'quiet btn-xs'),
        button('中英双图全部启用', () => {
          for (const img of draftImages) img.enabled = true;
          renderSorter();
        }, 'quiet btn-xs'),
      );
    }
    imgHeader.append(imgTitle, quickBtns);

    const sorter = el('div', undefined, 'col-image-sorter');
    function renderSorter() {
      sorter.replaceChildren();
      let firstEnabledSeen = false;
      draftImages.forEach((img, idx) => {
        const tile = el('div', undefined, 'col-image-tile');
        tile.dataset.disabled = String(!img.enabled);
        const isCover = img.enabled && !firstEnabledSeen;
        if (isCover) firstEnabledSeen = true;

        const thumb = el('img');
        thumb.src = imgUrl(img.path);
        thumb.alt = img.name;
        thumb.loading = 'lazy';

        const metaRow = el('div', undefined, 'badge-row');
        const idxBadge = el('span', isCover ? `#${idx + 1} 封面` : `#${idx + 1}`, 'tag-badge');
        idxBadge.dataset.tone = isCover ? 'ok' : 'info';
        const srcTag = el('span', imgSourceLabels[img.source] ?? img.source, 'tag-badge');
        metaRow.append(idxBadge, srcTag);

        const ctrls = el('div', undefined, 'col-image-controls');
        if (idx > 0) {
          ctrls.append(button('←', () => {
            [draftImages[idx - 1], draftImages[idx]] = [draftImages[idx], draftImages[idx - 1]];
            renderSorter();
          }, 'quiet btn-xs'));
          ctrls.append(button('首图', () => {
            const [moved] = draftImages.splice(idx, 1);
            moved.enabled = true;
            draftImages.unshift(moved);
            renderSorter();
          }, 'quiet btn-xs'));
        }
        if (idx + 1 < draftImages.length) {
          ctrls.append(button('→', () => {
            [draftImages[idx + 1], draftImages[idx]] = [draftImages[idx], draftImages[idx + 1]];
            renderSorter();
          }, 'quiet btn-xs'));
        }
        ctrls.append(button(img.enabled ? '隐藏' : '启用', () => {
          img.enabled = !img.enabled;
          renderSorter();
        }, img.enabled ? 'secondary btn-xs' : 'primary btn-xs'));

        tile.append(thumb, metaRow, ctrls);
        sorter.append(tile);
      });
    }
    renderSorter();

    const savePayload = () => ({
      title: titleInput.value.trim(),
      body: bodyInput.value,
      topics: topicsInput.value.split(/[,，\n]+/u).map(s => s.trim().replace(/^#/u, '')).filter(Boolean),
      tags: tagsInput.value.split(/[,，\n]+/u).map(s => s.trim()).filter(Boolean),
      images: draftImages,
    });

    const footerActions = el('div', undefined, 'actions');
    const saveOnly = el('button', '保存文案与图片顺序', 'button secondary');
    saveOnly.type = 'submit';
    saveOnly.value = 'save';
    saveOnly.dataset.commit = '';
    const saveAndStage = el('button', '保存并推送至发布管理', 'button primary');
    saveAndStage.type = 'submit';
    saveAndStage.value = 'stage';
    saveAndStage.dataset.commit = '';
    footerActions.append(saveOnly, saveAndStage);

    form.append(titleHead, titleInput, bodyLabel, bodyInput, topicsLabel, topicsInput, aiActions, aiPreview, tagsLabel, tagsInput, imgHeader, sorter, footerActions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const pushToStaging = event.submitter?.value === 'stage';
      void action(form, info, async () => {
        const payload = savePayload();
        if (!payload.title) throw new Error('请输入标题。');
        if (!payload.images.some(img => img.enabled)) throw new Error('请至少启用一张图片。');
        await api(`/api/collection/${encodeURIComponent(item.id)}/update`, payload);
        if (pushToStaging) {
          await api(`/api/collection/${encodeURIComponent(item.id)}/stage`, { stage: 'staging' });
        }
        await load();
        onStatusChanged?.();
        if (pushToStaging) {
          dialog.close();
          hooks.onOpenPublish?.();
          return { message: '已保存并推送至发布管理。' };
        }
        return { message: '文案与图片顺序已保存。' };
      });
    });

    body.append(form);
  }

  function renderItems() {
    if (!results) return;
    const needle = (searchInput?.value || '').trim().toLowerCase();
    const src = sourceFilter?.value || 'all';
    const stg = stageFilter?.value || 'all';
    const filtered = items.filter(item => {
      if (src !== 'all' && item.sourceType !== src) return false;
      if (stg !== 'all' && item.stage !== stg) return false;
      if (needle) {
        const hay = [item.title, item.body, item.author, item.authorName, ...(item.tags ?? []), ...(item.topics ?? [])]
          .join(' ').toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });

    if (summaryBadge) {
      summaryBadge.dataset.state = counts.total ? 'ready' : 'idle';
      summaryBadge.textContent = `共 ${counts.total} 条 · 待精修 ${counts.collected} · 已推送发布 ${counts.staging} · 已发 ${counts.published}`;
    }

    results.replaceChildren();
    if (!filtered.length) {
      results.append(el('p', '当前筛选下没有作品。可以在「1.1 原创 Blog」生成科技卡片，或在「1.2 X 内容搜索」采集内容进入这里。', 'result-summary'));
      return;
    }

    for (const item of filtered) {
      const card = el('article', undefined, 'panel result-card archive-card');
      const head = el('header');
      const checkLabel = el('label', undefined, 'col-check-label');
      const checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selectedIds.has(item.id);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selectedIds.add(item.id);
        else selectedIds.delete(item.id);
      });
      checkLabel.append(checkbox, el('strong', item.title));
      head.append(checkLabel, el('span', formatTime(new Date(item.updatedAt).toISOString()), 'meta'));

      const badges = el('div', undefined, 'badge-row');
      const srcBadge = el('span', sourceLabels[item.sourceType] ?? item.sourceType, 'tag-badge');
      srcBadge.dataset.tone = item.sourceType === 'blog' ? 'ok' : 'info';
      const stgBadge = el('span', stageLabels[item.stage] ?? item.stage, 'tag-badge');
      stgBadge.dataset.tone = item.stage === 'published' ? 'ok' : item.stage === 'staging' ? 'info' : 'warn';
      const enabledCount = item.images.filter(i => i.enabled).length;
      const imgBadge = el('span', `选用 ${enabledCount} / ${item.images.length} 张图`, 'tag-badge');
      imgBadge.dataset.tone = enabledCount ? 'ok' : 'warn';
      badges.append(srcBadge, stgBadge, imgBadge);
      if (needsChineseShot(item)) {
        const warn = el('span', '外文缺中文图', 'tag-badge');
        warn.dataset.tone = 'warn';
        badges.append(warn);
      }

      card.append(head, badges);
      if (item.body) card.append(el('p', item.body.slice(0, 140), 'archive-excerpt'));
      if (item.topics?.length) card.append(el('p', item.topics.map(t => `#${t}`).join(' '), 'meta'));

      // 展示已启用图片缩略图条（按实际发布顺序）
      const enabledImgs = item.images.filter(i => i.enabled);
      if (enabledImgs.length) {
        const strip = el('div', undefined, 'archive-strip');
        for (const [idx, img] of enabledImgs.slice(0, 3).entries()) {
          const link = el('a', undefined, 'archive-thumb');
          link.href = imgUrl(img.path);
          link.target = '_blank';
          link.rel = 'noopener';
          const image = el('img');
          image.src = link.href;
          image.alt = `${item.title} 图 ${idx + 1}`;
          image.loading = 'lazy';
          link.append(image, el('span', `${idx === 0 ? '封面' : `图 ${idx + 1}`} · ${imgSourceLabels[img.source] ?? ''}`));
          strip.append(link);
        }
        card.append(strip);
      }

      const actions = el('div', undefined, 'actions');
      const cardFeedback = el('p', '', 'feedback');
      cardFeedback.setAttribute('role', 'status');

      actions.append(button('编辑文案与图片顺序', () => openEditorModal(item), 'secondary'));
      if (needsChineseShot(item)) {
        actions.append(button('补截中文图', () => action(actions, cardFeedback, () => backfillChineseShot(item, txt => message(cardFeedback, txt))), 'secondary'));
      }
      if (item.stage === 'staging') {
        actions.append(
          button('前往发布管理', () => hooks.onOpenPublish?.(), 'primary'),
          button('移回收藏', () => action(actions, feedback, async () => {
            await api(`/api/collection/${encodeURIComponent(item.id)}/stage`, { stage: 'collected' });
            await load();
            onStatusChanged?.();
            return { message: '已移回待精修收藏。' };
          }), 'quiet'),
        );
      } else {
        actions.append(button('推送至发布管理', () => action(actions, feedback, async () => {
          await api(`/api/collection/${encodeURIComponent(item.id)}/stage`, { stage: 'staging' });
          await load();
          onStatusChanged?.();
          return { message: '已推送至「3.1 发布管理」，可前往配乐并配置发布时间。' };
        }), 'primary'));
      }
      actions.append(button('删除', () => {
        if (!window.confirm(`确定删除作品「${item.title}」吗？`)) return;
        void action(actions, feedback, async () => {
          await api(`/api/collection/${encodeURIComponent(item.id)}/delete`, {});
          selectedIds.delete(item.id);
          await load();
          onStatusChanged?.();
          return { message: '已删除。' };
        });
      }, 'danger'));

      card.append(actions, cardFeedback);
      results.append(card);
    }
  }

  async function load() {
    try {
      const data = await api('/api/collection');
      items = data.items ?? [];
      counts = data.counts ?? { total: items.length, collected: 0, staging: 0, published: 0 };
      renderItems();
    } catch (error) {
      message(feedback, error.message, true);
    }
  }

  async function loadTrash() {
    if (!trashResults) return;
    try {
      trashItems = await api('/api/trends/archives/trash');
      trashResults.replaceChildren();
      if (!trashItems.length) {
        trashResults.append(el('p', '回收站为空。', 'result-summary'));
        return;
      }
      for (const item of trashItems) {
        const card = el('article', undefined, 'panel result-card archive-card');
        const head = el('header');
        head.append(el('strong', item.authorName || `@${item.author}`), el('span', formatTime(item.publishedAt), 'meta'));
        card.append(head);
        if (item.excerpt) card.append(el('p', item.excerpt, 'archive-excerpt'));
        const actions = el('div', undefined, 'actions');
        const rowFeedback = el('p', '', 'feedback');
        actions.append(
          button('恢复素材', () => action(actions, trashFeedback, async () => {
            await api(`/api/trends/archives/${item.id}/restore`, {});
            await loadTrash();
            onStatusChanged?.();
            return { message: '已恢复到收藏管理。' };
          }), 'secondary'),
          button('永久删除', () => {
            if (!window.confirm('永久删除该素材？此操作无法撤销。')) return;
            void action(actions, trashFeedback, async () => {
              await api(`/api/trends/archives/${item.id}/purge`, {});
              await loadTrash();
              return { message: '已永久删除。' };
            });
          }, 'danger'),
        );
        card.append(actions, rowFeedback);
        trashResults.append(card);
      }
    } catch (error) {
      message(trashFeedback, error.message, true);
    }
  }

  searchInput?.addEventListener('input', renderItems);
  sourceFilter?.addEventListener('change', renderItems);
  stageFilter?.addEventListener('change', renderItems);
  byId('col-open-publish')?.addEventListener('click', () => hooks.onOpenPublish?.());

  byId('col-batch-stage')?.addEventListener('click', () => action(byId('collection-tools'), feedback, async () => {
    const ids = [...selectedIds].filter(id => items.some(i => i.id === id));
    if (!ids.length) throw new Error('请先勾选至少一条要推送的作品。');
    for (const id of ids) {
      await api(`/api/collection/${encodeURIComponent(id)}/stage`, { stage: 'staging' });
    }
    selectedIds.clear();
    await load();
    onStatusChanged?.();
    hooks.onOpenPublish?.();
    return { message: `已将 ${ids.length} 条作品推送至「3.1 发布管理」。` };
  }));

  byId('col-translate-all')?.addEventListener('click', () => action(byId('collection-tools'), feedback, async () => {
    message(feedback, '正在批量翻译未译 X 外文素材…');
    const res = await api('/api/trends/archives/translate-all', {});
    await load();
    return { message: `批量翻译完成：新增翻译 ${res.translated} 条，跳过 ${res.skipped} 条。` };
  }));

  byId('col-clear-archives')?.addEventListener('click', () => {
    if (!window.confirm('确定将所有 X 采集素材移入回收站吗？（原创 Blog 不会受影响）')) return;
    void action(byId('collection-tools'), feedback, async () => {
      const res = await api('/api/trends/archives/clear', { permanent: false });
      await load();
      onStatusChanged?.();
      return { message: `已将 ${res.removed} 条 X 采集素材移入回收站。` };
    });
  });

  byId('col-empty-trash')?.addEventListener('click', () => {
    if (!trashItems.length) { message(trashFeedback, '回收站已经是空的。'); return; }
    if (!window.confirm(`永久清空回收站全部 ${trashItems.length} 条素材？此操作不可撤销。`)) return;
    void action(byId('collection-trash-pane'), trashFeedback, async () => {
      const res = await api('/api/trends/archives/clear', { permanent: true });
      await loadTrash();
      return { message: `已永久清空回收站（${res.removed} 条）。` };
    });
  });

  return { load, showTab };
}
