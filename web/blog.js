import { blogCaptionBody, cleanDouyinTopics } from './douyin-caption-text.js';
import { button, el, externalLink, fillAccountOptions, formatTime, mediaThumbnail, modalActions, openModal, parseDouyinTopics, resultCard, splitDouyinTopics } from './workspace-ui.js';
import { sampleChromeSearch } from './x-search.js';

import { aiBodyEditLabels, aiBodyLengthNote, captionLimitWarning, showCaptionCount, collectionImageUrl, createAiBodyLengthFields, createTitleField, createTopicsField, dispatchModes, fillMusicOptions, fillOptions, formatBeijingInput, musicPlanFromValue, truncateUtf16, visibilityLabels } from './publishing-ui.js';

const THEME_LABELS = {
  quantum: '量子深蓝',
  pure_black: '黑底白字 · 原帖截图风',
};

const DEMO_PURE_BLACK = {
  title: '偶尔和非工程师朋友聊天',
  subtitle: '',
  topics: 'AI, PhyAI, 人工智能',
  markdown: `偶尔和不是工程师的朋友聊天，会发现他们对 AI 的了解大概落后一年左右。

现在还有不少人在感叹 ChatGPT 对话很厉害，却不知道真正的分水岭已经变成能自己写代码、跑终端、调工具的 Agent 闭环。`,
};

const DEMO_BLOG = {
  title: '为什么 AI Agent 正在重写软件架构？',
  subtitle: 'PhyAI 深度观察 · 从确定性代码到推理闭环',
  topics: 'AI, Agent, 人工智能, 科技前沿',
  markdown: `## 01 · 从「写死流程」到「目标驱动」

传统软件的核心是 **if-else 状态机**，开发者必须提前穷举每一种边界情况；而新一代 **AI Agent** 把推理引擎接入执行回路，让系统在运行期动态规划工具调用。

> 当模型具备「规划 + 记忆 + 工具调用」三要素，软件不再只是被动响应点击的工具，而是可持续运转的数字同事。

## 02 · 真正拉开差距的三个工程细节

- **上下文信噪比**：盲目塞入全量日志只会稀释注意力，必须做结构化摘要与按需检索
- **确定性护栏**：高风险动作（发布、支付、删除）必须经过 \`Schema 校验\` 与串行队列隔离
- **可观测与回放**：每一步决策都留痕，失败可单步重试而不是推倒重来

---page---

## 03 · 极简 Agent 执行骨架

\`\`\`ts
while (!goal.done) {
  const plan = await model.reason(state, tools);
  const observation = await sandbox.execute(plan.action);
  state = memory.compress(state, observation);
}
\`\`\`

## 04 · PhyAI 结语

未来三年，最稀缺的不是「会调 API 的人」，而是能把 **物理直觉、工程约束与模型能力** 结合起来的架构设计者。

关注 **PhyAI**，一起追踪 AI、物理与前沿计算系统的真实演进。`,
};

