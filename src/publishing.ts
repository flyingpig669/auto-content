import { assertDouyinCaptionLength } from './douyin-caption.js';
import type { Agent } from './agent.js';
import type { AutomationRun } from './model.js';
import { UserAction } from './model.js';
import type { PublishCheckpoint, PublishQueue, QueueTaskResult } from './queue.js';

type Publisher = Pick<Agent, 'douyin_save_draft' | 'douyin_preview' | 'douyin_confirm' | 'douyin_submit'> &
  Partial<Pick<Agent, 'douyin_auto_publish'>>;
type PublishInput = Parameters<Agent['douyin_auto_publish']>[0];
type PublishJob = Awaited<ReturnType<Agent['douyin_auto_publish']>> & { recordError?: string };

export function publicationAccepted(state: string) {
  return ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(state);
}

export function publicationWorkUrl(job: PublishJob) {
  return job.manualReview?.workUrl || job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : null);
}

export function publicationOutcome({ state, mode, scheduledAtBeijing, message, receipt, manualReview, canManuallyReview, recordError }: PublishJob) {
  return { state, mode, scheduledAtBeijing, message: recordError ?? message, receipt, manualReview, canManuallyReview };
}

export function recordPublication(job: PublishJob, save: (url: string | null) => void): PublishJob {
  if (!publicationAccepted(job.state)) return job;
  try {
    save(publicationWorkUrl(job));
    return job;
  } catch {
    return { ...job, recordError: '发布请求已处理，更新本机记录失败，请回查原任务。' };
  }
}

export async function publishDraft(agent: Publisher, input: PublishInput, checkpoint?: PublishCheckpoint) {
  if (input.content) assertDouyinCaptionLength(input.content);
  if (agent.douyin_auto_publish) return agent.douyin_auto_publish(input, checkpoint);
  let draftId = input.draftId;
  if (input.content) {
    const saved = await agent.douyin_save_draft({ account: input.account, draftId, content: input.content });
    draftId = saved.id;
  }
  if (!draftId) throw new UserAction('缺少可发布的草稿或作品内容。');
  const prepared = await agent.douyin_preview({ draftId, scheduledAt: input.scheduledAt, mode: input.mode ?? 'auto' }, checkpoint);
  const confirmed = await agent.douyin_confirm({ previewId: prepared.previewId });
  checkpoint?.recordSubmission?.(confirmed.submissionId!);
  return agent.douyin_submit({ submissionId: confirmed.submissionId! }, checkpoint);
}

export function enqueuePublication(
  queue: PublishQueue,
  meta: Parameters<PublishQueue['enqueue']>[0],
  stage: string,
  publish: (checkpoint: PublishCheckpoint) => Promise<PublishJob>,
  onAccepted?: (workUrl: string | null, state: PublishJob['state']) => void,
) {
  return queue.enqueue(meta, async ctx => {
    ctx.setStage(stage, 45);
    const submitted = await publish(ctx.checkpoint);
    ctx.setStage('正在核对发布结果…', 90);
    const job = onAccepted ? recordPublication(submitted, url => onAccepted(url, submitted.state)) : submitted;
    const accepted = publicationAccepted(job.state);
    return {
      title: job.title || meta.title,
      imageSummary: meta.imageSummary,
      musicLabel: job.musicLabel ?? null,
      workUrl: publicationWorkUrl(job),
      submissionId: job.submissionId ?? null,
      publication: publicationOutcome(job),
      message: job.recordError || (!accepted ? (job.message || job.receipt || `任务状态：${job.state}`)
        : job.scheduledAtBeijing ? `已排期 · ${job.scheduledAtBeijing}`
          : (job.message || job.receipt || '已提交抖音发布')),
      failed: !accepted || Boolean(job.recordError),
      requiresReview: job.state === 'unknown' || Boolean(job.recordError),
    };
  });
}

export function summarizeAutomationRun(run: AutomationRun): QueueTaskResult {
  const unresolved = run.items.find(item => ['failed','unknown'].includes(item.status) && item.submissionId);
  const recorded = unresolved ?? run.items.find(item => item.workUrl || item.submissionId);
  return {
    title: `全自动流水线（${run.items.length} 条）`,
    musicLabel: recorded?.musicLabel ?? null,
    workUrl: recorded?.workUrl ?? null,
    submissionId: recorded?.submissionId ?? null,
    message: unresolved?.message ?? run.summary,
    failed: run.status === 'failed' || Boolean(unresolved),
    requiresReview: Boolean(unresolved),
  };
}
