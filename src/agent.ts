import { assertDouyinCaptionLength } from './douyin-caption.js';
import type { BrowserAdapter } from './browser.js';
import { CommentSendUncertain } from './comment-replies.js';
import type { CommentWork, CommentWorksMode, DouyinComment } from './comment-replies.js';
import { importContent, verifyContent } from './assets.js';
import { beijing, LATE_MS, manualPublicationResult, UserAction, VerificationRequired } from './model.js';
import type { Content, Input, Job, ManualPublicationReview, Publish, ScheduleChange, Work } from './model.js';
import type { PublishCheckpoint } from './queue.js';
import type { PublishDiagnosis } from './publish-diagnosis.js';
import { hideableJobStates, Store } from './store.js';

const previewLifetime = 30 * 60_000;
const commentWorksLifetime = 10 * 60_000;

export class Agent {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(private readonly store: Store, private readonly browser: BrowserAdapter, private readonly root: string,
    private readonly now: () => number = Date.now, private readonly diagnose?: PublishDiagnosis) {}

  private serial<T>(account: string, run: () => Promise<T> | T) {
    const next = (this.pending.get(account) ?? Promise.resolve()).catch(() => {}).then(run);
    this.pending.set(account, next);
    void next.finally(() => {
      if (this.pending.get(account) === next) this.pending.delete(account);
    }).catch(() => {});
    return next;
  }
  async drain() { await Promise.allSettled([...this.pending.values()]); }
  private identity(account: string) {
    const handle = this.store.account(account)?.handle;
    if (!handle) throw new UserAction('请先连接并绑定此账号。');
    return handle;
  }
  private assertIdentity(job: Job) {
    if (this.identity(job.account) !== job.operation.identity) throw new UserAction('任务的账号绑定已改变。');
  }
  private confirmable(job: Job) {
    this.assertIdentity(job);
    if (this.now() - job.updatedAt > previewLifetime) throw new UserAction('预览或确认已超过 30 分钟，请重新预览。');
    if (job.operation.type === 'publish') {
      const op = job.operation;
      this.assertDraftVersion(job);
      this.future(op.scheduledAt);
      const duplicate = this.store.activePublication(op.draft.id, job.id, op.draft.version);
      if (op.sourceArchiveId && this.store.activeArchivePublication(op.sourceArchiveId, job.account, job.id)) {
        throw new UserAction('该归档已有发布任务，请先核实原任务。');
      }
      if (duplicate) throw new UserAction('此草稿已有有效发布任务或结果待核实，请先查看原任务。');
    } else {
      const { action, target } = job.operation.request;
      if (action.type === 'reschedule') this.future(Date.parse(action.scheduledAt));
      if (target.type === 'local') this.localTarget(job.operation.request, job.operation.previous.revision);
      if (target.type === 'native' && this.store.uncertainChange(job.account, target.id, job.id)) {
        throw new UserAction('该作品有待核实的排期变更，请先核对原任务。');
      }
    }
  }
  private future(at: number | null) {
    if (at !== null && (!Number.isFinite(at) || at <= this.now())) throw new UserAction('请指定未来的发布时间。');
  }
  private assertDraftVersion(job: Job) {
    if (job.operation.type !== 'publish') return;
    const { draft } = job.operation;
    if (this.store.draft(draft.id).version !== draft.version) throw new UserAction('草稿已修改，请重新预览并确认。');
  }
  douyin_connect({account, expectedHandle}: Input<'douyin_connect'>) {
    return this.serial(account, async () => {
      this.store.addAccount(account);
      const current = this.store.account(account)!;
      if (!expectedHandle) {
        await this.browser.open(account);
        return {
          account, handle: current.handle, state: 'browser_open',
          message: '请在 Chrome 中扫码或检查登录，然后用同一账号别名和预期抖音号调用连接工具。',
        };
      }
      const expected = expectedHandle.replace(/^@/, '');
      if (current.handle && current.handle !== expected) throw new UserAction('此别名已绑定其他账号。');
      let actual: string;
      try { actual = await this.browser.identity(account); }
      catch (error) {
        if (!(error instanceof UserAction)) throw error;
        return { account, state: 'needs_login_or_identity', message: error.message };
      }
      if (expected !== actual) throw new UserAction('页面显示的抖音号与预期抖音号不符。');
      this.store.bind(account, actual);
      return { account, handle: actual, state: 'connected' };
    });
  }
  douyin_accounts() { return this.store.accounts(); }

