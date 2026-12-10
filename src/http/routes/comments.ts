import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CommentSendUncertain, commentPromptPresets, generateCommentReply, replyPrompt, replyStyle, replyText, requireCommentModel, sampleComments } from '../../comment-replies.js';
import type { CommentDraft, CommentWork } from '../../comment-replies.js';
import { accountName, UserAction, VerificationRequired } from '../../model.js';
import type { PublishQueue, QueueContext } from '../../queue.js';
import type { TrendSettings } from '../../trends/settings.js';
import type { DashboardAgent } from '../../dashboard.js';
import type { HttpApp } from '../kernel.js';

const prefix = '/api/douyin/comments';
const lifetime = 30 * 60_000;
const recentVideoCount = 5;
const maxPerWork = 10;
const key = z.string().regex(/^[a-f\d]{64}$/u);
const startSchema = z.strictObject({
  account: accountName, workKey: key.optional(), count: z.number().int().min(1).max(maxPerWork),
  style: replyStyle, prompt: replyPrompt.optional(), confirm: z.boolean(),
});
type Start = z.output<typeof startSchema>;
type Batch = Start & { handle: string; work?: CommentWork };
type TargetedDraft = CommentDraft & { work: CommentWork };
type Preview = { batch: Batch; items: TargetedDraft[]; workCount: number; expiresAt: number };

