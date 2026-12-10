import { publicationOutcome, publicationWorkUrl, publishDraft } from '../../publishing.js';
import { z } from 'zod';
import type { ContentCollection } from '../../collection.js';
import { accountName, content as contentSchema, manualPublicationResult, tools, UserAction } from '../../model.js';
import type { DashboardAgent } from '../../dashboard.js';
import type { PublishQueue } from '../../queue.js';
import type { WebAssets } from '../../web-assets.js';
import type { HttpApp } from '../kernel.js';

const autoPublishSchema = z.strictObject({
  account: accountName,
  draftId: z.string().uuid().optional(),
  content: contentSchema.optional(),
  scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
  mode: z.enum(['auto', 'local']).default('auto'),
});

export function registerDouyinRoutes(
  app: HttpApp,
  deps: { agent: DashboardAgent; assets?: WebAssets; queue: PublishQueue; collection?: ContentCollection },
) {
  const { agent, assets, queue, collection } = deps;

  app.post('/api/douyin/auto-publish', async ctx => {
    if (!assets) throw new UserAction('网页发布服务不可用。');
    const body = await ctx.body(autoPublishSchema);
    if (body.content) await assets.validate(body.content);
    ctx.json(200, await publishDraft(agent, body));
  });

  app.post('/api/douyin/connect', async ctx => {
    ctx.json(200, await agent.douyin_connect(await ctx.body(tools.douyin_connect.schema)));
  });

  app.post('/api/douyin/browser', async ctx => {
    ctx.json(200, await agent.douyin_browser(await ctx.body(tools.douyin_browser.schema)));
  });

  app.post('/api/douyin/history-musics', async ctx => {
    if (!agent.douyin_history_musics) throw new UserAction('历史配乐读取服务不可用。');
    const { account } = await ctx.body(z.strictObject({ account: accountName }));
    ctx.json(200, await agent.douyin_history_musics({ account }));
  });

  app.post('/api/douyin/drafts', async ctx => {
    ctx.json(200, agent.douyin_drafts(await ctx.body(tools.douyin_drafts.schema)));
  });

  app.post('/api/douyin/drafts/delete', async ctx => {
    if (!agent.douyin_delete_draft) throw new UserAction('草稿删除服务不可用。');
    const body = await ctx.body(z.strictObject({ account: accountName, draftId: z.string().uuid().optional() }));
    ctx.json(200, await agent.douyin_delete_draft(body));
  });

  app.get('/api/douyin/asset-file', async ctx => {
    if (!assets) {
      ctx.json(404, { error: '素材预览服务不可用。' });
      return;
    }
    const target = new URL(ctx.req.url ?? '/', 'http://127.0.0.1').searchParams.get('path') ?? '';
    const file = target ? await assets.readImage(target) : null;
    if (!file) {
      ctx.json(404, { error: '找不到该图片素材。' });
      return;
    }
    ctx.send(200, file.contentType, file.data);
  });

  app.post('/api/douyin/assets', async ctx => {
    if (!assets) throw new UserAction('网页素材上传不可用。');
    if (ctx.req.headers['content-type'] !== 'application/octet-stream') throw new UserAction('需要文件数据。');
    ctx.json(200, await assets.upload(ctx.req));
  });

  app.post('/api/douyin/save', async ctx => {
    if (!assets) throw new UserAction('网页草稿服务不可用。');
    const draft = await ctx.body(tools.douyin_save_draft.schema);
    await assets.validate(draft.content);
    ctx.json(200, await agent.douyin_save_draft(draft));
  });

  app.post('/api/douyin/preview', async ctx => {
    ctx.json(200, await agent.douyin_preview(await ctx.body(tools.douyin_preview.schema)));
  });

  app.post('/api/douyin/confirm', async ctx => {
    ctx.json(200, await agent.douyin_confirm(await ctx.body(tools.douyin_confirm.schema)));
  });

  app.post('/api/douyin/submit', async ctx => {
    const job = await agent.douyin_submit(await ctx.body(tools.douyin_submit.schema));
    await syncChangedSchedules(job);
    ctx.json(200, job);
  });

  app.post('/api/douyin/works', async ctx => {
    ctx.json(200, await agent.douyin_works(await ctx.body(tools.douyin_works.schema)));
  });

  function recordJobLookup(submissionId: string, job: Awaited<ReturnType<DashboardAgent['douyin_job']>>) {
    const url = publicationWorkUrl(job);
    const previous = queue.snapshot().items.find(task => task.submissionId === submissionId &&
      (task.requiresReview || ['queued','scheduled','reviewing','submitted'].includes(task.publication?.state ?? '')));
    queue.recordPublicationLookup(submissionId, publicationOutcome(job), url);
    if (job.state === 'published' && previous?.collectionId) {
      try {
        collection?.markPublished(previous.collectionId, url);
      } catch {
        return '核实结果已保存，收藏管理状态更新失败。';
      }
    }
  }

  async function syncChangedSchedules(job: Awaited<ReturnType<DashboardAgent['douyin_job']>>) {
    if (!['cancelled','updated'].includes(job.state)) return;
    const ids = [...(job.relatedSubmissionIds ?? []), ...(job.localTargetSubmissionId ? [job.localTargetSubmissionId] : [])];
    for (const submissionId of ids) {
      const original = await agent.douyin_job({ submissionId, refresh:false });
      recordJobLookup(submissionId, original);
    }
  }

  app.post('/api/douyin/job', async ctx => {
    const input = await ctx.body(tools.douyin_job.schema);
    const job = await agent.douyin_job(input);
    if (input.refresh && !('refreshError' in job)) {
      await syncChangedSchedules(job);
      const collectionWarning = recordJobLookup(input.submissionId, job);
      if (collectionWarning) {
        ctx.json(200, { ...job, collectionWarning });
        return;
      }
    }
    ctx.json(200, job);
  });

  app.post('/api/douyin/jobs/lookup', async ctx => {
    const { submissionIds } = await ctx.body(z.strictObject({ submissionIds: z.array(z.uuid()).min(1).max(100) }));
    if (!agent.douyin_jobs_lookup) throw new UserAction('当前服务无法批量核实任务。');
    const results = await agent.douyin_jobs_lookup(submissionIds);
    for (const entry of results) {
      if (!entry.job || 'refreshError' in entry.job) continue;
      await syncChangedSchedules(entry.job);
      const warning = recordJobLookup(entry.submissionId, entry.job);
      if (warning) Object.assign(entry.job, { collectionWarning:warning });
    }
    ctx.json(200, { results, queue:queue.snapshot() });
  });

  app.post('/api/douyin/job/manual-result', async ctx => {
    if (!agent.douyin_record_manual_result) throw new UserAction('当前服务无法回填人工结果。');
    const { submissionId, ...review } = await ctx.body(manualPublicationResult.extend({ submissionId: z.uuid() }));
    const job = await agent.douyin_record_manual_result(submissionId, review);
    const collectionWarning = recordJobLookup(submissionId, job);
    ctx.json(200, { job, queue: queue.snapshot(), collectionWarning });
  });

  app.post('/api/douyin/jobs/manual-result', async ctx => {
    const { submissionIds, ...review } = await ctx.body(manualPublicationResult.omit({ workUrl:true }).extend({
      submissionIds:z.array(z.uuid()).min(1).max(100),
    }));
    const record = agent.douyin_record_manual_result?.bind(agent);
    if (!record) throw new UserAction('当前服务无法回填人工结果。');
    const results = [];
    for (const submissionId of new Set(submissionIds)) {
      try {
        const job = await record(submissionId, review);
        const collectionWarning = recordJobLookup(submissionId, job);
        results.push({ submissionId, job:{ ...job, collectionWarning } });
      } catch (error) {
        results.push({ submissionId, error:error instanceof UserAction ? error.message : '无法写入这条任务的人工结果。' });
      }
    }
    ctx.json(200, { results, queue:queue.snapshot() });
  });

  app.post('/api/douyin/jobs/delete', async ctx => {
    const { account, submissionIds } = await ctx.body(z.strictObject({
      account: accountName,
      submissionIds: z.array(z.uuid()).min(1).max(100),
    }));
    if (!agent.douyin_hide_job_records) throw new UserAction('本机任务记录删除不可用。');
    ctx.json(200, await agent.douyin_hide_job_records(account, submissionIds));
  });

  app.post('/api/douyin/schedule-change', async ctx => {
    ctx.json(200, await agent.douyin_schedule_change(await ctx.body(tools.douyin_schedule_change.schema)));
  });
  return (job: Awaited<ReturnType<DashboardAgent['douyin_job']>>) => {
    if (job.submissionId) recordJobLookup(job.submissionId, job);
  };
}
