import { readFile, realpath } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import { truncateUtf16 } from '../../automation.js';
import type { BlogStudio } from '../../blog.js';
import {
  collectionMusicPlanSchema,
  collectionPublishPlanSchema,
  collectionUpdateSchema,
  resolveMusicConfig,
} from '../../collection.js';
import type { ContentCollection } from '../../collection.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, UserAction } from '../../model.js';
import type { MusicLibrary } from '../../music-library.js';
import type { PublishQueue } from '../../queue.js';
import type { Archives } from '../../trends/archive.js';
import type { HttpApp } from '../kernel.js';

const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function registerCollectionRoutes(
  app: HttpApp,
  deps: {
    collection: ContentCollection;
    archives: Archives;
    archivesRoot: string;
    blogs: BlogStudio;
    musicLibrary: MusicLibrary;
    agent: DashboardAgent;
    automation?: AutomationEngine;
    queue: PublishQueue;
    allowedImageRoots: string[];
  },
) {
  const { collection, archives, archivesRoot, blogs, musicLibrary, agent, automation, queue, allowedImageRoots } = deps;

  const syncAll = async () => {
    const autoState = automation?.status();
    const publishedSet = new Set(autoState?.publishedIds ?? []);
    const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
    const defaultAccount = autoState?.rule.account || accounts[0]?.name || '';
    return collection.syncSources({
      archives,
      archivesRoot,
      blogs,
      publishedArchiveIds: publishedSet,
      defaultAccount,
      bilingualPolicy: autoState?.rule.bilingual,
    });
  };

  app.get('/api/collection', async ctx => {
    const items = await syncAll();
    const query = new URL(ctx.req.url ?? '/', 'http://127.0.0.1').searchParams;
    const source = query.get('source') || 'all';
    const stage = query.get('stage') || 'all';
    const filtered = items.filter(item => {
      if (source === 'x' && item.sourceType !== 'x_archive') return false;
      if (source === 'blog' && item.sourceType !== 'blog') return false;
      if (stage !== 'all' && item.stage !== stage) return false;
      return true;
    });
    const counts = {
      total: items.length,
      collected: items.filter(i => i.stage === 'collected').length,
      staging: items.filter(i => i.stage === 'staging').length,
      published: items.filter(i => i.stage === 'published').length,
      xCount: items.filter(i => i.sourceType === 'x_archive').length,
      blogCount: items.filter(i => i.sourceType === 'blog').length,
    };
    ctx.json(200, { items: filtered, counts });
  });

  app.get('/api/collection/image', async ctx => {
    const target = new URL(ctx.req.url ?? '/', 'http://127.0.0.1').searchParams.get('path') ?? '';
    const ext = extname(target).toLowerCase();
    const mime = IMAGE_MIMES[ext];
    if (!target || !mime) {
      ctx.json(404, { error: '找不到该图片。' });
      return;
    }
    const real = await realpath(target).catch(() => null);
    if (!real) {
      ctx.json(404, { error: '图片文件不存在。' });
      return;
    }
    const resolvedRoots = (await Promise.all(allowedImageRoots.map(r => realpath(r).catch(() => resolve(r)))));
    const inside = resolvedRoots.some(root => real.startsWith(root + '/') || real === root);
    if (!inside) {
      ctx.json(403, { error: '无权访问该路径图片。' });
      return;
    }
    const buf = await readFile(real).catch(() => null);
    if (!buf) {
      ctx.json(404, { error: '读取图片失败。' });
      return;
    }
    ctx.send(200, mime, buf);
  });

  app.post('/api/collection/from-blog', async ctx => {
    const { blogId } = await ctx.body(z.strictObject({ blogId: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/u) }));
    const post = await blogs.get(blogId);
    if (!post) throw new UserAction('找不到该原创 Blog，请先渲染生成图片。');
    const slidePaths = blogs.slidePaths(post);
    if (!slidePaths.length) throw new UserAction('该 Blog 尚无渲染卡片。');
    const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
    const defaultAccount = automation?.status().rule.account || accounts[0]?.name || '';
    const item = collection.upsertFromBlog(post, slidePaths, defaultAccount);
    ctx.json(200, item);
  });

  app.post('/api/collection/batch-plan', async ctx => {
    const body = await ctx.body(z.strictObject({
      ids: z.array(z.string().min(1).max(80)).min(1).max(50),
      account: accountName.optional(),
      visibility: z.enum(['public', 'friends', 'private', 'platform_default']).optional(),
      music: collectionMusicPlanSchema.optional(),
      dispatchMode: z.enum(['now', 'auto', 'local']).optional(),
      staggerStartAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
      staggerMinutes: z.number().int().min(1).max(720).optional(),
    }));
    const updated = collection.batchPlan(body);
    ctx.json(200, { updated });
  });

  app.post('/api/collection/dispatch', async ctx => {
    const { ids } = await ctx.body(z.strictObject({
      ids: z.array(z.string().min(1).max(80)).min(1).max(30),
    }));
    await syncAll();
    const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
    const fallbackAccount = automation?.status().rule.account || accounts[0]?.name || '';
    const libraryEnabled = musicLibrary.getActivePlaylist();
    const enqueued = [];

    for (const id of ids) {
      const item = collection.get(id);
      if (!item) throw new UserAction(`找不到待发作品 ${id}。`);
      const account = item.publishPlan.account || fallbackAccount;
      if (!account) throw new UserAction('请先在设置中绑定目标抖音账号。');
      const enabledImages = item.images.filter(img => img.enabled).map(img => img.path);
      if (!enabledImages.length) throw new UserAction(`作品「${item.title}」没有启用的图片。`);
      const music = resolveMusicConfig(item.publishPlan.music, libraryEnabled);
      const title = truncateUtf16(item.title, 20) || 'PhyAI 图文';
      const content = {
        kind: 'gallery' as const,
        title,
        description: (item.body || title).slice(0, 20_000),
        topics: item.topics.slice(0, 10),
        images: enabledImages,
        visibility: item.publishPlan.visibility,
        music,
      };
      const scheduledAt = item.publishPlan.dispatchMode !== 'now' ? item.publishPlan.scheduledAt : undefined;
      const mode: 'auto' | 'local' = item.publishPlan.dispatchMode === 'local' ? 'local' : 'auto';
      if (item.publishPlan.dispatchMode !== 'now' && (!scheduledAt || Date.parse(scheduledAt) <= Date.now())) {
        throw new UserAction(`作品「${item.title}」设置为定时发布，请选择未来的北京时间。`);
      }

      const zhCount = item.images.filter(img => img.enabled && img.source === 'zh').length;
      const origCount = item.images.filter(img => img.enabled && img.source === 'orig').length;
      const blogCount = item.images.filter(img => img.enabled && img.source === 'blog').length;
      const imageSummary = blogCount
        ? `原创图文（${enabledImages.length} 张）`
        : zhCount && origCount
          ? `中英双图（中文 ${zhCount} + 原版 ${origCount}）`
          : zhCount
            ? `仅中文图（${zhCount} 张）`
            : `共 ${enabledImages.length} 张图`;

      const task = queue.enqueue(
        {
          kind: 'direct_publish',
          title,
          account,
          ...(item.sourceType === 'x_archive' ? { archiveId: item.sourceId } : {}),
          imageSummary,
        },
        async qctx => {
          qctx.setStage(`正在按「${imageSummary}」上传填表并挂载配乐…`, 45);
          if (!agent.douyin_auto_publish) throw new UserAction('自动发布服务不可用。');
          const job = await agent.douyin_auto_publish({ account, content, scheduledAt, mode }, qctx.checkpoint);
          qctx.setStage('正在核对发布结果…', 90);
          const ok = ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(job.state);
          const workUrl = job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : null);
          if (ok) collection.markPublished(item.id, workUrl);
          return {
            title: job.title || title,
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
      enqueued.push(task);
    }

    ctx.json(200, { tasks: enqueued, queue: queue.snapshot() });
  });

  app.post(/^\/api\/collection\/([a-zA-Z0-9_-]{3,80})\/(update|stage|plan|delete)$/u, async ctx => {
    const id = ctx.params.id ?? '';
    const op = ctx.params.op ?? '';
    await syncAll();

    if (op === 'update') {
      const patch = await ctx.body(collectionUpdateSchema);
      const updated = collection.update(id, patch);
      if (updated.sourceType === 'x_archive' && patch.tags) {
        await archives.tags(updated.sourceId, updated.tags).catch(() => {});
      }
      ctx.json(200, updated);
      return;
    }

    if (op === 'stage') {
      const { stage } = await ctx.body(z.strictObject({ stage: z.enum(['collected', 'staging', 'published']) }));
      const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
      const defaultAccount = automation?.status().rule.account || accounts[0]?.name || '';
      ctx.json(200, collection.setStage(id, stage, defaultAccount));
      return;
    }

    if (op === 'plan') {
      const patch = await ctx.body(collectionPublishPlanSchema.partial());
      ctx.json(200, collection.updatePlan(id, {
        ...patch,
        scheduledAt: patch.scheduledAt ?? undefined,
      }));
      return;
    }

    if (op === 'delete') {
      await ctx.body(z.strictObject({}));
      const item = collection.get(id);
      if (!item) throw new UserAction('找不到该收藏作品。');
      if (item.sourceType === 'x_archive') {
        await archives.remove(item.sourceId).catch(() => {});
      } else if (item.sourceType === 'blog') {
        await blogs.remove(item.sourceId).catch(() => {});
      }
      ctx.json(200, collection.remove(id));
    }
  }, ['id', 'op']);
}
