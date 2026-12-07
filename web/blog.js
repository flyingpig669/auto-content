import { button, el, formatTime, openModal } from './workspace-ui.js';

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

function markdownToSummary(markdown, fallback) {
  const plain = (markdown || '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/---\s*page\s*---/giu, '\n')
    .replace(/[#>*_`~]+/gu, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return (plain || fallback || '').slice(0, 1200);
}

const THEME_LABELS = {
  quantum: '量子深蓝',
  pure_black: '极简纯黑白字',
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

export function mountBlogStudio({ api, byId, message, action, onStatusChanged, queue: publishQueue }, hooks = {}) {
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
  const previewSlides = byId('blog-preview-slides');
  const previewBadge = byId('blog-preview-badge');
  const quickPublishBtn = byId('blog-quick-publish-btn');
  const collectBtn = byId('blog-collect-btn');
  const openCollectionBtn = byId('blog-open-collection');
  const publishFeedback = byId('blog-publish-feedback');
  const list = byId('blog-list');

  let currentPost = null;
  let posts = [];

  function updateTitleCounter() {
    if (!titleCounter || !titleInput) return;
    const len = titleInput.value.trim().length;
    titleCounter.textContent = `${len} / 20（抖音封面标题，超长将安全截断）`;
    titleCounter.dataset.over = String(len > 20);
  }
  titleInput?.addEventListener('input', updateTitleCounter);

  function renderPreview(post) {
    currentPost = post;
    if (!previewSlides) return;
    previewSlides.replaceChildren();
    const ready = Boolean(post?.slides?.length);
    if (quickPublishBtn) quickPublishBtn.disabled = !ready;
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
      const a = el('a', undefined, 'blog-slide-card');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      const img = el('img');
      img.src = url;
      img.alt = `${post.title} 第 ${idx + 1} 页`;
      img.loading = 'lazy';
      a.append(img, el('span', `第 ${String(idx + 1).padStart(2, '0')} / ${String(post.slides.length).padStart(2, '0')} 页 · ${resLabel}`));
      previewSlides.append(a);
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
      const card = el('article', undefined, 'panel result-card archive-card');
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
        const thumb = el('a', undefined, 'archive-thumb');
        thumb.href = firstUrl;
        thumb.target = '_blank';
        thumb.rel = 'noopener';
        const img = el('img');
        img.src = firstUrl;
        img.alt = post.title;
        img.loading = 'lazy';
        thumb.append(img, el('span', `封面 · 共 ${post.slides.length} 张`));
        strip.append(thumb);
        card.append(strip);
      }
      const actions = el('div', undefined, 'actions');
      const rowFeedback = el('p', '', 'feedback');
      rowFeedback.setAttribute('role', 'status');
      actions.append(
        button('一键发布', () => void openQuickPublishConfirm(post), 'primary'),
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
    updateTitleCounter();
    renderPreview(null);
    message(feedback, '');
  });

  const aiPromptInput = byId('blog-ai-prompt');
  const aiStyleInput = byId('blog-ai-style');

  async function runAiGenerate({ fromTrends = false, autoRender = false } = {}) {
    const style = aiStyleInput?.value || 'sharp_black';
    const prompt = aiPromptInput?.value.trim() || '';
    const existingMarkdown = markdownInput.value.trim();
    if (style === 'rewrite' && !existingMarkdown) {
      throw new Error('请先在下方正文框输入要润色改写的草稿内容。');
    }
    message(feedback, fromTrends
      ? '正在读取近期 X 热点并由大模型创作原创文案…'
      : style === 'rewrite'
        ? '正在由大模型润色改写当前正文…'
        : '正在由大模型创作原创文案（含标题、正文与话题）…');
    const draft = await api('/api/blogs/generate', {
      prompt,
      style,
      authorName: authorInput.value.trim() || 'PhyAI',
      existingMarkdown,
      fromTrends,
    });
    idInput.value = '';
    titleInput.value = draft.title || '';
    subtitleInput.value = draft.subtitle || '';
    topicsInput.value = (draft.topics ?? []).join(', ');
    markdownInput.value = draft.markdown || '';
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
        topics: (topicsInput.value || '').split(/[,，\n]+/u).map(s => s.trim().replace(/^#/u, '')).filter(Boolean),
      });
      idInput.value = rendered.id;
      await api('/api/collection/from-blog', { blogId: rendered.id }).catch(() => {});
      renderPreview(rendered);
      await load();
      onStatusChanged?.();
      return { message: `已由 ${draft.model} 自动生成文案并渲染 ${rendered.slides.length} 张超清卡片，可直接点击右侧「一键发布」！` };
    }
    return { message: `已由 ${draft.model} 生成原创文案（含标题与 ${(draft.topics ?? []).length} 个话题），可微调后点击「渲染科技风图文卡片」。` };
  }

  byId('blog-ai-generate')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: false, autoRender: false })));
  byId('blog-ai-generate-render')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: false, autoRender: true })));
  byId('blog-ai-from-trends')?.addEventListener('click', () => action(form, feedback, () => runAiGenerate({ fromTrends: true, autoRender: false })));

  byId('blog-polish-btn')?.addEventListener('click', () => action(form, feedback, async () => {
    const source = markdownInput.value;
    const articleId = idInput.value;
    if (!source.trim()) throw new Error('请先输入要润色的正文。');
    message(feedback, '正在由大模型润色正文…');
    const result = await api('/api/blogs/generate', {
      style: 'polish',
      authorName: authorInput.value.trim() || 'PhyAI',
      existingMarkdown: source,
    });
    const { dialog, body } = openModal('预览润色后的正文');
    const preview = el('textarea');
    preview.rows = 12;
    preview.readOnly = true;
    preview.setAttribute('aria-label', '润色后的 Markdown 正文');
    preview.value = result.markdown;
    const controls = el('div', undefined, 'actions');
    controls.append(button('应用润色', () => {
      if (markdownInput.value !== source || idInput.value !== articleId) {
        dialog.close();
        message(feedback, '正文已经变更。请对当前正文重新运行 AI 润色。', true);
        return;
      }
      markdownInput.value = result.markdown;
      renderPreview(null);
      dialog.close();
      message(feedback, '已应用润色。可继续编辑正文或重新渲染卡片。');
    }, 'primary'), button('保留原文', () => dialog.close(), 'secondary'));
    body.append(preview, controls);
    return { message: '润色完成，请核对后应用。' };
  }));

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
      const topics = (topicsInput.value || '')
        .split(/[,，\n]+/u).map(s => s.trim().replace(/^#/u, '')).filter(Boolean);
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
    const { dialog, body } = openModal('发布前内容核对确认');
    body.classList.add('archive-detail');

    const info = el('p', '正在加载账号与配乐库…', 'feedback');
    info.setAttribute('role', 'status');
    body.append(info);

    let accounts = [];
    let musicLib = { tracks: [], enabledTitles: [] };
    try {
      const [status, lib] = await Promise.all([
        api('/api/status'),
        api('/api/music').catch(() => ({ tracks: [], enabledTitles: [] })),
      ]);
      accounts = (status?.accounts ?? []).filter(a => a.handle);
      musicLib = lib ?? { tracks: [], enabledTitles: [] };
      message(info, '请核对下方图文卡片、标题、正文、话题与配乐，确认无误后再提交发布。');
    } catch (error) {
      message(info, error.message, true);
    }

    // 1. 卡片预览条
    const strip = el('div', undefined, 'archive-strip');
    const bust = post.updatedAt || Date.now();
    for (const [idx, slide] of post.slides.entries()) {
      const url = `/api/blogs/${encodeURIComponent(post.id)}/slide/${encodeURIComponent(slide)}?v=${bust}`;
      const a = el('a', undefined, 'archive-thumb');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      const img = el('img');
      img.src = url;
      img.alt = `${post.title} 第 ${idx + 1} 页`;
      a.append(img, el('span', idx === 0 ? '封面（第 1 页）' : `第 ${idx + 1} 页`));
      strip.append(a);
    }
    body.append(strip);

    const confirmForm = el('form', undefined, 'stack');

    // 2. 标题（带 20 UTF-16 计数与安全截断）
    const titleHead = el('div', undefined, 'field-head');
    const titleLbl = el('label', '抖音封面标题（上限 20 UTF-16 码元）');
    titleLbl.htmlFor = 'blog-confirm-title';
    const titleTools = el('div', undefined, 'field-head-tools');
    const counter = el('span', '', 'char-counter');
    const trimBtn = button('安全截断至 20 字', () => {
      cTitle.value = truncateUtf16(cTitle.value.trim(), 20);
      syncCounter();
    }, 'quiet btn-xs');
    titleTools.append(counter, trimBtn);
    titleHead.append(titleLbl, titleTools);
    const cTitle = el('input');
    cTitle.id = 'blog-confirm-title';
    cTitle.maxLength = 120;
    cTitle.required = true;
    cTitle.value = truncateUtf16(post.title || '', 20) || post.title || '';
    const syncCounter = () => {
      const len = cTitle.value.trim().length;
      counter.textContent = `${len} / 20`;
      counter.dataset.over = String(len > 20);
      trimBtn.hidden = len <= 20;
    };
    cTitle.addEventListener('input', syncCounter);
    syncCounter();

    // 3. 正文文案
    const bodyLbl = el('label', '抖音正文文案');
    bodyLbl.htmlFor = 'blog-confirm-body';
    const cBody = el('textarea');
    cBody.id = 'blog-confirm-body';
    cBody.rows = 4;
    cBody.maxLength = 20_000;
    cBody.value = [post.subtitle, markdownToSummary(post.markdown, post.title)].filter(Boolean).join('\n\n');

    // 4. 话题
    const topicsLbl = el('label', '发布话题（逗号或换行分隔，自动加 #）');
    topicsLbl.htmlFor = 'blog-confirm-topics';
    const cTopics = el('input');
    cTopics.id = 'blog-confirm-topics';
    cTopics.maxLength = 400;
    const defaultTopics = [...new Set([post.authorName || 'PhyAI', ...(post.topics ?? [])].map(t => t.replace(/[#\s]+/gu, '').trim()).filter(Boolean))].slice(0, 10);
    cTopics.value = defaultTopics.join('，');

    // 5. 发布账号 / 配乐 / 可见范围 / 时机
    const grid = el('div', undefined, 'fields-grid');

    const accWrap = el('div');
    const accLbl = el('label', '目标抖音账号');
    accLbl.htmlFor = 'blog-confirm-account';
    const cAccount = el('select');
    cAccount.id = 'blog-confirm-account';
    if (!accounts.length) {
      cAccount.add(new Option('尚未绑定抖音账号（请先去系统设置绑定）', ''));
    } else {
      for (const acc of accounts) {
        cAccount.add(new Option(`${acc.name} · ${acc.handle}`, acc.name));
      }
    }
    accWrap.append(accLbl, cAccount);

    const musWrap = el('div');
    const musLbl = el('label', '配乐选择（来自配乐库）');
    musLbl.htmlFor = 'blog-confirm-music';
    const cMusic = el('select');
    cMusic.id = 'blog-confirm-music';
    const enabledCount = (musicLib.enabledTitles ?? []).length;
    cMusic.add(new Option(
      enabledCount ? `配乐库已启用随机（${enabledCount} 首）` : '配乐库随机（暂无已启用曲目，自动跳过）',
      '__random__',
    ));
    cMusic.add(new Option('不配乐', '__none__'));
    const srcText = { history: '历史', favorite: '收藏', manual: '手动' };
    for (const t of musicLib.tracks ?? []) {
      cMusic.add(new Option(`♪ ${t.title}（${srcText[t.source] ?? '曲库'}）`, `track:${t.title}`));
    }
    musWrap.append(musLbl, cMusic);

    const visWrap = el('div');
    const visLbl = el('label', '可见范围');
    visLbl.htmlFor = 'blog-confirm-vis';
    const cVis = el('select');
    cVis.id = 'blog-confirm-vis';
    cVis.add(new Option('页面默认', 'platform_default'));
    cVis.add(new Option('公开', 'public'));
    cVis.add(new Option('好友可见', 'friends'));
    cVis.add(new Option('仅自己可见', 'private'));
    visWrap.append(visLbl, cVis);

    const modeWrap = el('div');
    const modeLbl = el('label', '发布时机');
    modeLbl.htmlFor = 'blog-confirm-mode';
    const cMode = el('select');
    cMode.id = 'blog-confirm-mode';
    cMode.add(new Option('立即发布', 'now'));
    cMode.add(new Option('优先抖音排期（2小时内自动本机定时）', 'auto'));
    cMode.add(new Option('本机定时排期', 'local'));
    modeWrap.append(modeLbl, cMode);

    const timeWrap = el('div');
    timeWrap.hidden = true;
    const timeLbl = el('label', '定时时间（北京时间）');
    timeLbl.htmlFor = 'blog-confirm-time';
    const cTime = el('input');
    cTime.id = 'blog-confirm-time';
    cTime.type = 'datetime-local';
    timeWrap.append(timeLbl, cTime);
    cMode.addEventListener('change', () => { timeWrap.hidden = cMode.value === 'now'; });

    grid.append(accWrap, musWrap, visWrap, modeWrap);

    const footer = el('div', undefined, 'actions');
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
        const scheduledAt = dispatchMode !== 'now' && cTime.value ? `${cTime.value.slice(0, 16)}+08:00` : null;
        if (dispatchMode !== 'now' && !scheduledAt) throw new Error('定时发布请选择未来的北京时间。');

        const musicVal = cMusic.value;
        const music = musicVal === '__none__'
          ? { mode: 'none', onMissing: 'skip' }
          : musicVal.startsWith('track:')
            ? { mode: 'library_single', trackTitle: musicVal.slice(6), onMissing: 'fail' }
            : { mode: 'library_random', onMissing: 'skip' };

        const topics = cTopics.value.split(/[,，\n]+/u).map(s => s.trim().replace(/^#/u, '')).filter(Boolean);

        message(info, '正在同步内容并压入实时发布队列…');
        const colItem = await api('/api/collection/from-blog', { blogId: post.id });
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
