import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { manualPublicationResult, UserAction } from './model.js';
import type { State } from './model.js';

export type QueueTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type QueueTaskKind = 'archive_publish' | 'direct_publish' | 'automation_run' | 'wechat_draft' | 'wechat_publish'
  | 'wechat_browser_draft' | 'wechat_browser_publish' | 'douyin_comment_reply';

export const queueConfigSchema = z.strictObject({
  maxAutoRetries: z.number().int().min(0).max(5).default(2),
  paused: z.boolean().default(false),
  retryDelayMs: z.number().int().min(20).max(60_000).default(4000),
});
export type QueueConfig = z.infer<typeof queueConfigSchema>;

const publicationOutcomeSchema = z.object({
  state: z.enum([
    'preview', 'confirmed', 'queued', 'running', 'submitted', 'scheduled', 'reviewing', 'published',
    'failed', 'blocked', 'missed', 'unknown', 'cancelled', 'updated',
  ] satisfies State[]),
  mode: z.string(),
  scheduledAtBeijing: z.string().nullable(),
  message: z.string().nullable(),
  receipt: z.string().nullable().optional(),
  manualReview: manualPublicationResult.extend({ reviewedAt: z.number() }).optional(),
  canManuallyReview: z.boolean().optional(),
});
type PublicationOutcome = z.infer<typeof publicationOutcomeSchema>;

function failureAction(error?: string) {
  const reason = error?.split('\n', 1)[0] ?? '';
  const length = reason.match(/写入 (\d+) 字，页面保留 (\d+) 字/u);
  if (/抖音文案上限为 \d+ 字/u.test(reason)) return 'caption';
  if (length && Number(length[1]) > Number(length[2]) && Number(length[2]) >= 995) return 'caption';
  if (/指定曲库为空|未在抖音搜索或收藏曲库匹配到可用版本/u.test(reason)) return 'music';
  if (/请指定未来的发布时间|选择未来的北京时间/u.test(reason)) return 'schedule';
  return undefined;
}

const savedCollectionTask = z.object({
  id: z.uuid(), collectionId: z.string().min(1).optional(), title: z.string(), account: z.string(),
  createdAt: z.number(), finishedAt: z.number().nullable(), startedAt: z.number().nullable(),
  attempts: z.number(), maxAttempts: z.number(), error: z.string().optional(), returnedToStaging: z.boolean().optional(),
  retryTaskId: z.uuid().optional(),
  imageSummary: z.string().optional(),
  archiveId: z.string().optional(),
  status: z.enum(['failed', 'completed', 'cancelled', 'queued', 'running']).default('failed'),
  kind: z.enum(['archive_publish','direct_publish','automation_run','wechat_draft','wechat_publish',
    'wechat_browser_draft','wechat_browser_publish','douyin_comment_reply']).default('direct_publish'),
  submissionId: z.string().optional(),
  publication: publicationOutcomeSchema.optional(),
  requiresReview: z.boolean().optional(),
  workUrl: z.string().optional(),
  reviewKey:z.string().optional(),
  message:z.string().optional(),
});

export type QueueTaskResult = {
  title?: string;
  imageSummary?: string | null;
  musicLabel?: string | null;
  workUrl?: string | null;
  submissionId?: string | null;
  message?: string;
  failed?: boolean;
  requiresReview?: boolean;
  reviewKey?: string;
  publication?: PublicationOutcome;
};

export type QueueTask = {
  id: string;
  kind: QueueTaskKind;
  title: string;
  account: string;
  archiveId?: string;
  collectionId?: string;
  status: QueueTaskStatus;
  stage: string;
  progress: number;
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  imageSummary?: string;
  musicLabel?: string;
  workUrl?: string;
  submissionId?: string;
  message?: string;
  error?: string;
  paused?: boolean;
  waitingForResume?: boolean;
  verificationMessage?: string;
  verificationAccount?: string;
  requiresReview?: boolean;
  reviewKey?: string;
  publication?: PublicationOutcome;
  failureAction?: ReturnType<typeof failureAction>;
  restored?: boolean;
  returnedToStaging?: boolean;
  retryTaskId?: string;
};

export type PublishCheckpoint = ((verificationMessage?: string, account?: string) => Promise<void>) & {
  recordSubmission?: (submissionId: string) => void;
};

export type QueueContext = {
  checkpoint: PublishCheckpoint;
  setStage: (stage: string, progress?: number) => void;
};