  private async loadCommentWorks(account: string, handle: string, refresh = false) {
    const saved = this.store.commentWorks(handle);
    if (!refresh && saved && this.now() - saved.updatedAt < commentWorksLifetime) return saved;
    if (!this.browser.commentWorks) throw new UserAction('当前浏览器不支持抖音评论管理。');
    const works = await this.browser.commentWorks(account, handle);
    return this.store.saveCommentWorks(handle, works);
  }
  douyin_comment_works(account: string, mode: CommentWorksMode = 'prefer_cache') {
    if (mode === 'stored') return Promise.resolve(this.store.commentWorks(this.identity(account)));
    return this.serial(account, () => this.loadCommentWorks(account, this.identity(account), mode === 'refresh'));
  }
  douyin_recent_comment_videos(account: string, handle: string, limit: number) {
    return this.serial(account, async () => {
      if (this.identity(account) !== handle) throw new UserAction('抖音账号绑定已改变，请重新选择。');
      const { items, videoKeys } = await this.loadCommentWorks(account, handle);
      if (!videoKeys) throw new UserAction('无法唯一匹配最近视频，请刷新作品列表或手动选择。');
      const byKey = new Map(items.map(work => [work.key, work]));
      return videoKeys.slice(0, limit).flatMap(key => byKey.get(key) ?? []);
    });
  }

  douyin_comment_candidates(account: string, handle: string, work: CommentWork) {
    return this.serial(account, async () => {
      if (!this.browser.commentCandidates) throw new UserAction('当前浏览器不支持抖音评论管理。');
      if (this.identity(account) !== handle) throw new UserAction('抖音账号绑定已改变，请重新选择。');
      const comments = await this.browser.commentCandidates(account, handle, work);
      return comments.filter(comment => !this.store.hasCommentReply(handle, comment.key));
    });
  }

  douyin_comment_reply(account: string, handle: string, work: CommentWork, item: DouyinComment, reply: string, ready: () => Promise<void>) {
    return this.serial(account, async () => {
      if (!this.browser.sendCommentReply) throw new UserAction('当前浏览器不支持抖音评论回复。');
      if (this.identity(account) !== handle) throw new UserAction('抖音账号绑定已改变，请重新选择。');
      if (this.store.hasCommentReply(handle, item.key)) return false;
      let claimed = false;
      try {
        const sent = await this.browser.sendCommentReply(account, handle, work, item, reply, ready, () => {
          claimed = this.store.claimCommentReply(handle, item.key, {workTitle:work.title,author:item.author,comment:item.text,reply});
          return claimed;
        });
        if (sent) this.store.confirmCommentReply(handle, item.key);
        return sent;
      } catch (error) {
        if (claimed) throw new CommentSendUncertain('平台未确认发送结果，请先到创作者中心核对本条回复。',
          error instanceof VerificationRequired ? error.message : undefined);
        throw error;
      }
    });
  }

  douyin_pending_comment_replies(account: string) {
    return this.store.pendingCommentReplies(this.identity(account));
  }

  douyin_review_comment_reply(account: string, key: string, sent: boolean) {
    return this.serial(account, () => this.store.reviewCommentReply(this.identity(account), key, sent));
  }

  douyin_history_musics({account}: {account: string}) {
    return this.serial(account, async () => {
      if (!this.store.account(account)) throw new UserAction('请先连接账号。');
      if (!this.browser.historyMusics) throw new UserAction('当前浏览器不支持读取历史配乐。');
      return this.browser.historyMusics(account, true);
    });
  }

