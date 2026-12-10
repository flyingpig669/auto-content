import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { CommentWorks, CommentWorksSnapshot } from './comment-replies.js';
import type { Account, AutomationRule, AutomationRun, Content, Draft, Evidence, Job, Operation, State } from './model.js';
import { automationRuleSchema, limitDouyinTopics, UserAction } from './model.js';

type Row = Record<string, unknown>;
export const hideableJobStates: ReadonlySet<State> = new Set([
  'submitted', 'reviewing', 'published', 'failed', 'blocked', 'missed', 'unknown', 'cancelled', 'updated',
]);
function normalizeContent(content: Content): Content {
  return { ...content, topics: limitDouyinTopics(content.topics ?? []) };
}
function readDraft(row: Row): Draft {
  return { id: String(row.id), account: String(row.account), version: Number(row.version),
    content: normalizeContent(JSON.parse(String(row.content)) as Content), updatedAt: Number(row.updated_at) };
}
function readJob(row: Row): Job {
  const operation = JSON.parse(String(row.operation)) as Operation;
  if (operation.type === 'publish') operation.draft.content = normalizeContent(operation.draft.content);
  return { id: String(row.id), submissionId: row.submission_id as string | null, account: String(row.account),
    operation, state: row.state as State,
    dueAt: row.due_at as number | null, revision: Number(row.revision), error: row.error as string | null,
    evidence: JSON.parse(String(row.evidence)) as Evidence, updatedAt: Number(row.updated_at) };
}

