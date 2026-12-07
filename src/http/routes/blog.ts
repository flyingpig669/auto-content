import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import { truncateUtf16 } from '../../automation.js';
import { blogAutofillSchema, blogGenerateSchema, blogRenderSchema, generateBlogDraft, suggestBlogMeta } from '../../blog.js';
import type { BlogPost, BlogStudio } from '../../blog.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, UserAction } from '../../model.js';
import type { MusicLibrary } from '../../music-library.js';
import type { PublishQueue } from '../../queue.js';
import type { Archives } from '../../trends/archive.js';
import type { Trends } from '../../trends/tools.js';
import type { HttpApp } from '../kernel.js';

function markdownToPlainSummary(markdown: string, fallback: string) {
  const plain = markdown
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/---\s*page\s*---/giu, '\n')
    .replace(/[#>*_`~]+/gu, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return (plain || fallback).slice(0, 1200);
}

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
  const title = truncateUtf16(post.title, 20) || 'PhyAI 原创图文';
  const description = [post.subtitle, markdownToPlainSummary(post.markdown, post.title)].filter(Boolean).join('\n\n').slice(0, 2000);
  const topics = [...new Set([post.authorName, ...post.topics].map(t => t.replace(/[#\s]+/gu, '').trim()).filter(Boolean))].slice(0, 10);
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
    archives?: Archives;
  },
) {
  const { blogs, agent, musicLibrary, automation, queue, trends, archives } = deps;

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

  app.post('/api/blogs/generate', async ctx => {
    const input = await ctx.body(blogGenerateSchema);
    const llmConfig = trends?.settings?.getTranslationConfig();
    let trendHints: string[] = [];
    if (input.fromTrends && archives) {
      const list = await archives.list(false).catch(() => []);
      const detailed = (await Promise.all(list.slice(0, 5).map(item => archives.get(item.id).catch(() => null))))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      trendHints = detailed
        .map(item => (item.translation?.text || item.text || '').replace(/\s+/gu, ' ').trim().slice(0, 180))
        .filter(Boolean);
    }
    const draft = await generateBlogDraft({
      prompt: input.prompt,
      style: input.style,
      authorName: input.authorName,
      existingMarkdown: input.existingMarkdown,
      trendHints,
      llmConfig,
    });
    ctx.json(200, draft);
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
      const imageSummary = `原创科技图（${slidePaths.length} 张 · ${post.authorName}）`;
      const task = queue.enqueue(
        { kind: 'direct_publish', title: content.title, account: body.account, imageSummary },
        async qctx => {
          qctx.setStage(`正在将「${post.authorName}」原创 ${slidePaths.length} 张科技图提交至抖音创作者中心并自动配乐…`, 45);
          if (!agent.douyin_auto_publish) throw new UserAction('自动发布服务不可用。');
          const job = await agent.douyin_auto_publish({
            account: body.account,
            content,
            scheduledAt: body.scheduledAt,
            mode: body.mode,
          }, qctx.checkpoint);
          qctx.setStage('正在核对发布结果…', 90);
          const ok = ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(job.state);
          const workUrl = job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : null);
          return {
            title: job.title || content.title,
            imageSummary,
            musicLabel: job.musicLabel ?? null,
            workUrl,
            submissionId: job.submissionId ?? null,
            message: job.scheduledAtBeijing
              ? `已排期 · ${job.scheduledAtBeijing}`
              : (job.message || job.receipt || (ok ? '已提交抖音发布' : `任务状态：${job.state}`)),
            failed: !ok,
            requiresReview: job.state === 'unknown',
          };
        },
      );
      ctx.json(200, { task, queue: queue.snapshot() });
    }
  }, ['id', 'action']);
}