export function mountBlogStudio({ api, byId, message, action, onStatusChanged, queue: publishQueue, wechat }, hooks = {}) {
  const form = byId('blog-form');
  const idInput = byId('blog-id');
  const titleInput = byId('blog-title');
  const titleCounter = byId('blog-title-counter');
  const subtitleInput = byId('blog-subtitle');
  const authorInput = byId('blog-author');
  const themeInput = byId('blog-theme');
  const aspectInput = byId('blog-aspect');
  const scaleInput = byId('blog-scale');
  const fontSizeInput = byId('blog-font-size');
  const topicsInput = byId('blog-topics');
  const markdownInput = byId('blog-markdown');
  const feedback = byId('blog-feedback');
  const trendSources = byId('blog-trend-sources');
  const previewSlides = byId('blog-preview-slides');
  const previewBadge = byId('blog-preview-badge');
  const quickPublishBtn = byId('blog-quick-publish-btn');
  const wechatBtn = byId('blog-wechat-btn');
  const collectBtn = byId('blog-collect-btn');
  const openCollectionBtn = byId('blog-open-collection');
  const publishFeedback = byId('blog-publish-feedback');
  const list = byId('blog-list');

  const aiBodyLength = createAiBodyLengthFields('blog-ai-body-length');
  byId('blog-ai-body-length').replaceWith(aiBodyLength.fields);

  let currentPost = null;
  let posts = [];

  wechatBtn.addEventListener('click', () => {
    if (currentPost) void wechat.open({ type: 'blog', id: currentPost.id });
  });

  function workingCaption() {
    return {
      title:titleInput.value.trim(),
      subtitle:subtitleInput.value.trim(),
      markdown:markdownInput.value.trim(),
      topics:splitDouyinTopics(topicsInput.value),
      author:authorInput.value.trim() || 'PhyAI',
    };
  }

  function countBlogCaption(counter, { title, subtitle, markdown, author, topics }) {
    return showCaptionCount(counter, blogCaptionBody(markdown, subtitle, title), cleanDouyinTopics([author, ...topics]));
  }

  function updateBodyCount() {
    countBlogCaption(byId('blog-body-count'), workingCaption());
  }
  for (const input of [markdownInput, subtitleInput, authorInput, topicsInput]) {
    input.addEventListener('input', updateBodyCount);
  }

  function updateTitleCounter() {
    if (!titleCounter || !titleInput) return;
    const len = titleInput.value.trim().length;
    titleCounter.textContent = `${len} / 20（抖音封面标题，超长将安全截断）`;
    titleCounter.dataset.over = String(len > 20);
    updateBodyCount();
  }
  titleInput?.addEventListener('input', updateTitleCounter);

  function renderPreview(post) {
    currentPost = post;
    if (!previewSlides) return;
    previewSlides.replaceChildren();
    const ready = Boolean(post?.slides?.length);
    if (quickPublishBtn) quickPublishBtn.disabled = !ready;
    wechatBtn.disabled = !ready;
    if (collectBtn) collectBtn.disabled = !ready;
    if (!ready) {
      if (previewBadge) {
        previewBadge.dataset.state = 'idle';
        previewBadge.textContent = '待渲染';
      }
      previewSlides.append(el('p', '左侧填写 Markdown 并点击「渲染科技风图文卡片」，这里会展示高清 1080×1440 科技卡片预览。', 'result-summary'));
      return;
    }
    if (previewBadge) {
      previewBadge.dataset.state = 'ready';
      previewBadge.textContent = `已生成 ${post.slides.length} 张 · ${THEME_LABELS[post.theme] ?? post.theme}`;
    }
    const cacheBust = post.updatedAt || Date.now();
    const resLabel = post.pixelWidth && post.pixelHeight
      ? `${post.pixelWidth}×${post.pixelHeight}${post.scale === 2 ? ' (2x超清)' : ''}`
      : '1080×1440';
    for (const [idx, slide] of post.slides.entries()) {
      const url = `/api/blogs/${encodeURIComponent(post.id)}/slide/${encodeURIComponent(slide)}?v=${cacheBust}`;
      previewSlides.append(mediaThumbnail(url,
        `第 ${String(idx + 1).padStart(2, '0')} / ${String(post.slides.length).padStart(2, '0')} 页 · ${resLabel}`,
        `${post.title} 第 ${idx + 1} 页`, 'blog-slide-card'));
    }
  }

  function loadIntoEditor(post) {
    if (!post) return;
    idInput.value = post.id;
    titleInput.value = post.title;
    subtitleInput.value = post.subtitle || '';
    authorInput.value = post.authorName || 'PhyAI';
    themeInput.value = post.theme || 'quantum';
    if (aspectInput) aspectInput.value = post.aspectRatio || '9:16';
    if (scaleInput) scaleInput.value = String(post.scale || 2);
    if (fontSizeInput) fontSizeInput.value = post.fontSize || 'large';
    topicsInput.value = (post.topics ?? []).join(', ');
    markdownInput.value = post.markdown || '';
    showTrendSources();
    updateTitleCounter();
    renderPreview(post);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderList() {
    if (!list) return;
    list.replaceChildren();
    if (!posts.length) {
      list.append(el('p', '还没有原创 Blog。点击「填充 PhyAI 科技示例」即可一键体验科技风图文生成！', 'result-summary'));
      return;
    }
    for (const post of posts) {
      const card = resultCard('archive-card');
      const head = el('header');
      head.append(el('strong', post.title), el('span', formatTime(new Date(post.updatedAt).toISOString()), 'meta'));
      const badges = el('div', undefined, 'badge-row');
      const brand = el('span', post.authorName || 'PhyAI', 'tag-badge');
      brand.dataset.tone = 'info';
      const theme = el('span', THEME_LABELS[post.theme] ?? post.theme, 'tag-badge');
      const count = el('span', `${post.slides.length} 张科技图`, 'tag-badge');
      count.dataset.tone = 'ok';
      badges.append(brand, theme, count);
      card.append(head, badges);
      if (post.subtitle) card.append(el('p', post.subtitle, 'meta'));
      if (post.slides?.length) {
        const strip = el('div', undefined, 'archive-strip');
        const firstUrl = `/api/blogs/${encodeURIComponent(post.id)}/slide/${encodeURIComponent(post.slides[0])}?v=${post.updatedAt}`;
        strip.append(mediaThumbnail(firstUrl,`封面 · 共 ${post.slides.length} 张`,post.title));
        card.append(strip);
      }
      const actions = el('div', undefined, 'actions');
      const rowFeedback = el('p', '', 'feedback');
      rowFeedback.setAttribute('role', 'status');
      actions.append(
        button('一键发布', () => void openQuickPublishConfirm(post), 'primary'),
        button('发微信公众号', () => void wechat.open({ type: 'blog', id: post.id }), 'secondary'),
        button('编辑与预览', () => loadIntoEditor(post), 'secondary'),
        button('收入收藏管理', () => action(actions, rowFeedback, async () => {
          await api('/api/collection/from-blog', { blogId: post.id });
          onStatusChanged?.();
          hooks.onCollected?.();
          return { message: '已收入「1.3 收藏管理」。' };
        }), 'quiet'),
        button('删除', () => {
          if (!window.confirm(`确定删除原创 Blog「${post.title}」吗？`)) return;
          void action(actions, rowFeedback, async () => {
            await api(`/api/blogs/${encodeURIComponent(post.id)}/delete`, {});
            if (currentPost?.id === post.id) renderPreview(null);
            await load();
            onStatusChanged?.();
            return { message: '已删除。' };
          });
        }, 'danger'),
      );
      card.append(actions, rowFeedback);
      list.append(card);
    }
  }

  async function load() {
    try {
      posts = await api('/api/blogs');
      renderList();
      if (!currentPost && posts.length) renderPreview(posts[0]);
    } catch (error) {
      message(feedback, error.message, true);
    }
  }

  byId('blog-fill-black')?.addEventListener('click', () => {
    idInput.value = '';
    titleInput.value = DEMO_PURE_BLACK.title;
    subtitleInput.value = DEMO_PURE_BLACK.subtitle;
    authorInput.value = 'PhyAI';
    themeInput.value = 'pure_black';
    topicsInput.value = DEMO_PURE_BLACK.topics;
    markdownInput.value = DEMO_PURE_BLACK.markdown;
    showTrendSources();
    updateTitleCounter();
    message(feedback, '已填充极简纯黑白字文案示例，点击「渲染科技风图文卡片」即可生成抖音纯黑底白字图。');
  });

  byId('blog-fill-demo')?.addEventListener('click', () => {
    idInput.value = '';
    titleInput.value = DEMO_BLOG.title;
    subtitleInput.value = DEMO_BLOG.subtitle;
    authorInput.value = 'PhyAI';
    themeInput.value = 'quantum';
    topicsInput.value = DEMO_BLOG.topics;
    markdownInput.value = DEMO_BLOG.markdown;
    showTrendSources();
    updateTitleCounter();
    message(feedback, '已填充 PhyAI 科技示例，点击「渲染科技风图文卡片」即可生成高清图片。');
  });

  byId('blog-reset-btn')?.addEventListener('click', () => {
    idInput.value = '';
    titleInput.value = '';
    subtitleInput.value = '';
    authorInput.value = 'PhyAI';
    topicsInput.value = '';
    markdownInput.value = '';
    aiBodyLength.reset();
    showTrendSources();
    updateTitleCounter();
    renderPreview(null);
    message(feedback, '');
  });

  const aiPromptInput = byId('blog-ai-prompt');
  const aiStyleInput = byId('blog-ai-style');

  function showTrendSources(context) {
    trendSources.replaceChildren();
    trendSources.hidden = !context;
    if (!context) return;
    const searched = context.keywordResults.filter(item => item.matches !== null);
    trendSources.append(el('p', `供 AI 参考的 X 原帖 · 最近 ${context.hours} 小时 · 已查询 ${searched.length}/${context.keywordResults.length} 个关键词`, 'result-summary'));
    trendSources.append(el('p', `${searched.map(item => item.keyword).join('、')}。 ${context.basis}`, 'result-summary'));
    const list = el('ul');
    const format = new Intl.NumberFormat('zh-CN');
    for (const post of context.posts) {
      const link = externalLink(`@${post.author} · ${formatTime(post.publishedAt)} · ${format.format(post.engagement)} 次可读取互动`,
        post.url, ['x.com', 'twitter.com']);
      if (link) {
        const item = el('li');
        item.append(link);
        list.append(item);
      }
    }
    trendSources.append(list);
  }

  function previewAiDraft({ heading, draft, caption, original, originalId, label, showMetadata = false, apply }) {
    const { dialog, body } = openModal(heading,{size:'editor'});
    const target = el('p', aiBodyLengthNote(draft.markdown.length, draft.bodyLength), 'meta');
    const count = el('p', '', 'char-counter');
    const status = el('p', '', 'feedback');
    status.setAttribute('role', 'status');
    const preview = el('textarea');
    preview.rows = 12;
    preview.setAttribute('aria-label', 'AI 正文预览');
    preview.value = draft.markdown;
    const refresh = () => countBlogCaption(count, { ...caption, markdown:preview.value.trim() });
    preview.addEventListener('input', () => {
      refresh();
      message(status, '');
    });
    refresh();
    if (showMetadata) {
      body.append(el('strong', caption.title));
      if (caption.subtitle) body.append(el('p', caption.subtitle));
      if (caption.topics.length) body.append(el('p', caption.topics.map(topic => `#${topic}`).join(' '), 'meta'));
    }
    const accept = button(label, () => action(body, status, async () => {
      if (idInput.value !== originalId || JSON.stringify(workingCaption()) !== JSON.stringify(original)) {
        throw new Error('编辑器内容已经变更，请对当前内容重新生成。');
      }
      const warning = captionLimitWarning(refresh());
      if (warning) throw new Error(warning);
      const markdown = preview.value.trim();
      dialog.close();
      await action(form, feedback, () => apply(markdown));
      return { message:'' };
    }), 'primary');
    body.append(target, count, preview, status, modalActions(accept, button('保留原文', () => dialog.close())));
  }

  async function runAiGenerate({ fromTrends = false, autoRender = false } = {}) {
    const style = aiStyleInput?.value || 'sharp_black';
    const prompt = aiPromptInput?.value.trim() || '';
    const original = workingCaption();
    const originalId = idInput.value;
    const existingMarkdown = original.markdown;
    const bodyLength = aiBodyLength.read();
    if (fromTrends && style === 'rewrite') {
      throw new Error('请先选择一种原创文案风格，再使用 X 热点出题。');
    }
    if (style === 'rewrite' && !existingMarkdown) {
      throw new Error('请先在下方正文框输入要润色改写的草稿内容。');
    }
    const browserMode = byId('x-browser-mode').value;
    let trendSample;
    message(feedback, fromTrends
      ? '正在搜索近 24 小时的 X 原帖，随后按互动量选取资料并生成文案…'
      : style === 'rewrite'
        ? '正在由大模型润色改写当前正文…'
        : '正在由大模型创作原创文案（含标题、正文与话题）…');
    if (fromTrends && browserMode === 'normal') {
      const input = await api('/api/blogs/trend-query');
      ({ sample: trendSample } = await sampleChromeSearch(api, input, {
        onProgress: ({ finished, total, active }) => message(feedback, active.length
          ? `正在搜索 X · ${finished}/${total} · ${active.join('、')}`
          : `已完成 ${finished}/${total} 次 X 搜索，正在整理资料…`),
      }));
      message(feedback, 'X 搜索已完成，正在按互动量筛选资料并生成文案…');
    }
    const draft = await api('/api/blogs/generate', {
      prompt,
      style,
      authorName: original.author,
      existingMarkdown,
      bodyLength,
      fromTrends,
      ...(fromTrends ? { browserMode, trendSample } : {}),
    });
    showTrendSources(draft.trendContext);
    previewAiDraft({
      heading:'预览 AI 生成文案',
      draft,
      caption:{ title:draft.title || '', subtitle:draft.subtitle || '', topics:draft.topics ?? [], author:original.author },
      original,
      originalId,
      showMetadata:true,
      label:autoRender ? '接受并渲染' : '接受 AI 文案',
      async apply(markdown) {
        idInput.value = '';
        titleInput.value = draft.title || '';
        subtitleInput.value = draft.subtitle || '';
        topicsInput.value = (draft.topics ?? []).join(', ');
        markdownInput.value = markdown;
        renderPreview(null);
        if (style !== 'rewrite') {
          if (themeInput && draft.recommendedTheme) themeInput.value = draft.recommendedTheme;
          if (aspectInput && draft.recommendedAspect) aspectInput.value = draft.recommendedAspect;
          if (fontSizeInput && draft.recommendedFontSize) fontSizeInput.value = draft.recommendedFontSize;
        }
        updateTitleCounter();

        if (autoRender) {
          message(feedback, `文案已由 ${draft.model} 生成，正在渲染超清卡片…`);
          const rendered = await api('/api/blogs/render', {
            title: titleInput.value.trim(),
            subtitle: subtitleInput.value.trim(),
            authorName: authorInput.value.trim() || 'PhyAI',
            theme: themeInput.value,
            aspectRatio: aspectInput?.value || '9:16',
            scale: Number(scaleInput?.value) === 1 ? 1 : 2,
            fontSize: fontSizeInput?.value || 'large',
            markdown: markdownInput.value.trim(),
            topics: parseDouyinTopics(topicsInput.value),
          });
          idInput.value = rendered.id;
          await api('/api/collection/from-blog', { blogId: rendered.id }).catch(() => {});
          renderPreview(rendered);
          await load();
          onStatusChanged?.();
          return { message: `已由 ${draft.model} 自动生成文案并渲染 ${rendered.slides.length} 张超清卡片，可直接点击右侧「一键发布」！` };
        }
        return { message: `已由 ${draft.model} 生成原创文案（含标题与 ${(draft.topics ?? []).length} 个话题），可微调后点击「渲染科技风图文卡片」。` };
      },
    });
    return { message:'请先查看 AI 文案，再决定是否接受。' };
  }

  byId('blog-ai-generate')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: false, autoRender: false })));
  byId('blog-ai-generate-render')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: false, autoRender: true })));
  byId('blog-ai-from-trends')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: true, autoRender: false })));

  async function editBody(mode) {
    const label = aiBodyEditLabels[mode];
    const original = workingCaption();
    const originalId = idInput.value;
    if (!original.markdown) throw new Error(`请先输入要${label}的正文。`);
    const bodyLength = aiBodyLength.read();
    message(feedback, `正在由大模型${label}正文…`);
    const draft = await api('/api/blogs/generate', {
      style:'polish',
      bodyEdit:mode,
      authorName:original.author,
      existingMarkdown:original.markdown,
      bodyLength,
    });
    previewAiDraft({
      heading:`预览${label}后的正文`,
      draft,
      caption:original,
      original,
      originalId,
      label:`接受${label}`,
      apply(markdown) {
        markdownInput.value = markdown;
        updateBodyCount();
        renderPreview(null);
        return { message:`已应用${label}。可继续编辑正文或重新渲染卡片。` };
      },
    });
    return { message:`${label}完成，请核对后接受。` };
  }

  for (const control of form.querySelectorAll('[data-ai-body-edit]')) {
    control.addEventListener('click', () => action(form, feedback, () => editBody(control.dataset.aiBodyEdit)));
  }

  async function runAutofill({ overwrite = true } = {}) {
    const md = markdownInput.value.trim();
    if (!md) throw new Error('请先在下方输入 Markdown 正文内容。');
    const res = await api('/api/blogs/autofill', {
      markdown: md,
      theme: themeInput.value,
      authorName: authorInput.value.trim() || 'PhyAI',
    });
    if (overwrite || !titleInput.value.trim()) titleInput.value = res.title || '';
    if (themeInput.value === 'pure_black') {
      if (overwrite) subtitleInput.value = '';
    } else if (overwrite || !subtitleInput.value.trim()) {
      subtitleInput.value = res.subtitle || '';
    }
    if (overwrite || !topicsInput.value.trim()) {
      topicsInput.value = (res.topics ?? []).join(', ');
    }
    updateTitleCounter();
    return res;
  }

  for (const btnId of ['blog-autofill-btn', 'blog-autofill-btn-2']) {
    byId(btnId)?.addEventListener('click', () => action(form, feedback, async () => {
      message(feedback, '正在根据正文自动提取标题与话题…');
      const res = await runAutofill({ overwrite: true });
      const engine = res.source === 'llm' ? `AI 模型（${res.model || 'LLM'}）` : '本机智能提取';
      return { message: `已通过${engine}自动填写标题与 ${(res.topics ?? []).length} 个话题，可继续微调或直接渲染。` };
    }));
  }

  themeInput?.addEventListener('change', () => {
    if (!subtitleInput) return;
    subtitleInput.placeholder = themeInput.value === 'pure_black'
      ? '极简纯黑白字模式无需副标题（可留空）'
      : '例如：深度拆解推理、记忆与工具调用闭环';
  });

  form?.addEventListener('submit', event => {
    event.preventDefault();
    void action(form, feedback, async () => {
      if (!markdownInput.value.trim()) throw new Error('请输入 Markdown 正文内容。');
      if (!titleInput.value.trim() || !topicsInput.value.trim()) {
        message(feedback, '检测到标题或话题为空，正在根据正文自动补全…');
        await runAutofill({ overwrite: false }).catch(() => {});
      }
      const topics = parseDouyinTopics(topicsInput.value);
      const payload = {
        ...(idInput.value.trim() ? { id: idInput.value.trim() } : {}),
        title: titleInput.value.trim(),
        subtitle: subtitleInput.value.trim(),
        authorName: authorInput.value.trim() || 'PhyAI',
        theme: themeInput.value,
        aspectRatio: aspectInput?.value || '9:16',
        scale: Number(scaleInput?.value) === 1 ? 1 : 2,
        fontSize: fontSizeInput?.value || 'large',
        markdown: markdownInput.value.trim(),
        topics,
      };
      const dimHint = payload.aspectRatio === '9:16'
        ? (payload.scale === 2 ? '2160×3840 超清' : '1080×1920')
        : payload.aspectRatio === '1:1'
          ? (payload.scale === 2 ? '2160×2160 超清' : '1080×1080')
          : (payload.scale === 2 ? '2160×2880 超清' : '1080×1440');
      message(feedback, `正在用无头浏览器渲染 ${dimHint} 科技风长图卡片…`);
      const rendered = await api('/api/blogs/render', payload);
      idInput.value = rendered.id;
      if (!titleInput.value.trim()) {
        titleInput.value = rendered.title;
        updateTitleCounter();
      }
      if (!topicsInput.value.trim() && rendered.topics?.length) {
        topicsInput.value = rendered.topics.join(', ');
      }
      await api('/api/collection/from-blog', { blogId: rendered.id }).catch(() => {});
      renderPreview(rendered);
      await load();
      onStatusChanged?.();
      return { message: `渲染完成！已生成 ${rendered.slides.length} 张卡片并自动同步至「1.3 收藏管理」。` };
    });
  });

  async function openQuickPublishConfirm(post) {
    if (!post?.slides?.length) {
      message(publishFeedback, '请先渲染生成图文卡片后再发布。', true);
      return;
    }
    const { dialog, body } = openModal('发布前内容核对确认',{size:'editor'});
    body.classList.add('archive-detail');

    const info = el('p', '正在加载账号与配乐库…', 'feedback');
    info.setAttribute('role', 'status');
    const dismiss=button('关闭',()=>dialog.close(),'quiet');
    body.append(info,dismiss);

    const metadataPromise = Promise.all([
      api(`/api/collection/blog-preview/${encodeURIComponent(post.id)}`),
      api('/api/status'),
      api('/api/music').catch(() => ({ tracks: [], enabledTitles: [] })),
    ]);
    let metadata;
    try { metadata = await metadataPromise; }
    catch (error) { message(info,error.message,true); return; }
    if(!dialog.open || !info.isConnected) return;
    const [publication, status, musicLib]=metadata;
    const accounts = (status?.accounts ?? []).filter(account => account.handle);
    const activeImages=publication.images.filter(image=>image.enabled);
    if(!activeImages.length) {
      message(info,'当前作品没有启用的图片，请先在收藏管理中选图。',true);
      return;
    }
    dismiss.remove();
    message(info,'请核对文案、图片顺序和发布设置。');
    const strip = el('div', undefined, 'archive-strip');
    for(const [index,image] of activeImages.entries()) {
      const url=collectionImageUrl(image.path);
      strip.append(mediaThumbnail(url,index===0 ? '封面' : `第 ${index+1} 张`,image.name));
    }
    body.append(strip);

    const confirmForm = el('form', undefined, 'stack');

    // 2. 标题（带 20 UTF-16 计数与安全截断）
    const {head:titleHead,input:cTitle}=createTitleField(
      'blog-confirm-title','抖音封面标题（上限 20 UTF-16 码元）',truncateUtf16(publication.title,20));
    cTitle.required=true;

    // 3. 正文文案
    const bodyLbl = el('label', '抖音正文文案');
    bodyLbl.htmlFor = 'blog-confirm-body';
    const cBody = el('textarea');
    cBody.id = 'blog-confirm-body';
    cBody.rows = 4;
    cBody.maxLength = 20_000;
    cBody.value = publication.body;

    // 4. 话题
    const {label:topicsLbl,input:cTopics,read:readTopics}=createTopicsField('blog-confirm-topics',publication.topics);

    // 5. 发布账号 / 配乐 / 可见范围 / 时机
    const grid = el('div', undefined, 'fields-grid');

    const accWrap = el('div');
    const accLbl = el('label', '目标抖音账号');
    accLbl.htmlFor = 'blog-confirm-account';
    const cAccount = el('select');
    cAccount.id = 'blog-confirm-account';
    fillAccountOptions(cAccount,accounts,{boundOnly:true});
    if(accounts.some(account=>account.name===publication.publishPlan.account)) cAccount.value=publication.publishPlan.account;
    accWrap.append(accLbl, cAccount);

    const musWrap = el('div');
    const musLbl = el('label', '配乐选择（来自配乐库）');
    musLbl.htmlFor = 'blog-confirm-music';
    const cMusic = el('select');
    cMusic.id = 'blog-confirm-music';
    fillMusicOptions(cMusic,musicLib.tracks ?? [],musicLib.enabledTitles ?? [],publication.publishPlan.music);
    musWrap.append(musLbl, cMusic);

    const visWrap = el('div');
    const visLbl = el('label', '可见范围');
    visLbl.htmlFor = 'blog-confirm-vis';
    const cVis = el('select');
    cVis.id = 'blog-confirm-vis';
    fillOptions(cVis,visibilityLabels);
    cVis.value=publication.publishPlan.visibility;
    visWrap.append(visLbl, cVis);

    const modeWrap = el('div');
    const modeLbl = el('label', '发布时机');
    modeLbl.htmlFor = 'blog-confirm-mode';
    const cMode = el('select');
    cMode.id = 'blog-confirm-mode';
    fillOptions(cMode,dispatchModes);
    cMode.value=publication.publishPlan.dispatchMode;
    modeWrap.append(modeLbl, cMode);

    const timeWrap = el('div');
    timeWrap.hidden = cMode.value === 'now';
    const timeLbl = el('label', '定时时间（北京时间）');
    timeLbl.htmlFor = 'blog-confirm-time';
    const cTime = el('input');
    cTime.id = 'blog-confirm-time';
    cTime.type = 'datetime-local';
    cTime.value=publication.publishPlan.scheduledAt?.slice(0,16) ?? '';
    timeWrap.append(timeLbl, cTime);
    cMode.addEventListener('change', () => { timeWrap.hidden = cMode.value === 'now'; });

    grid.append(accWrap, musWrap, visWrap, modeWrap);

    const footer = modalActions();
    const commitBtn = el('button', '确认无误，加入发布队列', 'button primary');
    commitBtn.type = 'submit';
    commitBtn.dataset.commit = '';
    const cancelBtn = button('取消', () => dialog.close(), 'quiet');
    footer.append(commitBtn, cancelBtn);

    confirmForm.append(titleHead, cTitle, bodyLbl, cBody, topicsLbl, cTopics, grid, timeWrap, footer);
    confirmForm.addEventListener('submit', event => {
      event.preventDefault();
      void action(confirmForm, info, async () => {
        const account = cAccount.value;
        if (!account) throw new Error('请先在「系统设置」中绑定目标抖音账号。');
        const title = cTitle.value.trim();
        if (!title) throw new Error('请填写抖音封面标题。');
        const dispatchMode = cMode.value;
        const scheduledAt = dispatchMode !== 'now' ? formatBeijingInput(cTime.value) ?? null : null;
        if (dispatchMode !== 'now' && (!scheduledAt || Date.parse(scheduledAt)<=Date.now())) throw new Error('定时发布请选择未来的北京时间。');

        const music = musicPlanFromValue(cMusic.value);
        const topics = readTopics();

        message(info, '正在同步内容并压入实时发布队列…');
        const colItem = await api('/api/collection/from-blog', { blogId: post.id, preserveEdits:true });
        await api(`/api/collection/${encodeURIComponent(colItem.id)}/update`, {
          title,
          body: cBody.value,
          topics,
        });
        await api(`/api/collection/${encodeURIComponent(colItem.id)}/stage`, { stage: 'staging' });
        await api(`/api/collection/${encodeURIComponent(colItem.id)}/plan`, {
          account,
          visibility: cVis.value,
          music,
          dispatchMode,
          scheduledAt,
        });
        const dispatched = await api('/api/collection/dispatch', { ids: [colItem.id] });
        publishQueue?.refresh();
        onStatusChanged?.();
        dialog.close();
        message(publishFeedback, `已确认并加入实时发布队列（当前活跃 ${dispatched.queue?.counts?.active ?? 1} 项），可在右下角进度条或「3.1 发布管理」查看实时状态！`);
        return { message: '已加入实时发布队列。' };
      });
    });

    body.append(confirmForm);
  }

  quickPublishBtn?.addEventListener('click', () => void openQuickPublishConfirm(currentPost));

  collectBtn?.addEventListener('click', () => action(byId('blog-preview-panel'), publishFeedback, async () => {
    if (!currentPost) throw new Error('请先渲染生成图文卡片。');
    await api('/api/collection/from-blog', { blogId: currentPost.id });
    onStatusChanged?.();
    hooks.onCollected?.();
    return { message: '已收入「1.3 收藏管理」。' };
  }));

  openCollectionBtn?.addEventListener('click', () => { hooks.onCollected?.(); });

  updateTitleCounter();
  return { load };
}
