import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, bilingualConfig, content as contentSchema, musicConfig, UserAction } from '../../model.js';
import { queueConfigSchema } from '../../queue.js';
import type { PublishQueue } from '../../queue.js';
import { describeBilingualSelection } from '../../trends/archive.js';
import type { Archives } from '../../trends/archive.js';
import type { WebAssets } from '../../web-assets.js';
import type { HttpApp } from '../kernel.js';

const enqueueSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('archive_publish'),
    archiveId: z.string().regex(/^\d{1,19}$/u),
    account: accountName.optional(),
    music: musicConfig.optional(),
    bilingual: bilingualConfig.optional(),
    visibility: z.enum(['public', 'friends', 'private', 'platform_default']).optional(),
    scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
    mode: z.enum(['auto', 'local']).optional(),
  }),
  z.strictObject({
    kind: z.literal('direct_publish'),
    account: accountName,
    draftId: z.string().uuid().optional(),
    content: contentSchema.optional(),
    scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
    mode: z.enum(['auto', 'local']).default('auto'),
  }),
  z.strictObject({
    kind: z.literal('automation_run'),
    skipSearch: z.boolean().optional(),
  }),
]);

export function registerQueueRoutes(
  app: HttpApp,
  deps: {
    queue: PublishQueue;
    agent: DashboardAgent;
    archives: Archives;
    automation?: AutomationEngine;
    assets?: WebAssets;
  },
) {
  const { queue, agent, archives, automation, assets } = deps;

  app.get('/api/queue', ctx => {
    ctx.json(200, queue.snapshot());
  });

  app.post('/api/queue/config', async ctx => {
    const patch = await ctx.body(queueConfigSchema.partial());
    const config = queue.updateConfig(patch);
    ctx.json(200, { config, queue: queue.snapshot() });
  });

  app.post('/api/queue/enqueue', async ctx => {
    const body = await ctx.body(enqueueSchema);

    if (body.kind === 'archive_publish') {
      if (!automation) throw new UserAction('全自动发布服务不可用。');
      const item = await archives.get(body.archiveId);
      if (!item) throw new UserAction('找不到该素材，可能已被删除。');
      const rule = automation.status().rule;
      const account = body.account || rule.account;
      if (!account) throw new UserAction('请先在设置中绑定目标抖音账号。');
      const titleHint = (item.translation?.text || item.text || `@${item.author}`).split(/\r?\n/u)[0]?.slice(0, 28) || `@${item.author}`;
      const imageSummary = describeBilingualSelection(item, body.bilingual ?? rule.bilingual);
      const task = queue.enqueue(
        { kind: 'archive_publish', title: titleHint, account, archiveId: body.archiveId, imageSummary },
        async qctx => {
          qctx.setStage(`正在按「${imageSummary}」组图并在抖音创作者中心自动配乐提交…`, 45);
          const job = await automation.autoPublishArchive(body.archiveId, {
            account,
            music: body.music,
            bilingual: body.bilingual,
            visibility: body.visibility,
            scheduledAt: body.scheduledAt,
            mode: body.mode,
            checkpoint: qctx.checkpoint,
          });
          qctx.setStage('正在核对发布结果…', 90);
          const ok = ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(job.state);
          const workUrl = job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : null);
          return {
            title: job.title || titleHint,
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
      return;
    }

    if (body.kind === 'direct_publish') {
      if (!assets) throw new UserAction('网页发布服务不可用。');
      if (body.content) await assets.validate(body.content);
      const titleHint = body.content?.title || '抖音直发作品';
      const imgs = body.content?.kind === 'gallery' ? body.content.images : [];
      const zhCount = imgs.filter(p => /中文-\d+\.png$/u.test(p)).length;
      const origCount = imgs.length - zhCount;
      const imageSummary = imgs.length
        ? (zhCount && origCount ? `中英双图（中文 ${zhCount} + 原版 ${origCount}）` : zhCount ? `仅发中文图（${zhCount} 张）` : `共 ${imgs.length} 张图`)
        : undefined;
      const task = queue.enqueue(
        { kind: 'direct_publish', title: titleHint, account: body.account, imageSummary },
        async qctx => {
          qctx.setStage('正在打开抖音创作者中心填表、配乐并提交…', 45);
          let job;
          if (agent.douyin_auto_publish) {
            job = await agent.douyin_auto_publish({
              account: body.account,
              draftId: body.draftId,
              content: body.content,
              scheduledAt: body.scheduledAt,
              mode: body.mode,
            }, qctx.checkpoint);
          } else {
            let draftId = body.draftId;
            if (body.content) {
              const saved = await agent.douyin_save_draft({ account: body.account, draftId: body.draftId, content: body.content });
              draftId = saved.id;
            }
            if (!draftId) throw new UserAction('缺少可发布的草稿或作品内容。');
            const prepared = await agent.douyin_preview({ draftId, scheduledAt: body.scheduledAt, mode: body.mode });
            const confirmed = await agent.douyin_confirm({ previewId: prepared.previewId });
            await qctx.checkpoint();
            job = await agent.douyin_submit({ submissionId: confirmed.submissionId! });
          }
          qctx.setStage('正在核对发布结果…', 90);
          const ok = ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(job.state);
          const workUrl = job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : null);
          return {
            title: job.title || titleHint,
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
      return;
    }

    if (!automation) throw new UserAction('全自动发布服务不可用。');
    const rule = automation.status().rule;
    const task = queue.enqueue(
      { kind: 'automation_run', title: '全自动流水线执行', account: rule.account || '', maxAutoRetries: 0 },
      async qctx => {
        qctx.setStage('正在执行全自动筛选、翻译、配乐与发布…', 40);
        const run = await automation.run('manual', { skipSearch: body.skipSearch, checkpoint: qctx.checkpoint });
        qctx.setStage('流水线执行结束', 95);
        const unresolved = run.items.find(item => item.status === 'failed' && item.submissionId);
        const firstOk = unresolved ?? run.items.find(item => item.workUrl || item.submissionId);
        return {
          title: `全自动流水线（${run.items.length} 条）`,
          musicLabel: firstOk?.musicLabel ?? null,
          workUrl: firstOk?.workUrl ?? null,
          submissionId: firstOk?.submissionId ?? null,
          message: unresolved?.message ?? run.summary,
          failed: run.status === 'failed' || Boolean(unresolved),
          requiresReview: Boolean(unresolved),
        };
      },
    );
    ctx.json(200, { task, queue: queue.snapshot() });
  });

  app.post('/api/queue/pause', async ctx => {
    const { id, paused } = await ctx.body(z.strictObject({ id: z.string().uuid().optional(), paused: z.boolean() }));
    queue.setPaused(paused, id);
    ctx.json(200, { queue: queue.snapshot() });
  });

  app.post('/api/queue/cancel', async ctx => {
    const { id } = await ctx.body(z.strictObject({ id: z.string().uuid() }));
    const task = queue.cancel(id);
    ctx.json(200, { task, queue: queue.snapshot() });
  });

  app.post('/api/queue/retry', async ctx => {
    const { id } = await ctx.body(z.strictObject({ id: z.string().uuid() }));
    const task = queue.retry(id);
    ctx.json(200, { task, queue: queue.snapshot() });
  });

  app.post('/api/queue/clear', async ctx => {
    await ctx.body(z.strictObject({}));
    const result = queue.clearFinished();
    ctx.json(200, { ...result, queue: queue.snapshot() });
  });
}