  douyin_favorite_musics({account}: {account: string}) {
    return this.serial(account, async () => {
      if (!this.store.account(account)) throw new UserAction('请先连接账号。');
      if (!this.browser.favoriteMusics) throw new UserAction('当前浏览器不支持读取收藏配乐。');
      return this.browser.favoriteMusics(account, true);
    });
  }

  douyin_browser({account, resume}: Input<'douyin_browser'>) {
    return this.serial(account, async () => {
      if (!this.store.account(account)) throw new UserAction('请先连接账号。');
      await this.browser.open(account, resume);
      return {account, state: 'browser_open'};
    });
  }
  douyin_save_draft({account, draftId, content}: Input<'douyin_save_draft'>) {
    return this.serial(account, async () => {
      if (!this.store.account(account)) throw new UserAction('请先登记账号。');
      if (draftId && this.store.draft(draftId).account !== account) throw new UserAction('草稿归属不符。');
      if (draftId && this.store.draftHasLocalSchedule(account, draftId)) {
        throw new UserAction('草稿已有待执行的本机排期。请先到「作品与排期」取消原排期，再修改草稿。');
      }
      return this.store.saveDraft(account, await importContent(this.root, content), draftId);
    });
  }
  douyin_drafts({account}: Input<'douyin_drafts'>) {
    if (!this.store.account(account)) throw new UserAction('请先登记账号。');
    return this.store.drafts(account);
  }
  douyin_delete_draft({account, draftId}: {account: string; draftId?: string}) {
    return this.serial(account, () => {
      if (!this.store.account(account)) throw new UserAction('请先登记账号。');
      if (draftId && this.store.draftHasLocalSchedule(account, draftId)) {
        throw new UserAction('草稿已有待执行的本机排期。请先到「作品与排期」取消原排期，再删除草稿。');
      }
      const before = draftId ? 0 : this.store.drafts(account).length;
      const removed = this.store.deleteDraft(account, draftId);
      return { removed, skipped: draftId ? 0 : before - removed };
    });
  }

  private async isVerification(account: string, error: unknown) {
    return error instanceof VerificationRequired ||
      Boolean(await this.browser.verificationRequired?.(account).catch(() => false));
  }

  private async waitForVerification(account: string, checkpoint?: PublishCheckpoint) {
    const verification = new VerificationRequired();
    if (!checkpoint) throw verification;
    const waiting = checkpoint(verification.message, account);
    void this.browser.open(account).catch(() => {});
    await waiting;
  }

  private async publishIssue(stage: Parameters<PublishDiagnosis>[0], error: unknown) {
    const message = issue(error);
    if (!this.diagnose || (error instanceof UserAction && /账号|扫码|验证|退出|请重新预览/u.test(message))) return message;
    const reason = /超时/u.test(message) ? '浏览器操作超时'
      : /上传|素材/u.test(message) ? '素材或上传控件异常'
        : /可见/u.test(message) ? '无法核验作品可见范围'
          : /排期|定时|日期|时间控件/u.test(message) ? '无法核验排期设置'
            : /页面|按钮|控件/u.test(message) ? '页面控件异常'
              : '未知技术故障';
    const advice = await this.diagnose(stage, reason);
    return `${message}
${advice}`;
  }