type QueueEntry = {
  task: QueueTask;
  executor: (ctx: QueueContext) => Promise<QueueTaskResult>;
};

function needsReview(task: QueueTask) {
  return Boolean(task.requiresReview || task.publication?.state === 'unknown' ||
    (task.publication?.state === 'submitted' && (task.publication.message || task.publication.receipt === '发布成功')));
}

function tracksPublication(task: QueueTask) {
  return Boolean(task.collectionId && task.publication &&
    ['queued', 'scheduled', 'reviewing', 'submitted'].includes(task.publication.state));
}

function holdsSource(task: QueueTask) {
  return task.status === 'queued' || task.status === 'running' || needsReview(task) || tracksPublication(task);
}

export class PublishQueue {
  private readonly entries: QueueEntry[] = [];
  private readonly maxHistory = 60;
  private readonly configFile: string | null;
  private readonly failuresFile: string | null;
  private config: QueueConfig;
  private draining = false;
  private stopped = false;
  private readonly pauseWaiters = new Set<() => void>();

  constructor(options?: { root?: string; maxAutoRetries?: number; retryDelayMs?: number }) {
    this.configFile = options?.root ? join(options.root, 'queue-config.json') : null;
    this.failuresFile = options?.root ? join(options.root, 'queue-collection-failures.json') : null;
    if (options?.root) mkdirSync(options.root, { recursive: true, mode: 0o700 });
    this.config = this.loadConfig(options);
    if (this.failuresFile && existsSync(this.failuresFile)) {
      try {
        const parsed = z.array(savedCollectionTask).parse(JSON.parse(readFileSync(this.failuresFile, 'utf8')));
        for (const row of parsed) {
          const interrupted = ['queued','running'].includes(row.status);
          const needsLookup = row.status === 'running' && Boolean(row.submissionId);
          const error = interrupted
            ? row.status === 'queued' ? '服务重启前尚未执行。收藏作品可退回待发，其他任务请从原入口重新发起。'
              : '服务重启时任务正在执行。请核对原任务或平台记录，再决定后续操作。'
            : row.error;
          const publication = needsLookup ? {state:'unknown' as const,mode:'now',scheduledAtBeijing:null,message:error ?? null} : row.publication;
          this.entries.push({
            task: {
              ...row, status:interrupted ? 'failed' : row.status, publication, error,
              requiresReview:needsLookup || row.requiresReview,
              stage: interrupted ? '服务重启 · 任务中断' : row.publication?.manualReview ? '已回填人工结果' : row.requiresReview ? '待人工核对'
                : row.status === 'completed' ? '等待发布结果' : '执行失败',
              progress: 100,
              restored: true, failureAction: row.requiresReview ? undefined : failureAction(row.error),
            },
            executor: async () => { throw new UserAction('请退回待发后重新配置。'); },
          });
        }
      } catch {
        console.error('[queue] 无法读取已保存的失败记录。');
      }
    }
  }

  private saveCollectionHistory(required = false) {
    if (!this.failuresFile) return;
    const failures = this.entries.flatMap(({ task }) => {
      const active = task.status === 'queued' || task.status === 'running';
      if (!active && !(task.restored && ['failed','cancelled'].includes(task.status)) && !needsReview(task) && (!task.collectionId ||
          (task.status !== 'failed' && task.publication?.state !== 'cancelled' &&
           !(task.status === 'completed' && (tracksPublication(task) || task.publication?.manualReview))))) return [];
      const parsed = savedCollectionTask.safeParse({ ...task, requiresReview: needsReview(task) });
      return parsed.success ? [parsed.data] : [];
    });
    const tmp = `${this.failuresFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(failures), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.failuresFile);
    } catch {
      if (required) throw new UserAction('无法保存队列记录，任务未入队。');
      console.error('[queue] 无法保存队列记录。');
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private loadConfig(overrides?: { maxAutoRetries?: number; retryDelayMs?: number }): QueueConfig {
    let fromDisk: Partial<QueueConfig> = {};
    if (this.configFile && existsSync(this.configFile)) {
      try {
        const parsed = queueConfigSchema.partial().safeParse(JSON.parse(readFileSync(this.configFile, 'utf8')));
        if (parsed.success) fromDisk = parsed.data;
      } catch {
        // ignore corrupted config
      }
    }
    return queueConfigSchema.parse({
      paused: fromDisk.paused ?? false,
      maxAutoRetries: overrides?.maxAutoRetries ?? fromDisk.maxAutoRetries ?? 2,
      retryDelayMs: overrides?.retryDelayMs ?? fromDisk.retryDelayMs ?? 4000,
    });
  }

  getConfig(): QueueConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<QueueConfig>): QueueConfig {
    const next = queueConfigSchema.parse({ ...this.config, ...patch });
    if (this.configFile) {
      const tmp = `${this.configFile}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' });
        renameSync(tmp, this.configFile);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    this.config = next;
    this.wake();
    return this.getConfig();
  }

