import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { UserAction } from './model.js';

export type QueueTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type QueueTaskKind = 'archive_publish' | 'direct_publish' | 'automation_run' | 'douyin_comment_reply';

export const queueConfigSchema = z.strictObject({
  maxAutoRetries: z.number().int().min(0).max(5).default(2),
  paused: z.boolean().default(false),
  retryDelayMs: z.number().int().min(20).max(60_000).default(4000),
});
export type QueueConfig = z.infer<typeof queueConfigSchema>;

export type QueueTaskResult = {
  title?: string;
  imageSummary?: string | null;
  musicLabel?: string | null;
  workUrl?: string | null;
  submissionId?: string | null;
  message?: string;
  failed?: boolean;
  requiresReview?: boolean;
};

export type QueueTask = {
  id: string;
  kind: QueueTaskKind;
  title: string;
  account: string;
  archiveId?: string;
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
};

export type PublishCheckpoint = (verificationMessage?: string, account?: string) => Promise<void>;

export type QueueContext = {
  checkpoint: PublishCheckpoint;
  setStage: (stage: string, progress?: number) => void;
};

type QueueEntry = {
  task: QueueTask;
  executor: (ctx: QueueContext) => Promise<QueueTaskResult>;
};

export class PublishQueue {
  private readonly entries: QueueEntry[] = [];
  private readonly maxHistory = 60;
  private readonly configFile: string | null;
  private config: QueueConfig;
  private draining = false;
  private stopped = false;
  private readonly pauseWaiters = new Set<() => void>();

  constructor(options?: { root?: string; maxAutoRetries?: number; retryDelayMs?: number }) {
    this.configFile = options?.root ? join(options.root, 'queue-config.json') : null;
    if (options?.root) mkdirSync(options.root, { recursive: true, mode: 0o700 });
    this.config = this.loadConfig(options);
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
    while (!this.stopped && (this.config.paused || task.paused)) {
      task.waitingForResume = true;
      await new Promise<void>(resolve => this.pauseWaiters.add(resolve));
    }
    task.waitingForResume = false;
    task.verificationMessage = undefined;
    task.verificationAccount = undefined;
    if (this.stopped) throw new UserAction('本机服务正在退出。');
  }

  enqueue(
    meta: {
      kind: QueueTaskKind;
      title: string;
      account: string;
      archiveId?: string;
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
    this.trim();
    void this.drain();
    return { ...task };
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
      const st = this.entries[i]!.task.status;
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        this.entries.splice(i, 1);
      }
    }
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
        task.error = undefined;
        task.message = undefined;

        const ctx: QueueContext = {
          checkpoint: (message, account) => this.checkpoint(task, message, account),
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
            task.requiresReview = result.requiresReview;
            if (result.failed) {
              errMsg = result.message || '任务执行失败。';
            } else {
              task.finishedAt = Date.now();
              task.progress = 100;
              task.status = 'completed';
              task.stage = task.attempts > 1 ? `已完成（第 ${task.attempts} 次重试成功）` : '已完成';
              task.message = result.message || '任务已完成';
              break;
            }
          } catch (error) {
            errMsg = error instanceof UserAction
              ? error.message
              : (error instanceof Error ? error.message.slice(0, 240) : '任务执行失败。');
          }

          if (!this.stopped && !task.requiresReview && task.attempts < task.maxAttempts) {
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
          task.stage = task.requiresReview ? '待人工核对' : task.attempts > 1
            ? `执行失败（已自动尝试 ${task.attempts}/${task.maxAttempts} 次）`
            : '执行失败';
          task.progress = 100;
          task.error = errMsg ?? '任务执行失败。';
          break;
        }
      }
    } finally {
      this.draining = false;
    }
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
    return { ...entry.task };
  }

  retry(id: string): QueueTask {
    const entry = this.entries.find(e => e.task.id === id);
    if (!entry) throw new UserAction('找不到该队列任务。');
    if (entry.task.kind === 'douyin_comment_reply') throw new UserAction('请在评论工作台重新抽取并发送。');
    if (entry.task.maxAttempts === 1 && entry.task.kind === 'automation_run') {
      throw new UserAction('请核对流水线明细后，再手动发起一轮。');
    }
    if (entry.task.requiresReview) throw new UserAction('请先回查原发布记录，避免重复提交。');
    if (entry.task.status !== 'failed' && entry.task.status !== 'cancelled') {
      throw new UserAction('仅支持重试已失败或已取消的任务。');
    }
    return this.enqueue(
      {
        kind: entry.task.kind,
        title: entry.task.title,
        account: entry.task.account,
        archiveId: entry.task.archiveId,
        imageSummary: entry.task.imageSummary,
      },
      entry.executor,
    );
  }

  clearFinished(): { removed: number } {
    let removed = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const st = this.entries[i]!.task.status;
      if (st === 'completed' || st === 'failed' || st === 'cancelled') {
        this.entries.splice(i, 1);
        removed++;
      }
    }
    return { removed };
  }

  snapshot() {
    const items = this.entries.map(e => ({ ...e.task }));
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