  douyin_preview({draftId, scheduledAt, mode}: Input<'douyin_preview'>, checkpoint?: PublishCheckpoint, sourceArchiveId?: string) {
    const account = this.store.draft(draftId).account;
    return this.serial(account, async () => {
      const draft = this.store.draft(draftId);
      assertDouyinCaptionLength(draft.content);
      const identity = this.identity(account);
      const at = scheduledAt ? Date.parse(scheduledAt) : null;
      this.future(at);
      if (at === null && mode === 'local') throw new UserAction('本机排期需要指定发布时间。');
      let execution: Publish['mode'] = at === null ? 'now' : mode === 'local' ? 'local' : 'native';
      const prepare = async (time: number | null) => {
        while (true) {
          try {
            return await this.browser.prepare(account, identity, draft.content, time);
          } catch (error) {
            if (!(await this.isVerification(account, error))) {
              throw new UserAction(await this.publishIssue('准备发布预览', error));
            }
            await this.waitForVerification(account, checkpoint);
          }
        }
      };
      let preview = await prepare(execution === 'native' ? at : null);
      const fallback = !preview.supported && execution === 'native' ? preview.reason ?? '抖音没有可用的定时入口。' : null;
      if (fallback) {
        execution = 'local';
        preview = await prepare(null);
      }
      if (!preview.supported) throw new UserAction(await this.publishIssue('准备发布预览', new UserAction('无法准备发布预览，请检查浏览器。')));
      this.future(at);
      const job = this.store.preview(account, {
        type: 'publish', draft, identity, scheduledAt: at, mode: execution, sourceArchiveId,
        visibilityLabel: preview.visibilityLabel,
        ...(preview.musicLabel ? { musicLabel: preview.musicLabel } : {}),
        formSummary: preview.formSummary,
      });
      return { previewId: job.id, account, handle: identity, content: draft.content, version: draft.version,
        visibility: preview.visibilityLabel, musicLabel: preview.musicLabel ?? null, mode: execution, scheduledAtBeijing: at === null ? null : beijing(at),
        confirmation: '请让用户确认此账号、该版本内容、可见范围和发布时间。',
        localRequirements: execution === 'local' ? '本机服务需在线，抖音创作者中心需保持登录。' : null, fallback };
    });
  }

  async douyin_auto_publish(input: {
    account: string;
    draftId?: string;
    sourceArchiveId?: string;
    content?: Content;
    scheduledAt?: string;
    mode?: 'auto' | 'local';
  }, checkpoint?: PublishCheckpoint) {
    await checkpoint?.();
    if (input.sourceArchiveId && this.store.activeArchivePublication(input.sourceArchiveId, input.account)) {
      throw new UserAction('该归档已有发布任务，请先核实原任务。');
    }
    let targetDraftId = input.draftId;
    if (input.content) {
      assertDouyinCaptionLength(input.content);
      const saved = await this.douyin_save_draft({
        account: input.account,
        draftId: input.draftId,
        content: input.content,
      });
      targetDraftId = saved.id;
    }
    if (!targetDraftId) throw new UserAction('缺少可发布的草稿或作品内容。');
    const prepared = await this.douyin_preview({
      draftId: targetDraftId,
      scheduledAt: input.scheduledAt,
      mode: input.mode ?? 'auto',
    }, checkpoint, input.sourceArchiveId);
    await checkpoint?.();
    const confirmed = await this.douyin_confirm({ previewId: prepared.previewId });
    checkpoint?.recordSubmission?.(confirmed.submissionId!);
    return this.douyin_submit({ submissionId: confirmed.submissionId! }, checkpoint);
  }

  douyin_confirm({previewId}: Input<'douyin_confirm'>) {
    const current = this.store.job(previewId);
    return this.serial(current.account, () => {
      const job = this.store.job(previewId);
      if (!['preview', 'confirmed'].includes(job.state)) throw new UserAction('这项操作已经处理。');
      this.confirmable(job);
      const confirmed = job.state === 'confirmed' ? job : this.store.confirm(job);
      return { submissionId: confirmed.submissionId, account: job.account, state: 'confirmed' };
    });
  }

  douyin_submit({submissionId}: Input<'douyin_submit'>, checkpoint?: PublishCheckpoint) {
    const current = this.store.job(submissionId, true);
    return this.serial(current.account, async () => {
      const job = this.store.job(submissionId, true);
      if (job.state !== 'confirmed') return publicJob(job);
      await checkpoint?.();
      this.confirmable(job);
      const operation = job.operation;
      if (operation.type === 'publish' && operation.mode === 'local') {
        return publicJob(this.store.update(job, 'queued', {dueAt: operation.scheduledAt}));
      }
      return publicJob(await this.execute(job, checkpoint));
    });
  }