  setPaused(paused: boolean, id?: string) {
    if (!id) {
      this.updateConfig({ paused });
      return;
    }
    const entry = this.entries.find(e => e.task.id === id);
    if (!entry || !['queued', 'running'].includes(entry.task.status)) {
      throw new UserAction('仅可暂停或恢复排队中、执行中的任务。');
    }
    entry.task.paused = paused;
    this.wake();
  }

  stop() {
    this.stopped = true;
    this.wake();
  }

  private wake() {
    for (const resolve of this.pauseWaiters) resolve();
    this.pauseWaiters.clear();
    void this.drain();
  }

  private async checkpoint(task: QueueTask, verificationMessage?: string, account?: string) {
    if (verificationMessage && !this.stopped) {
      task.paused = true;
      task.verificationMessage = verificationMessage;
      task.verificationAccount = account;
    }
    while (!this.stopped && task.status !== 'cancelled' && (this.config.paused || task.paused)) {
      task.waitingForResume = true;
      await new Promise<void>(resolve => this.pauseWaiters.add(resolve));
    }
    task.waitingForResume = false;
    task.verificationMessage = undefined;
    task.verificationAccount = undefined;
    if (task.status === 'cancelled') throw new UserAction('已删除暂停的队列任务。');
    if (this.stopped) throw new UserAction('本机服务正在退出。');
  }

  enqueue(
    meta: {
      kind: QueueTaskKind;
      title: string;
      account: string;
      archiveId?: string;
      collectionId?: string;
      reviewKey?: string;
      imageSummary?: string;
      maxAutoRetries?: number;
    },
    executor: (ctx: QueueContext) => Promise<QueueTaskResult>,
  ): QueueTask {
    const retries = typeof meta.maxAutoRetries === 'number'
      ? Math.max(0, Math.min(5, Math.round(meta.maxAutoRetries)))
      : this.config.maxAutoRetries;
    const task: QueueTask = {
      id: randomUUID(),
      kind: meta.kind,
      title: meta.title || '发布任务',
      account: meta.account || '',
      ...(meta.archiveId ? { archiveId: meta.archiveId } : {}),
      ...(meta.collectionId ? { collectionId: meta.collectionId } : {}),
      ...(meta.reviewKey ? { reviewKey:meta.reviewKey } : {}),
      ...(meta.imageSummary ? { imageSummary: meta.imageSummary } : {}),
      status: 'queued',
      stage: '已入队，等待执行',
      progress: 5,
      attempts: 0,
      maxAttempts: 1 + retries,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
    };
    this.entries.unshift({ task, executor });
    try { this.saveCollectionHistory(true); }
    catch (error) { this.entries.shift(); throw error; }
    this.trim();
    queueMicrotask(() => void this.drain());
    return { ...task };
  }

  hasActiveCollectionTask(id: string) {
    return this.entries.some(({ task }) => task.collectionId === id && holdsSource(task));
  }

  hasActiveArchiveTask(id?: string) {
    return this.entries.some(({ task }) => holdsSource(task) &&
      (task.kind === 'automation_run' || Boolean(task.archiveId && (!id || task.archiveId === id))));
  }

