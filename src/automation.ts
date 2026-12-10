import { publicationAccepted, publicationWorkUrl, recordPublication } from './publishing.js';
import type { PublishCheckpoint } from './queue.js';
import { randomUUID } from 'node:crypto';
import type { Agent } from './agent.js';
import type { AutomationItemLog, AutomationRule, AutomationRun, BilingualConfig, Content, MusicConfig, SavedSearchProfile } from './model.js';
import { automationRuleSchema, beijing, limitDouyinTopics, savedSearchProfileSchema, UserAction } from './model.js';
import { PublishPipeline } from './pipeline/pipeline.js';
import type { PublishContext, PublishMiddleware } from './pipeline/pipeline.js';
import type { Store } from './store.js';
import type { Archive, Archives } from './trends/archive.js';
import type { XBrowser } from './trends/x-browser.js';

type AutoAgent = Pick<Agent, 'douyin_accounts' | 'douyin_save_draft' | 'douyin_auto_publish'>;
type AutoXBrowser = Pick<XBrowser, 'search'> & Partial<Pick<XBrowser, 'capture'>>;

const graphemeSegmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/** 按 UTF-16 码元上限截断（与浏览器 input maxlength 一致），且不截断 emoji 代理对或字素簇 */
export function truncateUtf16(text: string, maxCodeUnits = 20): string {
  let out = '';
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (out.length + segment.length > maxCodeUnits) break;
    out += segment;
  }
  return out.trim();
}