export class Store {
  readonly db: DatabaseSync;
  constructor(file: string, private readonly now: () => number = Date.now) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS accounts (
        name TEXT PRIMARY KEY, handle TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS douyin_comment_replies (
        handle TEXT NOT NULL,
        comment_key TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (handle, comment_key)
      );
      CREATE TABLE IF NOT EXISTS douyin_comment_reply_details (
        handle TEXT NOT NULL, comment_key TEXT NOT NULL, details TEXT NOT NULL,
        PRIMARY KEY (handle, comment_key),
        FOREIGN KEY (handle, comment_key) REFERENCES douyin_comment_replies(handle, comment_key) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS douyin_comment_works (
        handle TEXT PRIMARY KEY, works TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(name),
        version INTEGER NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, submission_id TEXT UNIQUE, account TEXT NOT NULL REFERENCES accounts(name),
        operation TEXT NOT NULL, state TEXT NOT NULL, due_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1, error TEXT, evidence TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state, due_at);
      CREATE TABLE IF NOT EXISTS hidden_job_records (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS automation_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        rule TEXT NOT NULL,
        last_run_at INTEGER,
        next_run_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automation_published (
        archive_id TEXT NOT NULL,
        account TEXT NOT NULL,
        job_id TEXT NOT NULL,
        music_label TEXT,
        published_at INTEGER NOT NULL,
        PRIMARY KEY (archive_id, account)
      );
      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        items_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS automation_runs_started ON automation_runs(started_at DESC);
    `);
  }
  account(name: string) {
    return this.db.prepare('SELECT name, handle FROM accounts WHERE name=?').get(name) as Account | undefined;
  }
  accounts() {
    return this.db.prepare('SELECT name, handle FROM accounts ORDER BY name').all() as Account[];
  }
  hasCommentReply(handle: string, key: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM douyin_comment_replies WHERE handle=? AND comment_key=? AND state<>\'not_sent\'').get(handle, key));
  }
  commentWorks(handle: string): CommentWorksSnapshot | null {
    const row = this.db.prepare('SELECT works, updated_at FROM douyin_comment_works WHERE handle=?').get(handle);
    if (!row) return null;
    return { ...(JSON.parse(String(row.works)) as CommentWorks), updatedAt: Number(row.updated_at) };
  }
  saveCommentWorks(handle: string, works: CommentWorks): CommentWorksSnapshot {
    const updatedAt = this.now();
    this.db.prepare(`INSERT INTO douyin_comment_works(handle, works, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(handle) DO UPDATE SET works=excluded.works, updated_at=excluded.updated_at`)
      .run(handle, JSON.stringify(works), updatedAt);
    return { ...works, updatedAt };
  }
  claimCommentReply(handle: string, key: string, details?: { workTitle:string; author:string; comment:string; reply:string }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claimed = this.db.prepare(`INSERT INTO douyin_comment_replies VALUES (?, ?, 'pending', ?)
        ON CONFLICT(handle, comment_key) DO UPDATE SET state='pending', updated_at=excluded.updated_at
        WHERE douyin_comment_replies.state='not_sent'`).run(handle, key, this.now()).changes === 1;
      if (claimed && details) this.db.prepare(`INSERT INTO douyin_comment_reply_details VALUES (?, ?, ?)
        ON CONFLICT(handle, comment_key) DO UPDATE SET details=excluded.details`).run(handle, key, JSON.stringify(details));
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  pendingCommentReplies(handle: string) {
    const rows = this.db.prepare(`SELECT r.comment_key, r.updated_at, d.details FROM douyin_comment_replies r
      LEFT JOIN douyin_comment_reply_details d USING(handle,comment_key)
      WHERE r.handle=? AND r.state='pending' ORDER BY r.updated_at DESC`).all(handle);
    return rows.map(row=>({
      key:String(row.comment_key), updatedAt:Number(row.updated_at),
      details:row.details ? JSON.parse(String(row.details)) as {workTitle:string;author:string;comment:string;reply:string} : null,
    }));
  }
  reviewCommentReply(handle: string, key: string, sent: boolean) {
    const result = this.db.prepare(`UPDATE douyin_comment_replies SET state=?, updated_at=?
      WHERE handle=? AND comment_key=? AND state='pending'`).run(sent ? 'sent' : 'not_sent', this.now(), handle, key);
    if (!result.changes) throw new UserAction('这条评论已核实或找不到，请刷新列表。');
  }
  confirmCommentReply(handle: string, key: string) {
    this.db.prepare("UPDATE douyin_comment_replies SET state='sent', updated_at=? WHERE handle=? AND comment_key=?").run(this.now(), handle, key);
  }
  addAccount(name: string) {
    this.db.prepare('INSERT OR IGNORE INTO accounts(name) VALUES (?)').run(name);
  }
  bind(name: string, handle: string) {
    const existing = this.db.prepare('SELECT name FROM accounts WHERE handle=?').get(handle);
    if (existing && existing.name !== name) throw new UserAction(`该抖音号已绑定到 ${String(existing.name)}。`);
    const result = this.db.prepare('UPDATE accounts SET handle=? WHERE name=? AND (handle IS NULL OR handle=?)')
      .run(handle, name, handle);
    if (!result.changes) throw new UserAction('该别名已绑定其他抖音号。请选择新的账号别名。');
  }
  draft(id: string) {
    const row = this.db.prepare('SELECT * FROM drafts WHERE id=?').get(id);
    if (!row) throw new UserAction('找不到此草稿。');
    return readDraft(row);
  }
  drafts(account: string) {
    return this.db.prepare('SELECT * FROM drafts WHERE account=? ORDER BY updated_at DESC').all(account).map(readDraft);
  }
  saveDraft(account: string, content: Content, id = randomUUID() as string) {
    const write = this.db.prepare(`
      INSERT INTO drafts (id,account,version,content,updated_at) VALUES (?,?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET version=version+1,content=excluded.content,updated_at=excluded.updated_at
      WHERE account=excluded.account
    `).run(id, account, JSON.stringify(content), this.now());
    if (!write.changes) throw new UserAction('草稿属于另一个账号。');
    return this.draft(id);
  }
  draftHasLocalSchedule(account: string, draftId: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM jobs
      WHERE account=? AND state IN ('queued','running') AND json_extract(operation,'$.mode')='local'
      AND json_extract(operation,'$.draft.id')=? LIMIT 1`).get(account, draftId));
  }
  deleteDraft(account: string, draftId?: string) {
    const result = this.db.prepare(`DELETE FROM drafts WHERE account=? AND (? IS NULL OR id=?)
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.account=drafts.account
        AND jobs.state IN ('queued','running') AND json_extract(jobs.operation,'$.mode')='local'
        AND json_extract(jobs.operation,'$.draft.id')=drafts.id)`).run(account, draftId ?? null, draftId ?? null);
    return Number(result.changes);
  }
  preview(account: string, operation: Operation) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO jobs(id,account,operation,state,updated_at) VALUES (?,?,?,'preview',?)`)
      .run(id, account, JSON.stringify(operation), this.now());
    return this.job(id);
  }
  job(id: string, bySubmission = false) {
    const row = this.db.prepare(bySubmission ? 'SELECT * FROM jobs WHERE submission_id=?' : 'SELECT * FROM jobs WHERE id=?').get(id);
    if (!row) throw new UserAction('找不到此任务。');
    return readJob(row);
  }
  jobs(account: string) {
    return this.db.prepare(`SELECT * FROM jobs WHERE account=? AND submission_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM hidden_job_records WHERE job_id=jobs.id)
      ORDER BY updated_at DESC LIMIT 100`).all(account).map(readJob);
  }
  hideJobRecords(account: string, submissionIds: string[]) {
    const ids = [...new Set(submissionIds)];
    const result = this.db.prepare(`INSERT OR IGNORE INTO hidden_job_records (job_id)
      SELECT id FROM jobs WHERE account=?
      AND state IN (SELECT value FROM json_each(?))
      AND submission_id IN (SELECT value FROM json_each(?))`)
      .run(account, JSON.stringify([...hideableJobStates]), JSON.stringify(ids));
    const removed = Number(result.changes);
    return { removed, skipped: ids.length - removed };
  }
  confirm(job: Job) {
    this.db.prepare(`UPDATE jobs SET state='confirmed',submission_id=?,updated_at=? WHERE id=? AND state='preview'`)
      .run(randomUUID(), this.now(), job.id);
    return this.job(job.id);
  }
  update(job: Job, state: State, fields: { error?: string; evidence?: Evidence; dueAt?: number | null; operation?: Operation } = {}) {
    const { error = null, evidence = job.evidence, dueAt = job.dueAt, operation = job.operation } = fields;
    this.db.prepare(`UPDATE jobs SET state=?,error=?,evidence=?,due_at=?,operation=?,revision=revision+1,updated_at=?
      WHERE id=? AND revision=?`).run(state, error, JSON.stringify(evidence), dueAt,
      JSON.stringify(operation), this.now(), job.id, job.revision);
    return this.job(job.id);
  }
  syncNativePublication(account: string, workId: string, state: 'cancelled' | 'scheduled', scheduledAt?: number) {
    const related = this.db.prepare(`SELECT * FROM jobs
      WHERE account=? AND json_extract(operation,'$.type')='publish' AND json_extract(operation,'$.mode')='native'
      AND json_extract(evidence,'$.workId')=? AND state='scheduled'`).all(account, workId).map(readJob);
    return related.flatMap(job => {
      if (job.operation.type !== 'publish' || !job.submissionId) return [];
      const work = job.evidence.work;
      this.update(job, state, {
        operation:{ ...job.operation, scheduledAt:scheduledAt ?? job.operation.scheduledAt },
        evidence:work && scheduledAt !== undefined ? { ...job.evidence, work:{ ...work, scheduledAt } } : job.evidence,
      });
      return [job.submissionId];
    });
  }
  due() {
    return this.db.prepare(`SELECT * FROM jobs WHERE state='queued' AND due_at<=? ORDER BY due_at LIMIT 100`)
      .all(this.now()).map(readJob);
  }
  activeArchivePublication(archiveId: string, account: string, except = '') {
    return Boolean(this.db.prepare(`SELECT 1 FROM jobs WHERE account=? AND id<>?
      AND state IN ('confirmed','queued','running','submitted','unknown','scheduled','reviewing','published')
      AND (json_extract(operation,'$.sourceArchiveId')=? OR id IN (
        SELECT json_extract(item.value,'$.jobId') FROM automation_runs, json_each(items_json) AS item
        WHERE json_extract(item.value,'$.archiveId')=?
      )) LIMIT 1`).get(account, except, archiveId, archiveId));
  }
  activePublication(draftId: string, except: string, version: number) {
    return this.db.prepare(`SELECT id FROM jobs
      WHERE id<>? AND json_extract(operation, '$.draft.id')=?
       AND (state IN ('queued','running','submitted','unknown','scheduled','reviewing')
       OR (state='published' AND json_extract(operation,'$.draft.version')=?))`).get(except, draftId, version);
  }
  uncertainChange(account: string, workId: string, except: string) {
    return this.db.prepare(`SELECT id FROM jobs
      WHERE account=? AND id<>? AND json_extract(operation,'$.type')='change'
      AND json_extract(operation,'$.request.target.type')='native'
      AND json_extract(operation,'$.request.target.id')=? AND state IN ('running','submitted','unknown')`)
      .get(account, except, workId);
  }
  recover() {
    this.db.prepare(`UPDATE jobs SET state='cancelled', error='服务重启，归档发布尚未发出。', revision=revision+1, updated_at=?
      WHERE state='confirmed' AND json_extract(operation,'$.sourceArchiveId') IS NOT NULL`).run(this.now());
    this.db.prepare(`UPDATE jobs SET state='unknown', error='服务重启，请回查平台结果。', revision=revision+1, updated_at=?
      WHERE state='running'`).run(this.now());
  }
  getAutomationState() {
    const row = this.db.prepare('SELECT rule, last_run_at, next_run_at, updated_at FROM automation_config WHERE id=1').get() as Row | undefined;
    const defaultRule = automationRuleSchema.parse({});
    if (!row) {
      return { rule: defaultRule, lastRunAt: null as number | null, nextRunAt: null as number | null, updatedAt: null as number | null };
    }
    const storedRule = JSON.parse(String(row.rule));
    const storedTopics = storedRule?.template?.extraTopics;
    if (Array.isArray(storedTopics)) storedRule.template.extraTopics = limitDouyinTopics(storedTopics);
    const parsed = automationRuleSchema.safeParse(storedRule);
    return {
      rule: parsed.success ? parsed.data : defaultRule,
      lastRunAt: row.last_run_at as number | null,
      nextRunAt: row.next_run_at as number | null,
      updatedAt: row.updated_at as number | null,
    };
  }
  saveAutomationConfig(rule: AutomationRule) {
    const now = this.now();
    const existing = this.getAutomationState();
    const nextRunAt = rule.enabled ? now + rule.intervalMinutes * 60_000 : null;
    this.db.prepare(`
      INSERT INTO automation_config(id, rule, last_run_at, next_run_at, updated_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET rule=excluded.rule, next_run_at=excluded.next_run_at, updated_at=excluded.updated_at
    `).run(JSON.stringify(rule), existing.lastRunAt, nextRunAt, now);
    return this.getAutomationState();
  }
  markAutomationSchedule(lastRunAt: number, nextRunAt: number | null) {
    this.db.prepare(`UPDATE automation_config SET last_run_at=?, next_run_at=?, updated_at=? WHERE id=1`)
      .run(lastRunAt, nextRunAt, this.now());
  }
  isArchivePublished(archiveId: string, account: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM automation_published p LEFT JOIN jobs j ON j.id=p.job_id
      WHERE p.archive_id=? AND p.account=? AND (j.id IS NULL OR j.state NOT IN ('failed','blocked','missed','cancelled'))`).get(archiveId, account));
  }
  publishedArchiveIds(account: string): string[] {
    if (!account) return [];
    const rows = this.db.prepare('SELECT archive_id FROM automation_published WHERE account=?').all(account) as Row[];
    return rows.map(row => String(row.archive_id));
  }
  publishedCount(account?: string) {
    const row = account
      ? this.db.prepare('SELECT COUNT(*) AS total FROM automation_published WHERE account=?').get(account) as Row
      : this.db.prepare('SELECT COUNT(*) AS total FROM automation_published').get() as Row;
    return Number(row?.total ?? 0);
  }
  markArchivePublished(archiveId: string, account: string, jobId: string, musicLabel?: string) {
    this.db.prepare(`
      INSERT INTO automation_published(archive_id, account, job_id, music_label, published_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(archive_id, account) DO UPDATE SET job_id=excluded.job_id, music_label=excluded.music_label, published_at=excluded.published_at
    `).run(archiveId, account, jobId, musicLabel ?? null, this.now());
  }
  recordAutomationRun(run: AutomationRun) {
    this.db.prepare(`
      INSERT INTO automation_runs(id, trigger, started_at, finished_at, status, summary, items_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(run.id, run.trigger, run.startedAt, run.finishedAt, run.status, run.summary, JSON.stringify(run.items));
    this.db.prepare(`
      DELETE FROM automation_runs WHERE id NOT IN (SELECT id FROM automation_runs ORDER BY started_at DESC LIMIT 50)
    `).run();
  }
  listAutomationRuns(limit = 20): AutomationRun[] {
    const rows = this.db.prepare('SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT ?').all(limit) as Row[];
    return rows.map(row => ({
      id: String(row.id),
      trigger: row.trigger as AutomationRun['trigger'],
      startedAt: Number(row.started_at),
      finishedAt: Number(row.finished_at),
      status: row.status as AutomationRun['status'],
      summary: String(row.summary),
      items: JSON.parse(String(row.items_json)) as AutomationRun['items'],
    }));
  }
  close() { this.db.close(); }
}
