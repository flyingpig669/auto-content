import { assertDouyinCaptionLength } from '../../douyin-caption.js';
import { enqueuePublication, publishDraft } from '../../publishing.js';
import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import { blogPublicationFields } from '../../collection.js';
import { blogAutofillSchema, blogGenerateSchema, blogRenderSchema, generateBlogDraft, suggestBlogMeta } from '../../blog.js';
import type { BlogPost, BlogStudio } from '../../blog.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, UserAction } from '../../model.js';
import type { MusicLibrary } from '../../music-library.js';
import type { PublishQueue } from '../../queue.js';
import type { Trends } from '../../trends/tools.js';
import { collectChromeResults, xBrowserResults, xSearchForm } from '../../trends/x-browser.js';
import type { XBrowser } from '../../trends/x-browser.js';
import type { HttpApp } from '../kernel.js';

const defaultTrendKeywords = ['AI Agent', 'AI coding', 'Claude Code', 'Gemini', 'OpenAI'];
const blogRequestSchema = blogGenerateSchema.extend({
  browserMode: z.enum(['normal', 'dedicated']).default('dedicated'),
  trendSample: xBrowserResults.optional(),
});

function buildBlogGalleryContent(
  post: BlogPost,
  slidePaths: string[],
  musicLibrary: MusicLibrary,
  automation?: AutomationEngine,
) {
  const rule = automation?.status().rule;
  const enabledPlaylist = musicLibrary.status().enabledTitles;
  const music = enabledPlaylist.length
    ? { mode: 'playlist_random' as const, playlist: enabledPlaylist, onMissing: rule?.music?.onMissing ?? 'skip' as const }
    : (rule?.music ?? { mode: 'history_random' as const, onMissing: 'skip' as const });
  const { title, body: description, topics } = blogPublicationFields(post);
  return {
    kind: 'gallery' as const,
    title,
    description,
    topics,
    images: slidePaths,
    visibility: rule?.visibility ?? 'platform_default' as const,
    music,
  };
}