  private async execute(job: Job, checkpoint?: PublishCheckpoint): Promise<Job> {
    const operation = job.operation;
    let running: Job | undefined;
    const mark = (evidence: Job['evidence']) => {
      if (running) throw new Error('操作已标记提交。');
      running = this.store.update(job, 'running', {evidence});
    };
    let browserStarted = false;
    try {
      this.assertIdentity(job);
      if (operation.type === 'publish') {
        this.assertDraftVersion(job);
        assertDouyinCaptionLength(operation.draft.content);
        await verifyContent(this.root, operation.draft.content);
        const nativeAt = operation.mode === 'native' ? operation.scheduledAt : null;
        this.future(nativeAt);
        browserStarted = true;
        const before = await this.browser.works(job.account, operation.identity, 1, operation.draft.content.kind);
        if (before.some(work => !work.id && comparable(work.title, operation))) {
          throw new UserAction('列表中有同标题作品且无法读取其 ID，暂时无法可靠回查新作品。');
        }
        const ids = before.flatMap(work => work.id ? [work.id] : []);
        const receipt = await this.browser.submit(job.account, operation.identity, operation.draft.content, nativeAt,
          operation.visibilityLabel, () => {
            this.assertIdentity(job);
            this.assertDraftVersion(job);
            if (checkpoint) this.confirmable(job);
            this.future(nativeAt);
            mark({before: ids});
          }, checkpoint);
        if (!running) throw new Error('浏览器没有记录提交动作。');
        const pending = this.store.update(running, receipt ? 'submitted' : 'unknown', {
          evidence: {...running.evidence, receipt},
        });
        running = pending;
        const result = await this.reconcile(pending);
        if (result.state !== 'unknown' || !this.diagnose) return result;
        const advice = await this.diagnose('回查提交结果', '未能唯一匹配平台作品');
        return this.store.update(result, 'unknown', { error: `${result.error ?? '请核对原提交记录。'}
${advice}` });
      }

      if (operation.request.target.type === 'local') {
        this.store.db.exec('BEGIN IMMEDIATE');
        try {
          const target = this.localTarget(operation.request, operation.previous.revision);
          const cancel = operation.request.action.type === 'cancel';
          const at = operation.request.action.type === 'reschedule' ? Date.parse(operation.request.action.scheduledAt) : null;
          this.future(at);
          if (target.operation.type !== 'publish') throw new Error('排期类型无效。');
          this.store.update(target, cancel ? 'cancelled' : 'queued', {dueAt: at,
            operation: {...target.operation, scheduledAt: at}});
          const applied = this.store.update(job, cancel ? 'cancelled' : 'updated');
          this.store.db.exec('COMMIT');
          return applied;
        } catch (error) {
          this.store.db.exec('ROLLBACK');
          throw error;
        }
      }

      const target = await this.findWork(job.account, operation.identity, operation.request.target.id);
      if (!target || !isScheduled(target) || target.title !== operation.previous.title ||
          target.scheduledAt !== operation.previous.scheduledAt) throw new UserAction('平台排期已变化，请重新预览。');
      const receipt = await this.browser.change(job.account, operation.identity, target, operation.request.action,
        () => {
          if (operation.request.action.type === 'reschedule') this.future(Date.parse(operation.request.action.scheduledAt));
          mark({workId: target.id!});
        });
      if (!running) throw new Error('浏览器没有记录变更动作。');
      const pending = this.store.update(running, receipt ? 'submitted' : 'unknown', {
        evidence: {...running.evidence, receipt},
      });
      running = pending;
      return await this.reconcile(pending);
    } catch (error) {
      if (operation.type === 'publish' && browserStarted && await this.isVerification(job.account, error)) {
        if (!running && checkpoint) {
          await this.waitForVerification(job.account, checkpoint);
          return this.execute(job, checkpoint);
        }
        const verification = new VerificationRequired();
        if (!running) return this.store.update(job, 'blocked', { error: verification.message });
        const pending = this.store.update(running, 'unknown', { error: verification.message });
        if (!checkpoint) return pending;
        while (true) {
          await this.waitForVerification(job.account, checkpoint);
          try {
            if (await this.browser.verificationRequired?.(job.account)) continue;
            return await this.reconcile(pending);
          } catch (reconcileError) {
            if (!(await this.isVerification(job.account, reconcileError))) return pending;
          }
        }
      }
      const message = operation.type === 'publish' && browserStarted
        ? await this.publishIssue(running ? '回查提交结果' : '提交前检查', error)
        : issue(error);
      return this.store.update(running ?? job, running ? 'unknown' : error instanceof UserAction ? 'blocked' : 'failed', {
        error: message,
      });
    }
  }