function sanitizeTopic(raw: string) {
  return raw.replace(/[#\s]+/gu, '').trim().slice(0, 40);
}

function isChineseText(language: string, text: string) {
  const lang = language.trim().toLowerCase();
  if (/^zh(?:[-_]|$)/u.test(lang)) return true;
  if (lang && !['und', 'zxx', 'qme', 'qht', 'art'].includes(lang)) return false;
  const body = text.replace(/https?:\/\/\S+|@\w+|#\S+/gu, '').trim();
  if (!body) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af]/u.test(body)) return false;
  const han = (body.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (body.match(/[A-Za-z]/gu) ?? []).length;
  return han >= 4 && han >= latin;
}

export function composeGalleryContent(
  item: Archive,
  images: string[],
  rule: Pick<AutomationRule, 'template' | 'music' | 'visibility'>,
): Extract<Content, { kind: 'gallery' }> {
  const translated = (item.translation?.text || '').trim();
  const isZh = isChineseText(item.language || '', item.text || '');
  // 抖音文案严格使用中文版本：优先 X/机器中文译文，中文原帖用原文，非中文且暂无译文时不塞英文原文
  const preferredText = translated || (isZh ? item.text.trim() : '');
  const fallbackTitle = `@${item.author} 的海外动态`;
  const firstLine = preferredText.split(/\r?\n/u).find(line => line.trim())?.trim() || fallbackTitle;
  const rawTitle = `${rule.template.titlePrefix}${firstLine}${rule.template.titleSuffix}`.trim();
  const title = truncateUtf16(rawTitle || fallbackTitle, 20) || truncateUtf16(fallbackTitle, 20);

  const rawTopics = [
    ...(rule.template.autoTopics ? [...(item.tags ?? []), ...(item.matchedKeywords ?? [])] : []),
    ...(rule.template.extraTopics ?? []),
  ];
  const topics = limitDouyinTopics(rawTopics.map(sanitizeTopic).filter(Boolean));
  const tagList = topics.map(topic => `#${topic}`).join(' ');
  const bodyText = preferredText || '详见配图中文翻译。';
  const body = (rule.template.bodyTemplate || '{{text}}')
    .replaceAll('{{text}}', bodyText)
    .replaceAll('{{author}}', item.authorName ? `${item.authorName} (@${item.author})` : `@${item.author}`)
    .replaceAll('{{url}}', item.url)
    .replaceAll('{{tags}}', tagList)
    .trim();

  return {
    kind: 'gallery',
    title,
    description: body.slice(0, 20000) || '详见配图中文翻译。',
    topics,
    images,
    visibility: rule.visibility,
    music: rule.music,
  };
}

function isoBeijing(ms: number) {
  return `${beijing(ms).replace(' ', 'T')}+08:00`;
}

export function resolveSearchProfile(rule: AutomationRule): SavedSearchProfile {
  if (rule.searchProfile) return savedSearchProfileSchema.parse(rule.searchProfile);
  return savedSearchProfileSchema.parse({
    browserMode: rule.xBrowser ?? 'normal',
    keywords: (rule.searchTerms ?? []).slice(0, 10),
    hours: rule.searchHours ?? 24,
    minEngagement: rule.minEngagement ?? 0,
  });
}

export class AutomationEngine {
  private runningPromise: Promise<AutomationRun> | null = null;
  private readonly customPipeline = new PublishPipeline();
  constructor(
    private readonly store: Store,
    private readonly agent: AutoAgent,
    private readonly archives: Archives,
    private readonly xBrowser?: AutoXBrowser,
    private readonly now: () => number = Date.now,
    private readonly getLibraryPlaylist?: () => string[],
  ) {}

  private resolveRuleMusic(music: MusicConfig): MusicConfig {
    if (music.mode === 'playlist_random') {
      const live = this.getLibraryPlaylist?.() ?? [];
      if (live.length) return { ...music, playlist: live };
    }
    return music;
  }

  /** 注册自定义发布管线中间件（如 AI 自动翻译、敏感词过滤、发布完成通知等） */
  use(middleware: PublishMiddleware) {
    this.customPipeline.use(middleware);
    return this;
  }

  getSearchProfile(): SavedSearchProfile {
    return resolveSearchProfile(this.store.getAutomationState().rule);
  }

  saveSearchProfile(raw: unknown): SavedSearchProfile {
    const parsed = savedSearchProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UserAction(parsed.error.issues.map(issue => issue.message).join('，'));
    }
    const profile = parsed.data;
    const current = this.store.getAutomationState().rule;
    this.store.saveAutomationConfig({
      ...current,
      xBrowser: profile.browserMode,
      searchTerms: profile.keywords,
      searchHours: profile.hours,
      minEngagement: profile.minEngagement,
      searchProfile: profile,
    });
    return profile;
  }

  status() {
    const state = this.store.getAutomationState();
    const searchProfile = resolveSearchProfile(state.rule);
    return {
      rule: { ...state.rule, searchProfile },
      searchProfile,
      running: Boolean(this.runningPromise),
      lastRunAt: state.lastRunAt,
      lastRunAtBeijing: state.lastRunAt ? beijing(state.lastRunAt) : null,
      nextRunAt: state.nextRunAt,
      nextRunAtBeijing: state.nextRunAt ? beijing(state.nextRunAt) : null,
      publishedCount: this.store.publishedCount(state.rule.account || undefined),
      publishedIds: this.store.publishedArchiveIds(state.rule.account || ''),
      totalPublishedCount: this.store.publishedCount(),
      runs: this.store.listAutomationRuns(20),
    };
  }

  saveConfig(raw: unknown) {
    const parsed = automationRuleSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UserAction(parsed.error.issues.map(issue => issue.message).join('，'));
    }
    const existingProfile = this.getSearchProfile();
    const incoming = parsed.data;
    const mergedProfile = incoming.searchProfile
      ? savedSearchProfileSchema.parse(incoming.searchProfile)
      : incoming.searchTerms.length
        ? savedSearchProfileSchema.parse({
          ...existingProfile,
          browserMode: incoming.xBrowser ?? existingProfile.browserMode,
          keywords: incoming.searchTerms.slice(0, 10),
          hours: incoming.searchHours ?? existingProfile.hours,
          minEngagement: incoming.minEngagement ?? existingProfile.minEngagement,
        })
        : existingProfile;
    const rule: AutomationRule = {
      ...incoming,
      xBrowser: mergedProfile.browserMode,
      searchTerms: mergedProfile.keywords,
      searchHours: mergedProfile.hours,
      minEngagement: mergedProfile.minEngagement,
      searchProfile: mergedProfile,
    };
    if (rule.enabled && !rule.account) {
      throw new UserAction('开启定时全自动前，请先选择目标抖音账号。');
    }
    if (rule.source === 'search_and_archive' && !mergedProfile.keywords.length) {
      throw new UserAction('选择「自动搜索 X 并归档」时，请先在「X 内容搜索」页保存至少一个搜索关键词。');
    }
    this.store.saveAutomationConfig(rule);
    return this.status();
  }

  async autoPublishArchive(
    archiveId: string,
    options: {
      account?: string;
      music?: MusicConfig;
      bilingual?: BilingualConfig;
      visibility?: AutomationRule['visibility'];
      scheduledAt?: string;
      mode?: 'auto' | 'local';
      checkpoint?: PublishCheckpoint;
    } = {},
  ) {
    const rule = this.store.getAutomationState().rule;
    const account = options.account?.trim() || rule.account;
    if (!account) throw new UserAction('请先选择目标抖音账号。');
    if (this.store.isArchivePublished(archiveId, account) || this.store.activeArchivePublication(archiveId, account)) {
      throw new UserAction('该归档已有发布任务，请先核实原任务。');
    }
    const bilingual = options.bilingual ?? rule.bilingual;
    const effectiveRule = {
      template: rule.template,
      music: this.resolveRuleMusic(options.music ?? rule.music),
      visibility: options.visibility ?? rule.visibility,
    };
    const job = await this.archives.draft(archiveId, async (item, images) => {
      const content = composeGalleryContent(item, images, effectiveRule);
      return this.agent.douyin_auto_publish({
        account,
        sourceArchiveId:archiveId,
        content,
        scheduledAt: options.scheduledAt,
        mode: options.mode ?? 'auto',
      }, options.checkpoint);
    }, bilingual);
    return recordPublication(job, () => this.store.markArchivePublished(
      archiveId, account, job.previewId, job.musicLabel ?? undefined,
    ));
  }

  run(trigger: 'manual' | 'schedule' = 'manual', options: { skipSearch?: boolean; checkpoint?: PublishCheckpoint } = {}): Promise<AutomationRun> {
    if (this.runningPromise) throw new UserAction('全自动流水线正在执行中，请稍候。');
    const task = this.executeRun(trigger, options).finally(() => {
      if (this.runningPromise === task) this.runningPromise = null;
    });
    this.runningPromise = task;
    return task;
  }

  async tick() {
    if (this.runningPromise) return;
    const state = this.store.getAutomationState();
    if (!state.rule.enabled || !state.rule.account) return;
    // 常用 Chrome 插件模式的抓取与定时触发由打开在常用 Chrome 中的工作台页面驱动
    if (state.rule.source === 'search_and_archive' && state.rule.xBrowser === 'normal') return;
    if (state.nextRunAt !== null && this.now() < state.nextRunAt) return;
    await this.run('schedule').catch(() => {});
  }

  private async executeRun(trigger: 'manual' | 'schedule', options: { skipSearch?: boolean; checkpoint?: PublishCheckpoint } = {}): Promise<AutomationRun> {
    const startedAt = this.now();
    const state = this.store.getAutomationState();
    const rule = state.rule;
    const items: AutomationItemLog[] = [];
    let status: AutomationRun['status'] = 'completed';
    let summary = '';

    try {
      if (!rule.account) throw new UserAction('请先在全自动配置中选择目标抖音账号。');

      if (rule.source === 'search_and_archive' && !options.skipSearch) {
        if (!this.xBrowser?.capture) throw new UserAction('专用 X 浏览器截图服务不可用。');
        const profile = resolveSearchProfile(rule);
        if (!profile.keywords.length) throw new UserAction('请先在「X 内容搜索」页保存至少一个关键词。');
        const found = await this.xBrowser.search({
          keywords: profile.keywords,
          hours: profile.hours,
          sort: profile.sort,
          minEngagement: profile.minEngagement,
          limit: 50,
          concurrency: profile.concurrency,
          ...(profile.language ? { language: profile.language } : {}),
          excludeKeywords: profile.excludeKeywords,
          ...(profile.fromAccount ? { fromAccount: profile.fromAccount } : {}),
          ...(profile.toAccount ? { toAccount: profile.toAccount } : {}),
          ...(profile.minLikes !== undefined ? { minLikes: profile.minLikes } : {}),
          ...(profile.minReposts !== undefined ? { minReposts: profile.minReposts } : {}),
          ...(profile.minReplies !== undefined ? { minReplies: profile.minReplies } : {}),
          ...(profile.media ? { media: profile.media } : {}),
          excludeReplies: profile.excludeReplies,
          excludeReposts: profile.excludeReposts,
          excludeLinks: profile.excludeLinks,
        });
        // 先对比去重，再只对未发布的新帖截取双语图
        const freshPosts = found.results.filter(post => !this.store.isArchivePublished(post.id, rule.account) && !this.store.activeArchivePublication(post.id, rule.account));
        let captured = 0;
        for (const post of freshPosts) {
          if (captured >= rule.maxPerRun) break;
          try {
            const archived = await this.archives.capture(post.url, () => this.xBrowser!.capture!(post.url));
            await this.archives.matches(archived.id, profile.keywords, post.snippet ?? '', post.searchKeywords ?? []);
            captured++;
          } catch {
            // 单条归档失败不阻断其它帖子
          }
        }
      }

      const list = await this.archives.list(false);
      const tagNeedle = rule.tagFilter.trim().toLowerCase();
      const candidates = list.filter(item => {
        if (!item.originals.length) return false;
        if (this.store.isArchivePublished(item.id, rule.account) || this.store.activeArchivePublication(item.id, rule.account)) return false;
        if (tagNeedle && !item.tags.some(tag => tag.toLowerCase().includes(tagNeedle))) return false;
        return true;
      }).slice(0, rule.maxPerRun);

      if (!candidates.length) {
        summary = '没有符合条件的未发布新素材。';
      } else {
        let succeeded = 0;
        let skipped = 0;
        let failed = 0;
        let scheduleIndex = 0;
        for (const candidate of candidates) {
          await options.checkpoint?.();
          const scheduledAt = rule.dispatchMode === 'staggered'
            ? isoBeijing(this.now() + (++scheduleIndex) * rule.staggerMinutes * 60_000)
            : undefined;
          try {
            const log = await this.archives.draft(candidate.id, async (archive, images) => {
              const ctx: PublishContext = {
                archive,
                rule,
                images,
                scheduledAt,
                state: {},
              };
              const eligibilityMw: PublishMiddleware = async (c, next) => {
                if (c.skipReason) return;
                const needChinese = c.rule.bilingual.imageMode !== 'original_only';
                const hasZhShot = Boolean(c.archive.translated?.length);
                const hasZhText = Boolean(c.archive.translation?.text?.trim());
                if (needChinese && !isChineseText(c.archive.language || '', c.archive.text || '') && !hasZhShot && !hasZhText) {
                  c.skipReason = '非中文帖子暂无中文译文与中文截图，已跳过（可用 MCP 工具 trend_archive_translate 由 AI 翻译或用插件双语重抓）。';
                  return;
                }
                await next();
              };
              const composeMw: PublishMiddleware = async (c, next) => {
                if (c.skipReason) return;
                const resolvedRule = { ...c.rule, music: this.resolveRuleMusic(c.rule.music) };
                c.content = c.content ?? composeGalleryContent(c.archive, c.images, resolvedRule);
                await next();
              };
              const publishMw: PublishMiddleware = async (c, next) => {
                if (c.skipReason || !c.content) return;
                const job = await this.agent.douyin_auto_publish({
                  account: c.rule.account,
                  sourceArchiveId:c.archive.id,
                  content: c.content,
                  scheduledAt: c.scheduledAt,
                  mode: c.rule.dispatchMode === 'staggered' && c.rule.staggerMinutes < 120 ? 'local' : 'auto',
                }, options.checkpoint);
                c.job = job;
                const recorded = recordPublication(job, () => this.store.markArchivePublished(
                  c.archive.id, c.rule.account, job.previewId, job.musicLabel ?? undefined,
                ));
                const workUrl = publicationWorkUrl(job) ?? undefined;
                c.workUrl = workUrl;
                if (publicationAccepted(job.state) && !recorded.recordError) {
                  c.log = {
                    archiveId: c.archive.id,
                    title: job.title,
                    status: job.state as 'queued' | 'scheduled' | 'submitted' | 'reviewing' | 'published',
                    jobId: job.previewId,
                    submissionId: job.submissionId ?? undefined,
                    workId: job.work?.id ?? undefined,
                    workUrl,
                    musicLabel: job.musicLabel ?? undefined,
                    imageCount: c.images.length,
                    message: job.scheduledAtBeijing ? `已排期 · ${job.scheduledAtBeijing}` : (job.receipt || '已自动提交'),
                  };
                } else {
                  c.log = {
                    archiveId: c.archive.id,
                    title: job.title,
                    status: job.state === 'unknown' ? 'unknown' : 'failed',
                    jobId: job.previewId,
                    submissionId: job.submissionId ?? undefined,
                    workId: job.work?.id ?? undefined,
                    workUrl,
                    musicLabel: job.musicLabel ?? undefined,
                    imageCount: c.images.length,
                    message: recorded.recordError || job.message || `任务状态：${job.state}`,
                  };
                }
                await next();
              };

              await this.customPipeline.run(ctx, [eligibilityMw, composeMw, publishMw]);
              if (ctx.skipReason) {
                return {
                  archiveId: archive.id,
                  title: candidate.excerpt || `@${candidate.author}`,
                  status: 'skipped' as const,
                  message: ctx.skipReason,
                };
              }
              return ctx.log ?? {
                archiveId: archive.id,
                title: candidate.excerpt || `@${candidate.author}`,
                status: 'skipped' as const,
                message: '管线未产生发布结果。',
              };
            }, rule.bilingual);

            if (log.status === 'skipped') skipped++;
            else if (log.status === 'failed' || log.status === 'unknown') failed++;
            else succeeded++;
            items.push(log);
          } catch (error) {
            failed++;
            items.push({
              archiveId: candidate.id,
              title: truncateUtf16((candidate.excerpt || `@${candidate.author}`).split(/\r?\n/u)[0] ?? '', 30),
              status: 'failed',
              message: error instanceof UserAction ? error.message : (error instanceof Error ? error.message.slice(0, 180) : '自动发布执行失败。'),
            });
          }
        }
        status = failed === 0 ? 'completed' : succeeded > 0 ? 'partial' : 'failed';
        summary = `本次处理 ${candidates.length} 条：成功 ${succeeded} 条，跳过 ${skipped} 条，失败 ${failed} 条。`;
      }
    } catch (error) {
      status = 'failed';
      summary = error instanceof UserAction ? error.message : '全自动流水线执行失败。';
    }

    const finishedAt = this.now();
    const nextRunAt = rule.enabled ? finishedAt + rule.intervalMinutes * 60_000 : null;
    this.store.markAutomationSchedule(finishedAt, nextRunAt);
    const run: AutomationRun = {
      id: randomUUID(),
      trigger,
      startedAt,
      finishedAt,
      status,
      summary,
      items,
    };
    this.store.recordAutomationRun(run);
    return run;
  }
}