  /** 将同步执行中的任务也登记到队列视图中，让前端实时可见 */
  async track<T>(
    meta: { kind: QueueTaskKind; title: string; account: string; archiveId?: string },
    work: (ctx: QueueContext) => Promise<{ value: T; summary?: QueueTaskResult }>,
  ): Promise<T> {
    const task: QueueTask = {
      id: randomUUID(),
      kind: meta.kind,
      title: meta.title || '发布任务',
      account: meta.account || '',
      ...(meta.archiveId ? { archiveId: meta.archiveId } : {}),
      status: 'running',
      stage: '正在执行…',
      progress: 20,
      attempts: 1,
      maxAttempts: 1,
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
    };
    const entry: QueueEntry = {
      task,
      executor: async () => ({ message: '该任务由外部同步触发，不支持在此重试。', failed: true }),
    };
    this.entries.unshift(entry);
    this.trim();
    const ctx: QueueContext = {
      checkpoint: (message, account) => this.checkpoint(task, message, account),
      setStage: (stage, progress) => {
        task.stage = stage;
        if (typeof progress === 'number') task.progress = Math.max(0, Math.min(100, Math.round(progress)));
      },
    };
    try {
      await ctx.checkpoint();
      const { value, summary } = await work(ctx);
      task.finishedAt = Date.now();
      task.progress = 100;
      if (summary?.title) task.title = summary.title;
      if (summary?.imageSummary) task.imageSummary = summary.imageSummary;
      if (summary?.musicLabel) task.musicLabel = summary.musicLabel;
      if (summary?.workUrl) task.workUrl = summary.workUrl;
      if (summary?.submissionId) task.submissionId = summary.submissionId;
      if (summary?.publication) task.publication = summary.publication;
      task.requiresReview = summary?.requiresReview;
      if (summary?.failed) {
        task.status = 'failed';
        task.stage = '执行失败';
        task.error = summary.message || '任务执行失败。';
      } else {
        task.status = 'completed';
        task.stage = '已完成';
        task.message = summary?.message || '发布完成';
      }
      return value;
    } catch (error) {
      task.finishedAt = Date.now();
      task.status = 'failed';
      task.stage = '执行失败';
      task.progress = 100;
      task.error = error instanceof Error ? error.message : '任务执行失败。';
      throw error;
    }
  }

  private trim() {
    if (this.entries.length <= this.maxHistory) return;
    for (let i = this.entries.length - 1; i >= 0 && this.entries.length > this.maxHistory; i--) {
      const task = this.entries[i]!.task;
      if (['completed', 'failed', 'cancelled'].includes(task.status) && !holdsSource(task)) {
        this.entries.splice(i, 1);
      }
    }
    this.saveCollectionHistory();
  }

