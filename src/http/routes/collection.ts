import { assertDouyinCaptionLength } from '../../douyin-caption.js';
import { enqueuePublication, publishDraft } from '../../publishing.js';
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
import { accountName, limitDouyinTopics, UserAction } from '../../model.js';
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
  const deleting = new Set<string>();

  const requireAvailable = (id: string) => {
    if (deleting.has(id)) throw new UserAction('正在删除此素材。');
    if (queue.hasActiveCollectionTask(id)) throw new UserAction('此作品已有队列任务，请先处理原任务。');
  };
  const removeItem = async (id: string) => {
    requireAvailable(id);
    const item = collection.get(id);
    if (!item) throw new UserAction('找不到该收藏作品。');
    if (item.sourceType === 'x_archive' && queue.hasActiveArchiveTask(item.sourceId)) {
      throw new UserAction('素材仍被发布任务使用，请先处理原任务。');
    }
    deleting.add(id);
    try {
      if (item.sourceType === 'x_archive') await archives.remove(item.sourceId);
      else if (item.sourceType === 'blog') await blogs.remove(item.sourceId);
      if (collection.get(id)) collection.remove(id);
    } finally {
      deleting.delete(id);
    }
  };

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
      dispatched: items.filter(i => i.stage === 'dispatched').length,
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

  app.get(/^\/api\/collection\/blog-preview\/([a-zA-Z0-9_-]{4,64})$/u, async ctx => {
    const post = await blogs.get(ctx.params.id ?? '');
    if (!post) throw new UserAction('找不到该原创 Blog，请先渲染生成图片。');
    ctx.json(200, collection.previewFromBlog(post, blogs.slidePaths(post)));
  }, ['id']);

  app.post('/api/collection/from-blog', async ctx => {
    const { blogId, preserveEdits } = await ctx.body(z.strictObject({
      blogId: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/u),
      preserveEdits: z.boolean().default(false),
    }));
    const post = await blogs.get(blogId);
    if (!post) throw new UserAction('找不到该原创 Blog，请先渲染生成图片。');
    const slidePaths = blogs.slidePaths(post);
    if (!slidePaths.length) throw new UserAction('该 Blog 尚无渲染卡片。');
    const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
    const defaultAccount = automation?.status().rule.account || accounts[0]?.name || '';
    const item = collection.upsertFromBlog(post, slidePaths, defaultAccount, preserveEdits);
    ctx.json(200, item);
  });

  const dispatchIds = z.array(z.string().min(1).max(80)).min(1).max(50);
  const planningOptions = z.strictObject({
    account: accountName.optional(),
    visibility: z.enum(['public', 'friends', 'private', 'platform_default']).optional(),
    music: collectionMusicPlanSchema.optional(),
    dispatchMode: z.enum(['now', 'auto', 'local']).optional(),
    staggerStartAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
    staggerMinutes: z.number().int().min(1).max(720).optional(),
  });
  app.post('/api/collection/batch-plan', async ctx => {
    const body = await ctx.body(planningOptions.extend({ ids:dispatchIds }));
    const updated = collection.batchPlan(body);
    ctx.json(200, { updated });
  });

  app.post('/api/collection/dispatch', async ctx => {
    const { ids, plan } = await ctx.body(z.strictObject({ ids:dispatchIds, plan:planningOptions.optional() }));
    await syncAll();
    const accounts = await Promise.resolve(agent.douyin_accounts()).catch(() => []);
    const fallbackAccount = automation?.status().rule.account || accounts[0]?.name || '';
    const libraryEnabled = musicLibrary.getActivePlaylist();
    const targets = [...new Set(ids)];
    const plans = plan && new Map(collection.batchPlan({ ...plan, ids:targets }, false).map(item => [item.id, item]));
    const publications = targets.map(id => {
      requireAvailable(id);
      const item = plans?.get(id) ?? collection.get(id);
      if (!item || item.stage !== 'staging') throw new UserAction('有作品已移出待发，请刷新发布管理。');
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
        topics: limitDouyinTopics(item.topics),
        images: enabledImages,
        visibility: item.publishPlan.visibility,
        music,
      };
      assertDouyinCaptionLength(content);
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

      return () => enqueuePublication(queue,
        {
          kind: 'direct_publish', title, account, imageSummary, collectionId: item.id,
          ...(item.sourceType === 'x_archive' ? { archiveId: item.sourceId } : {}),
        },
        `正在按「${imageSummary}」上传填表并挂载配乐…`,
        checkpoint => publishDraft(agent, { account, content, scheduledAt, mode }, checkpoint),
        (workUrl, state) => {
          if (state === 'published') collection.markPublished(item.id, workUrl);
        },
      );
    });

    const tasks: ReturnType<PublishQueue['enqueue']>[] = [];
    try {
      for (const enqueue of publications) tasks.push(enqueue());
      collection.removeFromStaging(targets, 'dispatched', plans && new Map([...plans].map(([id,item])=>[id,item.publishPlan])));
    } catch (error) {
      for (const task of tasks) queue.cancel(task.id);
      throw error;
    }
    ctx.json(200, { tasks, removedIds: targets, queue: queue.snapshot() });
  });

  app.post('/api/collection/return-failed', async ctx => {
    const { taskId } = await ctx.body(z.strictObject({ taskId: z.uuid() }));
    queue.returnFailedCollection(taskId, id => {
      requireAvailable(id);
      const item = collection.get(id);
      if (!item || item.stage === 'published') throw new UserAction('素材已删除或已发布。');
      collection.setStage(id, 'staging');
    });
    ctx.json(200, { queue: queue.snapshot() });
  });

  app.post('/api/collection/batch-delete', async ctx => {
    const { ids } = await ctx.body(z.strictObject({ ids: z.array(z.string().regex(/^[a-zA-Z0-9_-]{3,80}$/u)).min(1).max(100) }));
    const removed: string[] = [];
    const failed: { id: string; title: string; error: string }[] = [];
    for (const id of new Set(ids)) {
      const title = collection.get(id)?.title ?? id;
      try {
        await removeItem(id);
        removed.push(id);
      } catch (error) {
        failed.push({ id, title, error: error instanceof UserAction ? error.message : '素材删除失败，请重试。' });
      }
    }
    ctx.json(200, { removed, failed });
  });

  app.post(/^\/api\/collection\/([a-zA-Z0-9_-]{3,80})\/(update|stage|unstage|plan|delete)$/u, async ctx => {
    const id = ctx.params.id ?? '';
    const op = ctx.params.op ?? '';
    if (op !== 'unstage') await syncAll();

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
      if (stage === 'staging') requireAvailable(id);
      ctx.json(200, collection.setStage(id, stage, defaultAccount));
      return;
    }

    if (op === 'unstage') {
      await ctx.body(z.strictObject({}));
      requireAvailable(id);
      collection.removeFromStaging([id]);
      ctx.json(200, { removed: true });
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
      await removeItem(id);
      ctx.json(200, { removed: true });
    }
  }, ['id', 'op']);
}
