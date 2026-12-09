import { z } from 'zod';
import { accountName, content as contentSchema, tools, UserAction } from '../../model.js';
import type { DashboardAgent } from '../../dashboard.js';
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
  deps: { agent: DashboardAgent; assets?: WebAssets },
) {
  const { agent, assets } = deps;

  app.post('/api/douyin/auto-publish', async ctx => {
    if (!assets) throw new UserAction('网页发布服务不可用。');
    const body = await ctx.body(autoPublishSchema);
    if (body.content) await assets.validate(body.content);
    if (agent.douyin_auto_publish) {
      ctx.json(200, await agent.douyin_auto_publish(body));
      return;
    }
    let draftId = body.draftId;
    if (body.content) {
      const saved = await agent.douyin_save_draft({ account: body.account, draftId: body.draftId, content: body.content });
      draftId = saved.id;
    }
    if (!draftId) throw new UserAction('缺少可发布的草稿或作品内容。');
    const prepared = await agent.douyin_preview({ draftId, scheduledAt: body.scheduledAt, mode: body.mode });
    const confirmed = await agent.douyin_confirm({ previewId: prepared.previewId });
    ctx.json(200, await agent.douyin_submit({ submissionId: confirmed.submissionId! }));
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
    ctx.json(200, agent.douyin_delete_draft(body));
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
    ctx.json(200, await agent.douyin_submit(await ctx.body(tools.douyin_submit.schema)));
  });

  app.post('/api/douyin/works', async ctx => {
    ctx.json(200, await agent.douyin_works(await ctx.body(tools.douyin_works.schema)));
  });

  app.post('/api/douyin/job', async ctx => {
    ctx.json(200, await agent.douyin_job(await ctx.body(tools.douyin_job.schema)));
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
}