  private async reconcile(job: Job, readWorks: BrowserAdapter['works'] = this.browser.works.bind(this.browser)): Promise<Job> {
    const op = job.operation;
    if (op.type === 'change') {
      if (op.request.target.type !== 'native' || !job.evidence.workId) return job;
      const work = await this.findWork(job.account, op.identity, job.evidence.workId, undefined, readWorks);
      const confirm = op.request.action.type === 'reschedule'
        ? work?.status === 'scheduled' && work.scheduledAt === Date.parse(op.request.action.scheduledAt)
        : Boolean(job.evidence.receipt) && (!work || work.status === 'failed');
      if (!confirm) return this.store.update(job, 'unknown', {
        evidence:{ ...job.evidence, work:work ?? undefined }, error:'尚无法从作品列表核实排期变更。',
      });
      const cancelled = op.request.action.type === 'cancel';
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const relatedSubmissionIds = this.store.syncNativePublication(job.account, job.evidence.workId,
          cancelled ? 'cancelled' : 'scheduled', cancelled ? undefined : work?.scheduledAt ?? undefined);
        const result = this.store.update(job, cancelled ? 'cancelled' : 'updated', {
          evidence:{ ...job.evidence, work:work ?? undefined, relatedSubmissionIds },
        });
        this.store.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.store.db.exec('ROLLBACK');
        throw error;
      }
    }