export function registerCommentRoutes(app: HttpApp, { agent, queue, settings }: {
  agent: DashboardAgent; queue: PublishQueue; settings: TrendSettings;
}) {
  const previews = new Map<string, Preview>();

  function handleFor(account: string) {
    const handle = agent.douyin_accounts().find(item => item.name === account)?.handle;
    if (!handle) throw new UserAction('请先绑定抖音账号。');
    return handle;
  }

  function getPreview(id: string) {
    const preview = previews.get(id);
    if (!preview || preview.expiresAt <= Date.now()) throw new UserAction('回复预览已使用或已过期，请重新抽取。');
    return preview;
  }

  async function whenVerified<T>(ctx: QueueContext | undefined, account: string, run: () => Promise<T>) {
    for (;;) {
      await ctx?.checkpoint();
      try { return await run(); }
      catch (error) {
        if (!(error instanceof VerificationRequired) || !ctx) throw error;
        await ctx.checkpoint(error.message, account);
      }
    }
  }

  async function draftBatch(batch: Batch, ctx?: QueueContext) {
    const config = settings.getTranslationConfig();
    requireCommentModel(config);
    if (!agent.douyin_comment_candidates) throw new UserAction('评论读取服务不可用。');
    if (!batch.work && !agent.douyin_recent_comment_videos) throw new UserAction('最近视频列表不可用。');
    const targets = batch.work ? [batch.work] : await whenVerified(ctx, batch.account,
      () => agent.douyin_recent_comment_videos!(batch.account, batch.handle, recentVideoCount));
    const items: TargetedDraft[] = [];
    for (const [index, work] of targets.entries()) {
      ctx?.setStage(`读取作品评论 ${index + 1}/${targets.length}`, 20 + 30 * index / targets.length);
      const comments = await whenVerified(ctx, batch.account,
        () => agent.douyin_comment_candidates!(batch.account, batch.handle, work));
      const selected = sampleComments(comments, batch.count);
      await ctx?.checkpoint();
      for (const [offset, comment] of selected.entries()) {
        await ctx?.checkpoint();
        ctx?.setStage(`生成回复 · 作品 ${index + 1}/${targets.length} · ${offset + 1}/${selected.length}`);
        const reply = await generateCommentReply(config, work.title, comment.text, batch.style, batch.prompt);
        items.push({ ...comment, work, reply });
      }
    }
    return { items, workCount: targets.length };
  }

  function enqueue(batch: Batch, selected?: { items: TargetedDraft[]; workCount: number }) {
    if (!agent.douyin_comment_reply) throw new UserAction('评论发送服务不可用。');
    return queue.enqueue({
      kind: 'douyin_comment_reply', title: `评论回复 · ${batch.work?.title ?? '最近 5 个视频'}`,
      account: batch.account, maxAutoRetries: 0,
    }, async ctx => {
      const { items, workCount } = selected ?? await draftBatch(batch, ctx);
      let sent = 0;
      for (const [index, item] of items.entries()) {
        if (item.reply === null) continue;
        ctx.setStage(`发送回复 ${index + 1}/${items.length}`, 50 + 45 * index / items.length);
        try {
          const reply = item.reply;
          if (await whenVerified(ctx, batch.account, () =>
            agent.douyin_comment_reply!(batch.account, batch.handle, item.work, item, reply, () => ctx.checkpoint()))) sent++;
        } catch (error) {
          if (error instanceof CommentSendUncertain) {
            if (error.verification) await ctx.checkpoint(error.verification, batch.account);
            return { failed: true, requiresReview: true, reviewKey:`comment:${batch.handle}:${item.key}`,
              message: `已确认发送 ${sent} 条。 ${error.message}` };
          }
          if (sent && error instanceof UserAction) throw new UserAction(`已确认发送 ${sent} 条。 ${error.message}`);
          throw error;
        }
      }
      return { message: items.length
        ? `检查 ${workCount} 个作品，抽取 ${items.length} 条，已发送 ${sent} 条，跳过 ${items.length - sent} 条。`
        : workCount ? `检查了 ${workCount} 个作品，没有可回复的未回复评论。` : '没有找到已发布的视频。' };
    });
  }

  app.post(`${prefix}/pending`, async ctx => {
    const {account}=await ctx.body(z.strictObject({account:accountName}));
    if (!agent.douyin_pending_comment_replies) throw new UserAction('当前服务无法读取待核实评论。');
    ctx.json(200,{items:agent.douyin_pending_comment_replies(account)});
  });
  app.post(`${prefix}/manual-result`, async ctx => {
    const input=await ctx.body(z.strictObject({account:accountName,commentKey:key,sent:z.boolean()}));
    if (!agent.douyin_review_comment_reply) throw new UserAction('当前服务无法回填评论核实结果。');
    await agent.douyin_review_comment_reply(input.account,input.commentKey,input.sent);
    queue.recordExternalReview(`comment:${handleFor(input.account)}:${input.commentKey}`,input.sent,
      input.sent ? '人工确认这条回复已发送。' : '人工确认这条回复未发送，可重新抽取。');
    ctx.json(200,{ok:true});
  });

  app.get(`${prefix}/presets`, ctx => ctx.json(200, { items: commentPromptPresets }));

  app.post(`${prefix}/works`, async ctx => {
    const { account, mode } = await ctx.body(z.strictObject({
      account: accountName, mode: z.enum(['stored', 'prefer_cache', 'refresh']).default('prefer_cache'),
    }));
    if (!agent.douyin_comment_works) throw new UserAction('评论作品列表不可用。');
    const saved = await agent.douyin_comment_works(account, mode);
    ctx.json(200, { items: saved?.items ?? [], updatedAt: saved?.updatedAt ?? null });
  });

  app.post(`${prefix}/start`, async ctx => {
    const input = await ctx.body(startSchema);
    const handle = handleFor(input.account);
    const known = input.workKey ? await agent.douyin_comment_works?.(input.account, 'stored') : null;
    const work = known?.items.find(item => item.key === input.workKey);
    if (input.workKey && !work) throw new UserAction('请选择有效作品，或刷新作品列表。');
    requireCommentModel(settings.getTranslationConfig());
    const batch = { ...input, handle, work };
    if (!input.confirm) return ctx.json(202, { task: enqueue(batch) });
    for (const [id, preview] of previews) if (preview.expiresAt <= Date.now()) previews.delete(id);
    const { items, workCount } = await draftBatch(batch);
    const id = randomUUID();
    if (items.length) previews.set(id, { batch, items, workCount, expiresAt: Date.now() + lifetime });
    ctx.json(200, { previewId: items.length ? id : null, items, workCount });
  });

  app.post(`${prefix}/regenerate`, async ctx => {
    const { previewId, commentKey, prompt, style } = await ctx.body(z.strictObject({
      previewId: z.uuid(), commentKey: key, prompt: replyPrompt.optional(), style: replyStyle.optional(),
    }));
    const preview = getPreview(previewId);
    const item = preview.items.find(comment => comment.key === commentKey);
    if (!item) throw new UserAction('找不到这条评论。');
    const reply = await generateCommentReply(settings.getTranslationConfig(), item.work.title, item.text,
      style ?? preview.batch.style, prompt ?? preview.batch.prompt);
    ctx.json(200, { reply });
  });

  app.post(`${prefix}/send`, async ctx => {
    const { previewId, replies } = await ctx.body(z.strictObject({
      previewId: z.uuid(),
      replies: z.array(z.strictObject({ commentKey: key, reply: replyText })).min(1).max(recentVideoCount * maxPerWork),
    }));
    const preview = getPreview(previewId);
    if (handleFor(preview.batch.account) !== preview.batch.handle) throw new UserAction('抖音账号绑定已改变，请重新抽取。');
    const chosen = new Map(replies.map(item => [item.commentKey, item.reply]));
    const selected = preview.items.filter(item => chosen.has(item.key)).map(item => ({ ...item, reply: chosen.get(item.key)! }));
    if (selected.length !== replies.length) throw new UserAction('回复包含重复或未预览的评论。');
    const task = enqueue(preview.batch, { items: selected, workCount: preview.workCount });
    previews.delete(previewId);
    ctx.json(202, { task });
  });
}