  private async drain() {
    if (this.stopped || this.draining || this.config.paused) return;
    this.draining = true;
    try {
      while (!this.stopped && !this.config.paused) {
        // FIFO: 从尾部找最早进入队列的 queued 任务
        let next: QueueEntry | undefined;
        for (let i = this.entries.length - 1; i >= 0; i--) {
          if (this.entries[i]!.task.status === 'queued' && !this.entries[i]!.task.paused) {
            next = this.entries[i];
            break;
          }
        }
        if (!next) break;
        const { task, executor } = next;
        task.status = 'running';
        task.startedAt = Date.now();
        this.saveCollectionHistory();
        task.error = undefined;
        task.message = undefined;

        const ctx: QueueContext = {
          checkpoint: Object.assign(
            (message?: string, account?: string) => this.checkpoint(task, message, account),
            { recordSubmission:(id: string) => { task.submissionId = id; this.saveCollectionHistory(); } },
          ),
          setStage: (stage, progress) => {
            const prefix = task.maxAttempts > 1 && task.attempts > 1 ? `[第 ${task.attempts}/${task.maxAttempts} 次] ` : '';
            task.stage = `${prefix}${stage}`;
            if (typeof progress === 'number') task.progress = Math.max(0, Math.min(100, Math.round(progress)));
          },
        };

        while (true) {
          task.attempts += 1;
          task.error = undefined;
          task.stage = task.attempts > 1
            ? `正在自动重试（第 ${task.attempts}/${task.maxAttempts} 次）…`
            : '正在初始化任务…';
          task.progress = 15;

          let errMsg: string | null = null;
          try {
            if (this.stopped || this.config.paused || task.paused) await ctx.checkpoint();
            const result = await executor(ctx);
            if (result.title) task.title = result.title;
            if (result.imageSummary) task.imageSummary = result.imageSummary;
            if (result.musicLabel) task.musicLabel = result.musicLabel;
            if (result.workUrl) task.workUrl = result.workUrl;
            if (result.submissionId) task.submissionId = result.submissionId;
            if (result.publication) task.publication = result.publication;
            task.requiresReview = result.requiresReview;
            if (result.reviewKey) task.reviewKey = result.reviewKey;
            if (result.failed) {
              errMsg = result.message || '任务执行失败。';
            } else {
              task.finishedAt = Date.now();
              task.progress = 100;
              task.status = 'completed';
              task.stage = task.attempts > 1 ? `已完成（第 ${task.attempts} 次重试成功）` : '已完成';
              task.message = result.message || '任务已完成';
              this.saveCollectionHistory();
              break;
            }
          } catch (error) {
            errMsg = error instanceof UserAction
              ? error.message
              : (error instanceof Error ? error.message.slice(0, 240) : '任务执行失败。');
          }

          if (!this.entries.includes(next)) break;

          task.failureAction = needsReview(task) ? undefined : failureAction(errMsg ?? undefined);
          if (!this.stopped && !needsReview(task) && !task.failureAction && task.attempts < task.maxAttempts) {
            const delayMs = this.config.retryDelayMs;
            const sec = Math.max(1, Math.round(delayMs / 1000));
            task.error = errMsg ?? '任务执行失败。';
            task.progress = 10;
            task.stage = `第 ${task.attempts}/${task.maxAttempts} 次失败，${sec} 秒后自动重试…`;
            await new Promise(resolve => setTimeout(resolve, delayMs));
            continue;
          }

          task.finishedAt = Date.now();
          task.status = 'failed';
          task.stage = needsReview(task) ? '待人工核对' : task.attempts > 1
            ? `执行失败（已自动尝试 ${task.attempts}/${task.maxAttempts} 次）`
            : '执行失败';
          task.progress = 100;
          task.error = errMsg ?? '任务执行失败。';
          this.saveCollectionHistory();
          break;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  deletePaused(id: string) {
    const index = this.entries.findIndex(entry => entry.task.id === id);
    const task = this.entries[index]?.task;
    if (!task) throw new UserAction('找不到该队列任务。');
    const held = this.config.paused || task.paused;
    if (!held || (task.status !== 'queued' && !(task.status === 'running' && task.waitingForResume))) {
      throw new UserAction('仅可删除已暂停的任务。');
    }
    task.status = 'cancelled';
    this.entries.splice(index, 1);
    this.saveCollectionHistory();
    this.wake();
  }

  cancel(id: string): QueueTask {
    const entry = this.entries.find(e => e.task.id === id);
    if (!entry) throw new UserAction('找不到该队列任务。');
    if (entry.task.status !== 'queued') {
      throw new UserAction('仅支持取消尚未开始执行的排队任务。');
    }
    entry.task.status = 'cancelled';
    entry.task.stage = '已手动取消';
    entry.task.finishedAt = Date.now();
    this.saveCollectionHistory();
    return { ...entry.task };
  }

  retry(id: string): QueueTask {
    const entry = this.entries.find(e => e.task.id === id);
    if (!entry) throw new UserAction('找不到该队列任务。');
    if (entry.task.kind === 'douyin_comment_reply') throw new UserAction('请在评论工作台重新抽取并发送。');
    if (entry.task.maxAttempts === 1 && entry.task.kind === 'automation_run') {
      throw new UserAction('请核对流水线明细后，再手动发起一轮。');
    }
    if (needsReview(entry.task)) throw new UserAction('请先回查原发布记录，避免重复提交。');
    if (entry.task.retryTaskId) throw new UserAction('此记录已有重试任务，请查看新任务。');
    if (entry.task.failureAction || entry.task.restored || entry.task.returnedToStaging) {
      throw new UserAction('请先修正配置，再重新入队。');
    }
    if (entry.task.status !== 'failed' && entry.task.status !== 'cancelled') {
      throw new UserAction('仅支持重试已失败或已取消的任务。');
    }
    if (entry.task.collectionId && this.hasActiveCollectionTask(entry.task.collectionId)) {
      throw new UserAction('此作品已有队列任务，请先处理原任务。');
    }
    const next = this.enqueue(
      {
        kind: entry.task.kind,
        title: entry.task.title,
        account: entry.task.account,
        archiveId: entry.task.archiveId,
        collectionId: entry.task.collectionId,
        imageSummary: entry.task.imageSummary,
      },
      entry.executor,
    );
    entry.task.retryTaskId = next.id;
    if (entry.task.collectionId) this.saveCollectionHistory();
    return next;
  }

  clearFinished(): { removed: number } {
    let removed = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const task = this.entries[i]!.task;
      if (['completed', 'failed', 'cancelled'].includes(task.status) && !holdsSource(task)) {
        this.entries.splice(i, 1);
        removed++;
      }
    }
    if (removed) this.saveCollectionHistory();
    return { removed };
  }

  removeFailed(id: string) {
    const index = this.entries.findIndex(({ task }) => task.id === id);
    const task = this.entries[index]?.task;
    if (!task || !['failed', 'cancelled'].includes(task.status) || needsReview(task)) {
      throw new UserAction('仅可删除已失败或取消且无需回查的记录。');
    }
    this.entries.splice(index, 1);
    this.saveCollectionHistory();
  }

  returnFailedCollection(id: string, restore: (collectionId: string) => void) {
    const task = this.entries.find(entry => entry.task.id === id)?.task;
    if (!task?.collectionId || !['failed', 'cancelled'].includes(task.status) ||
      needsReview(task) || task.retryTaskId || task.returnedToStaging || this.hasActiveCollectionTask(task.collectionId)) {
      throw new UserAction('此任务无法退回待发，请先处理原任务。');
    }
    restore(task.collectionId);
    task.returnedToStaging = true;
    this.saveCollectionHistory();
  }

  recordExternalReview(reviewKey: string, success: boolean, message: string, workUrl?: string) {
    for (const {task} of this.entries) {
      if (task.reviewKey !== reviewKey || !task.requiresReview) continue;
      task.status = success ? 'completed' : 'failed';
      task.requiresReview = false;
      task.stage = '已回填人工结果';
      task.error = undefined;
      task.message = message;
      if (workUrl) task.workUrl = workUrl;
    }
    this.saveCollectionHistory();
  }

  recordPublicationLookup(submissionId: string, publication: PublicationOutcome, workUrl: string | null) {
    for (const { task } of this.entries) {
      if (task.submissionId !== submissionId || !task.publication) continue;
      const wasLocalSchedule = task.publication.mode === 'local' && task.publication.state === 'queued';
      const previouslyUnconfirmed = ['queued', 'scheduled', 'reviewing', 'submitted', 'unknown'].includes(task.publication.state);
      task.publication = publication;
      if (workUrl) task.workUrl = workUrl;
      if (previouslyUnconfirmed && publication.manualReview?.result === 'not_published') {
        task.requiresReview = false;
        task.status = 'failed';
        task.stage = '人工确认未发布';
        task.error = undefined;
      } else if (previouslyUnconfirmed && ['failed', 'blocked', 'missed', 'cancelled'].includes(publication.state)) {
        task.requiresReview = false;
        task.status = publication.state === 'cancelled' ? 'cancelled' : 'failed';
        task.stage = publication.state === 'cancelled' ? '已取消排期' : '排期执行未完成';
        task.error = publication.message ?? undefined;
        if (wasLocalSchedule && publication.state !== 'cancelled') task.failureAction = 'schedule';
      } else if (previouslyUnconfirmed && task.restored && publication.state === 'confirmed') {
        task.requiresReview = false;
        task.status = 'failed';
        task.stage = '服务重启 · 提交前中断';
        task.error = '原任务没有发送到平台。';
      } else if (previouslyUnconfirmed && publication.state === 'unknown') {
        task.requiresReview = true;
        task.status = 'failed';
        task.stage = '待人工核对';
        task.error = publication.message ?? undefined;
      } else if (previouslyUnconfirmed && ['published', 'scheduled', 'reviewing'].includes(publication.state)) {
        task.requiresReview = false;
        if (publication.manualReview) task.stage = '已回填人工结果';
        if (task.status === 'failed') {
          task.status = 'completed';
          task.stage = publication.manualReview ? '已回填人工结果' : '已回查平台状态';
          task.error = undefined;
        }
      }
      this.saveCollectionHistory();
    }
  }

  snapshot() {
    const items = this.entries.map(({ task }) => ({ ...task, ...(needsReview(task) ? { requiresReview: true } : {}) }));
    let queued = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    for (const item of items) {
      if (item.status === 'queued') queued++;
      else if (item.status === 'running') running++;
      else if (item.status === 'completed') completed++;
      else if (item.status === 'failed') failed++;
    }
    return {
      items,
      config: this.getConfig(),
      counts: {
        total: items.length,
        active: queued + running,
        queued,
        running,
        completed,
        failed,
      },
    };
  }
}