    let matches: Work[];
    if (job.evidence.workId) {
      const work = await this.findWork(job.account, op.identity, job.evidence.workId, op.draft.content.kind, readWorks);
      matches = work ? [work] : [];
    } else {
      if (!job.evidence.before) return job;
      const works = await readWorks(job.account, op.identity, 1, op.draft.content.kind);
      matches = works.filter(work => work.id && !job.evidence.before!.includes(work.id)
        && comparable(work.title, op)
        && (op.mode !== 'native' || work.scheduledAt === op.scheduledAt));
    }
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match) {
      if (job.evidence.workId) return job;
      return this.store.update(job, job.evidence.receipt && matches.length === 0 ? 'submitted' : 'unknown',
        {error: '平台回查暂无唯一匹配的作品。请稍后刷新此任务。'});
    }
    const state = match.status === 'unknown' ? 'submitted' : match.status;
    return this.store.update(job, state, {evidence: {...job.evidence, workId: match.id!, work: match}});
  }

  douyin_record_manual_result(submissionId: string, result: Omit<ManualPublicationReview, 'reviewedAt'>) {
    const reviewed = manualPublicationResult.parse(result);
    if (reviewed.result === 'not_published' && reviewed.workUrl) throw new UserAction('确认未发布时请清空作品链接。');
    const current = this.store.job(submissionId, true);
    return this.serial(current.account, async () => {
      const job = this.store.job(submissionId, true);
      this.assertIdentity(job);
      if (!canManuallyReview(job)) throw new UserAction('任务已更新，只有发布结果待核实的任务可回填。');
      const manualReview = { ...reviewed, reviewedAt: this.now() };
      const next = this.store.update(job, reviewed.result === 'published' ? 'published' : 'failed', {
        evidence: { ...job.evidence, manualReview },
      });
      if (!next.evidence.manualReview) throw new UserAction('任务刚刚更新，请刷新后核对。');
      return publicJob(next);
    });
  }

  douyin_job({submissionId, refresh}: Input<'douyin_job'>) {
    const current = this.store.job(submissionId, true);
    return this.serial(current.account, async () => {
      const job = this.store.job(submissionId, true);
      return refresh ? this.refreshPublication(job) : publicJob(job);
    });
  }

  private async refreshPublication(job: Job, readWorks?: BrowserAdapter['works']) {
    if (job.evidence.manualReview || !['submitted', 'unknown', 'scheduled', 'reviewing', 'published'].includes(job.state)) return publicJob(job);
    this.assertIdentity(job);
    try { return publicJob(await this.reconcile(job, readWorks)); }
    catch (error) { return {...publicJob(job), refreshError: issue(error)}; }
  }

  async douyin_jobs_lookup(submissionIds: string[]) {
    type Result = { submissionId: string; job?: Awaited<ReturnType<Agent['refreshPublication']>>; error?: string };
    const ids = [...new Set(submissionIds)];
    const groups = new Map<string, string[]>();
    const results = new Map<string, Result>();
    for (const submissionId of ids) {
      try {
        const { account } = this.store.job(submissionId, true);
        const group = groups.get(account) ?? [];
        group.push(submissionId);
        groups.set(account, group);
      } catch (error) {
        results.set(submissionId, { submissionId, error:issue(error) });
      }
    }
    for (const [account, group] of groups) {
      await this.serial(account, async () => {
        const pages = new Map<string, Promise<Work[]>>();
        const readWorks: BrowserAdapter['works'] = (name, identity, page, kind) => {
          const key = JSON.stringify([identity, page, kind]);
          let rows = pages.get(key);
          if (!rows) {
            rows = this.browser.works(name, identity, page, kind);
            pages.set(key, rows);
          }
          return rows;
        };
        for (const submissionId of group) {
          try {
            const job = await this.refreshPublication(this.store.job(submissionId, true), readWorks);
            results.set(submissionId, { submissionId, job });
          } catch (error) {
            results.set(submissionId, { submissionId, error:issue(error) });
          }
        }
      });
    }
    return [...results.values()];
  }

  douyin_works({account, page, source}: Input<'douyin_works'>) {
    if (source === 'local') {
      return Promise.resolve({
        account, handle: this.identity(account), page, works: null, jobs: this.store.jobs(account).map(publicJob),
      });
    }
    return this.serial(account, async () => {
      const identity = this.identity(account);
      const jobs = source === 'platform' ? [] : this.store.jobs(account).map(publicJob);
      try {
        const works = await this.browser.works(account, identity, page);
        return {account, handle: identity, page, works, jobs};
      } catch (error) {
        return {account, handle: identity, page, works: null, jobs, refreshError: issue(error)};
      }
    });
  }

  douyin_hide_job_records(account: string, submissionIds: string[]) {
    return this.serial(account, () => {
      this.identity(account);
      return this.store.hideJobRecords(account, submissionIds);
    });
  }

  private async findWork(account: string, identity: string, id: string, kind?: Publish['draft']['content']['kind'],
    readWorks: BrowserAdapter['works'] = this.browser.works.bind(this.browser)) {
    for (let page = 1; page <= 3; page++) {
      const works = await readWorks(account, identity, page, kind);
      const work = works.find(candidate => candidate.id === id);
      if (work || !works.length) return work;
    }
    return undefined;
  }
  private localTarget(request: ScheduleChange, revision?: number | null) {
    const job = this.store.job(request.target.id, true);
    if (job.account !== request.account || job.state !== 'queued' || job.dueAt === null
      || job.operation.type !== 'publish' || job.operation.mode !== 'local'
      || (revision != null && job.revision !== revision)) {
      throw new UserAction('本机排期已变化，或该任务已不在等待状态。请重新查找。');
    }
    if (request.action.type === 'reschedule') this.assertDraftVersion(job);
    return job;
  }

  douyin_schedule_change(request: ScheduleChange) {
    return this.serial(request.account, async () => {
      const identity = this.identity(request.account);
      const at = request.action.type === 'reschedule' ? Date.parse(request.action.scheduledAt) : null;
      this.future(at);
      let previous;
      if (request.target.type === 'local') {
        const target = this.localTarget(request);
        if (target.operation.type !== 'publish' || target.dueAt === null) throw new UserAction('目标没有发布计划。');
        previous = {title: target.operation.draft.content.title, scheduledAt: target.dueAt, revision: target.revision};
      } else {
        const target = await this.findWork(request.account, identity, request.target.id);
        if (!target || !isScheduled(target)) throw new UserAction('作品列表没有找到可核验的排期。');
        previous = {title: target.title, scheduledAt: target.scheduledAt, revision: null};
      }
      const job = this.store.preview(request.account, {type: 'change', request, previous, identity});
      return {previewId: job.id, account: request.account, handle: identity, title: previous.title,
        target: request.target, action: request.action.type, beforeBeijing: beijing(previous.scheduledAt),
        afterBeijing: at === null ? null : beijing(at)};
    });
  }

  async tick(onResult?: (job: ReturnType<typeof publicJob>) => void) {
    await Promise.all(this.store.due().map(current => this.serial(current.account, async () => {
      const job = this.store.job(current.id);
      if (job.state !== 'queued' || job.dueAt === null || job.dueAt > this.now()) return;
      if (this.now() - job.dueAt > LATE_MS) {
        const missed = this.store.update(job, 'missed', {error: '超过 10 分钟补发窗口，请重新排期。'});
        onResult?.(publicJob(missed));
        return;
      }
      const result = await this.execute(job);
      onResult?.(publicJob(result));
    })));
  }
}
function isScheduled(work: Work): work is Work & {scheduledAt: number} {
  return work.status === 'scheduled' && work.scheduledAt != null;
}
function comparable(title: string, op: Publish) {
  const norm = (value: string) => value.trim().replace(/[\s\u200b]+/gu, ' ');
  const actual = norm(title);
  return Boolean(actual) && [op.formSummary, op.draft.content.title].some(expected => norm(expected) === actual);
}
function issue(error: unknown) {
  if (error instanceof UserAction) return error.message;
  if (error instanceof Error && error.name === 'TimeoutError') return '浏览器操作超时。请查看专用 Chrome 窗口。';
  return '操作遇到技术错误，请检查本机服务与浏览器。';
}
function canManuallyReview(job: Job) {
  return Boolean(job.submissionId && job.operation.type === 'publish' &&
    ['submitted', 'unknown'].includes(job.state) && !job.evidence.manualReview);
}