export function registerBlogRoutes(
  app: HttpApp,
  deps: {
    blogs: BlogStudio;
    agent: DashboardAgent;
    musicLibrary: MusicLibrary;
    automation?: AutomationEngine;
    queue: PublishQueue;
    trends?: Trends;
    xBrowser?: Pick<XBrowser, 'search'>;
  },
) {
  const { blogs, agent, musicLibrary, automation, queue, trends, xBrowser } = deps;

  const trendQuery = () => {
    const profile = automation?.getSearchProfile();
    const keywords = profile?.keywords.filter(keyword => /[^"\\\s]/u.test(keyword)) ?? [];
    return xSearchForm.parse({
      keywords: keywords.length ? keywords : defaultTrendKeywords,
      hours: 24,
      sort: 'hot',
      minEngagement: 1,
      concurrency: profile?.concurrency,
    });
  };

  app.get('/api/blogs', async ctx => {
    ctx.json(200, await blogs.list());
  });

  app.get(/^\/api\/blogs\/([a-zA-Z0-9_-]{4,64})\/slide\/(slide-\d{2}\.png)$/u, async ctx => {
    const data = await blogs.readSlide(ctx.params.id ?? '', ctx.params.file ?? '');
    if (!data) {
      ctx.json(404, { error: '找不到该图文卡片。' });
      return;
    }
    ctx.send(200, 'image/png', data);
  }, ['id', 'file']);

  app.post('/api/blogs/autofill', async ctx => {
    const input = await ctx.body(blogAutofillSchema);
    const llmConfig = trends?.settings?.getTranslationConfig();
    const suggested = await suggestBlogMeta({ ...input, llmConfig });
    ctx.json(200, suggested);
  });

  app.get('/api/blogs/trend-query', ctx => {
    ctx.json(200, trendQuery());
  });

  app.post('/api/blogs/generate', async ctx => {
    const input = await ctx.body(blogRequestSchema, 4 * 1024 * 1024);
    const llmConfig = trends?.settings?.getTranslationConfig();
    let trendContext;
    if (input.fromTrends) {
      if (['rewrite', 'polish', 'collection_edit'].includes(input.style)) {
        throw new UserAction('请先选择一种原创文案风格，再使用 X 热点出题。');
      }
      const query = trendQuery();
      let ranked;
      if (input.browserMode === 'normal') {
        const sample = input.trendSample;
        if (!sample || !('batches' in sample)) {
          throw new UserAction('请在常用 Chrome 的已登录 X 标签页授权「内容助手」扩展，再重新搜索。');
        }
        if (sample.input.hours !== query.hours || sample.input.sort !== query.sort ||
            JSON.stringify(sample.input.keywords) !== JSON.stringify(query.keywords)) {
          throw new UserAction('X 搜索条件已变化，请重新搜索。');
        }
        ranked = collectChromeResults({ ...sample, input: query });
      } else {
        if (!xBrowser) throw new UserAction('当前工作台没有连接 X 搜索。');
        ranked = await xBrowser.search(query);
      }
      const posts = ranked.results.filter(post => post.snippet.trim() && (post.engagement ?? 0) > 0).slice(0, 8);
      if (!posts.length) {
        throw new UserAction(`近 24 小时的 X 搜索没有找到带正文和可读取互动量的帖子（${query.keywords.join('、')}）。请检查 X 登录状态或调整搜索关键词。`);
      }
      trendContext = { hours: query.hours, keywordResults: ranked.keywordResults, basis: ranked.basis, posts };
    }
    const draft = await generateBlogDraft({
      prompt: input.prompt,
      style: input.style,
      authorName: input.authorName,
      existingMarkdown: input.existingMarkdown,
      bodyLength: input.bodyLength,
      bodyEdit: input.bodyEdit,
      trendHints: trendContext?.posts.map(({ url, publishedAt, snippet, metrics }) => ({
        url, publishedAt, snippet, likes: metrics.likes, reposts: metrics.reposts, replies: metrics.replies,
      })),
      llmConfig,
    });
    ctx.json(200, trendContext ? { ...draft, trendContext } : draft);
  });

  app.post('/api/blogs/render', async ctx => {
    const input = await ctx.body(blogRenderSchema);
    const rendered = await blogs.render(input);
    ctx.json(200, rendered);
  });

  app.post(/^\/api\/blogs\/([a-zA-Z0-9_-]{4,64})\/(draft|publish|delete)$/u, async ctx => {
    const id = ctx.params.id ?? '';
    const action = ctx.params.action ?? '';

    if (action === 'delete') {
      await ctx.body(z.strictObject({}));
      ctx.json(200, await blogs.remove(id));
      return;
    }

    const post = await blogs.get(id);
    if (!post) throw new UserAction('找不到该原创 Blog，请先渲染生成卡片。');
    const slidePaths = blogs.slidePaths(post);
    if (!slidePaths.length) throw new UserAction('该 Blog 尚无渲染图片，请先点击渲染。');

    if (action === 'draft') {
      const { account } = await ctx.body(z.strictObject({ account: accountName }));
      const content = buildBlogGalleryContent(post, slidePaths, musicLibrary, automation);
      const saved = await agent.douyin_save_draft({ account, content });
      ctx.json(200, saved);
      return;
    }

    if (action === 'publish') {
      const body = await ctx.body(z.strictObject({
        account: accountName,
        scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
        mode: z.enum(['auto', 'local']).default('auto'),
      }));
      const content = buildBlogGalleryContent(post, slidePaths, musicLibrary, automation);
      assertDouyinCaptionLength(content);
      const imageSummary = `原创科技图（${slidePaths.length} 张 · ${post.authorName}）`;
      const task = enqueuePublication(queue,
        { kind: 'direct_publish', title: content.title, account: body.account, imageSummary },
        `正在提交「${post.authorName}」的 ${slidePaths.length} 张原创科技图…`,
        checkpoint => publishDraft(agent, { ...body, content }, checkpoint),
      );
      ctx.json(200, { task, queue: queue.snapshot() });
    }
  }, ['id', 'action']);
}
