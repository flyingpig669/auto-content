import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CommentSendUncertain, generateCommentReply, replyStyle, replyText, requireCommentModel, sampleComments } from '../../comment-replies.js';
import type { CommentDraft, CommentWork } from '../../comment-replies.js';
import { accountName, UserAction, VerificationRequired } from '../../model.js';
import type { PublishQueue, QueueContext } from '../../queue.js';
import type { TrendSettings } from '../../trends/settings.js';
import type { DashboardAgent } from '../../dashboard.js';
import type { HttpApp } from '../kernel.js';

const prefix = '/api/douyin/comments';
const lifetime = 30 * 60_000;
const key = z.string().regex(/^[a-f\d]{64}$/u);
const startSchema = z.strictObject({
  account: accountName, workKey: key, count: z.number().int().min(1).max(10), style: replyStyle, confirm: z.boolean(),
});
type Start = z.output<typeof startSchema>;
type Batch = Start & { handle: string; work: CommentWork };
type Preview = { batch: Batch; items: CommentDraft[]; expiresAt: number };

export function registerCommentRoutes(app: HttpApp, { agent, queue, settings }: {
  agent: DashboardAgent; queue: PublishQueue; settings: TrendSettings;
}) {
  const works = new Map<string, { handle: string; items: CommentWork[]; expiresAt: number }>();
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
    const comments = await whenVerified(ctx, batch.account,
      () => agent.douyin_comment_candidates!(batch.account, batch.handle, batch.work));
    const selected = sampleComments(comments, batch.count);
    const items: CommentDraft[] = [];
    for (const comment of selected) {
      await ctx?.checkpoint();
      ctx?.setStage(`生成回复 ${items.length + 1}/${selected.length}`, 25 + 25 * items.length / selected.length);
      const reply = await generateCommentReply(config, batch.work.title, comment.text, batch.style);
      items.push({ ...comment, reply });
    }
    return items;
  }

  function enqueue(batch: Batch, selected?: CommentDraft[]) {
    if (!agent.douyin_comment_reply) throw new UserAction('评论发送服务不可用。');
    return queue.enqueue({
      kind: 'douyin_comment_reply', title: `评论回复 · ${batch.work.title}`, account: batch.account, maxAutoRetries: 0,
    }, async ctx => {
      const items = selected ?? await draftBatch(batch, ctx);
      let sent = 0;
      for (const [index, item] of items.entries()) {
        if (item.reply === null) continue;
        ctx.setStage(`发送回复 ${index + 1}/${items.length}`, 50 + 45 * index / items.length);
        try {
          const reply = item.reply;
          if (await whenVerified(ctx, batch.account, () =>
            agent.douyin_comment_reply!(batch.account, batch.handle, batch.work, item, reply, () => ctx.checkpoint()))) sent++;
        } catch (error) {
          if (error instanceof CommentSendUncertain) {
            if (error.verification) await ctx.checkpoint(error.verification, batch.account);
            return { failed: true, requiresReview: true, message: `已确认发送 ${sent} 条。 ${error.message}` };
          }
          if (sent && error instanceof UserAction) throw new UserAction(`已确认发送 ${sent} 条。 ${error.message}`);
          throw error;
        }
      }
      return { message: items.length ? `抽取 ${items.length} 条，已发送 ${sent} 条，跳过 ${items.length - sent} 条。` : '当前样本没有可回复的未回复评论。' };
    });
  }

  app.post(`${prefix}/works`, async ctx => {
    const { account } = await ctx.body(z.strictObject({ account: accountName }));
    const handle = handleFor(account);
    if (!agent.douyin_comment_works) throw new UserAction('评论作品列表不可用。');
    const items = await agent.douyin_comment_works(account);
    works.set(account, { handle, items, expiresAt: Date.now() + lifetime });
    ctx.json(200, { items });
  });

  app.post(`${prefix}/start`, async ctx => {
    const input = await ctx.body(startSchema);
    const handle = handleFor(input.account);
    const known = works.get(input.account);
    const work = known?.handle === handle && known.expiresAt > Date.now()
      ? known.items.find(item => item.key === input.workKey) : undefined;
    if (!work) throw new UserAction('请选择有效作品，或刷新作品列表。');
    requireCommentModel(settings.getTranslationConfig());
    const batch = { ...input, handle, work };
    if (!input.confirm) return ctx.json(202, { task: enqueue(batch) });
    for (const [id, preview] of previews) if (preview.expiresAt <= Date.now()) previews.delete(id);
    const items = await draftBatch(batch);
    const id = randomUUID();
    if (items.length) previews.set(id, { batch, items, expiresAt: Date.now() + lifetime });
    ctx.json(200, { previewId: items.length ? id : null, items });
  });

  app.post(`${prefix}/regenerate`, async ctx => {
    const { previewId, commentKey } = await ctx.body(z.strictObject({ previewId: z.uuid(), commentKey: key }));
    const preview = getPreview(previewId);
    const item = preview.items.find(comment => comment.key === commentKey);
    if (!item) throw new UserAction('找不到这条评论。');
    const reply = await generateCommentReply(settings.getTranslationConfig(), preview.batch.work.title, item.text, preview.batch.style);
    ctx.json(200, { reply });
  });

  app.post(`${prefix}/send`, async ctx => {
    const { previewId, replies } = await ctx.body(z.strictObject({
      previewId: z.uuid(),
      replies: z.array(z.strictObject({ commentKey: key, reply: replyText })).min(1).max(10),
    }));
    const preview = getPreview(previewId);
    if (handleFor(preview.batch.account) !== preview.batch.handle) throw new UserAction('抖音账号绑定已改变，请重新抽取。');
    const chosen = new Map(replies.map(item => [item.commentKey, item.reply]));
    const selected = preview.items.filter(item => chosen.has(item.key)).map(item => ({ ...item, reply: chosen.get(item.key)! }));
    if (selected.length !== replies.length) throw new UserAction('回复包含重复或未预览的评论。');
    const task = enqueue(preview.batch, selected);
    previews.delete(previewId);
    ctx.json(202, { task });
  });
}