function publicJob(job: Job) {
  const scheduledAt = job.operation.type === 'publish'
    ? (job.state === 'scheduled' ? job.evidence.work?.scheduledAt ?? job.operation.scheduledAt : job.operation.scheduledAt)
    : null;
  return {
    submissionId: job.submissionId, previewId: job.id, account: job.account, handle: job.operation.identity,
    state: job.state, title: job.operation.type === 'publish' ? job.operation.draft.content.title : job.operation.previous.title,
    deletable: Boolean(job.submissionId) && hideableJobStates.has(job.state),
    mode: job.operation.type === 'publish' ? job.operation.mode : job.operation.request.target.type,
    draftId: job.operation.type === 'publish' ? job.operation.draft.id : null,
    musicLabel: job.operation.type === 'publish' ? (job.operation.musicLabel ?? null) : null,
    scheduledAt,
    relatedSubmissionIds:job.evidence.relatedSubmissionIds,
    localTargetSubmissionId: job.operation.type === 'change' && job.operation.request.target.type === 'local'
      ? job.operation.request.target.id : undefined,
    scheduledAtBeijing: scheduledAt === null ? null : beijing(scheduledAt),
    manualReview: job.evidence.manualReview, canManuallyReview: canManuallyReview(job),
    work: job.evidence.work ?? null, receipt: job.evidence.receipt ?? null, message: job.error,
  };
}
