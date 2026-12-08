import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import type { BrowserContext, Locator, Page } from 'playwright';
import { beijing, HOME, MANAGE, UserAction, VerificationRequired } from './model.js';
import type { Content, Kind, ScheduleChange, Work } from './model.js';
import { MusicSelector } from './browser/music.js';
import type { HistoryMusicList } from './browser/music.js';
import { douyinCaption } from './douyin-caption.js';
import type { CommentWork, DouyinComment } from './comment-replies.js';
import { commentPath, openUnrepliedComments, readCommentCandidates, readCommentWorks, readRecentCommentVideos, sendCommentOnPage } from './browser/comments.js';

const execFileAsync = promisify(execFile);

const editors = {
  video: { labels: /^(发布视频|上传视频)$/, path: '/creator-micro/content/post/video' },
  gallery: { labels: /^(发布图文|上传图文)$/, path: '/creator-micro/content/upload?type=image' },
  article: { labels: /^(发布文章|长文发布|发布长文)$/, path: null },
};
const limits = { selector: 8_000, upload: 180_000 };
class ScheduleUnavailable extends UserAction {}
const visibilityLabels = {
  public: /^(公开|所有人可见)$/,
  friends: /^(好友可见|互关好友可见)$/,
  private: /^(仅自己可见|仅自己|私密)$/,
};
const submitLabels = /^(发布|立即发布|定时发布|确认发布|确认定时发布)$/;
const scheduleText = /(?:预计发布|定时发布|发布时间|定时时间|计划发布)[^\d]{0,12}(20\d\d)[年/.-](\d{1,2})[月/.-](\d{1,2})日?\s*(\d{1,2}):(\d{2})/;

export type Prepared = { supported: boolean; visibilityLabel: string; musicLabel?: string; formSummary: string; reason?: string };
export interface BrowserAdapter {
  open(account: string, reset?: boolean): Promise<void>;
  identity(account: string): Promise<string>;
  prepare(account: string, identity: string, content: Content, scheduledAt: number | null): Promise<Prepared>;
  submit(account: string, identity: string, content: Content, scheduledAt: number | null, visibility: string,
    beforeClick: () => void, checkpoint?: () => Promise<void>): Promise<string | undefined>;
  verificationRequired?(account: string): Promise<boolean>;
  works(account: string, identity: string, page?: number, kind?: Kind): Promise<Work[]>;
  historyMusics?(account: string, forceRefresh?: boolean): Promise<HistoryMusicList>;
  favoriteMusics?(account: string, forceRefresh?: boolean): Promise<HistoryMusicList>;
  commentWorks?(account: string, identity: string): Promise<CommentWork[]>;
  recentCommentVideos?(account: string, identity: string, limit: number): Promise<CommentWork[]>;
  commentCandidates?(account: string, identity: string, work: CommentWork): Promise<DouyinComment[]>;
  sendCommentReply?(account: string, identity: string, work: CommentWork, comment: DouyinComment,
    reply: string, ready: () => Promise<void>, claim: () => boolean): Promise<boolean>;
  change(account: string, identity: string, target: Work, action: ScheduleChange['action'],
    beforeClick: () => void): Promise<string | undefined>;
}

export function platformTime(value: string): number | null {
  const match = scheduleText.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) - 8, Number(minute));
  return Number.isFinite(utc) ? utc : null;
}
function workStatus(value: string): Work['status'] {
  if (/审核不通过|发布失败|审核失败|未通过审核/.test(value)) return 'failed';
  if (/审核中|待审核|审核进行中/.test(value)) return 'reviewing';
  if (/定时发布|待发布|已排期|预计发布/.test(value)) return 'scheduled';
  if (/已发布|发布成功|已公开|仅自己可见|好友可见/.test(value)) return 'published';
  return 'unknown';
}
function normalized(value: string) { return value.trim().replace(/[\s\u200b]+/gu, ' '); }

async function unique(candidates: Locator[]) {
  for (const locator of candidates) {
    const visible = locator.filter({ visible: true });
    if (await visible.count() === 1) return visible;
  }
  return null;
}
async function hasVerification(page: Page) {
  const controls = page.locator('input[autocomplete="one-time-code"], input[placeholder*="验证码"], iframe[src*="captcha" i], iframe[title*="验证码"]')
    .or(page.getByText(/^(请输入(短信)?验证码|请完成安全验证|请完成下方验证|请完成验证|拖动滑块完成验证|获取短信验证码|发送验证码)$/u, { exact: true }));
  return await controls.filter({ visible: true }).count() > 0;
}
async function requireVerified(page: Page) {
  if (await hasVerification(page)) throw new VerificationRequired();
}
async function waitFor(candidates: Locator[], label: string, ms: number = limits.selector) {
  const until = Date.now() + ms;
  const page = candidates[0]?.page();
  do {
    if (page) await requireVerified(page);
    const locator = await unique(candidates);
    if (locator) return locator;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < until);
  throw new UserAction(`无法唯一识别页面上的「${label}」。请在 Chrome 中检查当前页面。`);
}
function controls(page: Page | Locator, name: RegExp) {
  return [page.getByRole('button', {name}), page.getByRole('link', {name}),
    page.getByRole('tab', {name}), page.getByRole('radio', {name})];
}
function field(page: Page | Locator, name: RegExp) {
  return [page.getByRole('textbox', {name}), page.getByPlaceholder(name), page.getByLabel(name)];
}
async function readField(locator: Locator) {
  const value = await locator.evaluate(element =>
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element.value : (element as HTMLElement).innerText);
  return normalized(value);
}
function compactText(value: string) { return value.replace(/[\s\u200b-\u200d\ufeff]+/gu, ''); }
async function fill(locator: Locator, value: string) {
  const expected = normalized(value);
  await locator.fill(value);
  let actual = await readField(locator);
  if (actual !== expected && compactText(actual) !== compactText(expected)) {
    const editable = await locator.evaluate(element => element instanceof HTMLElement && element.isContentEditable).catch(() => false);
    if (editable) {
      await locator.click();
      await locator.press('ControlOrMeta+A');
      await locator.press('Backspace');
      await locator.page().keyboard.insertText(value);
      await locator.page().waitForTimeout(150);
      actual = await readField(locator);
    }
  }
  if (actual !== expected && compactText(actual) !== compactText(expected)) {
    throw new UserAction(`页面未完整保留填写内容（写入 ${expected.length} 字，页面保留 ${actual.length} 字），请检查字段长度或格式。`);
  }
}
async function pressOption(page: Page | Locator, label: RegExp, name: string) {
  const option = await waitFor([...controls(page, label), page.getByText(label)], name);
  await option.click();
}
async function optionalInput(scope: Page | Locator, accept: RegExp, allowEmpty = false) {
  const matches: Locator[] = [];
  const files = scope.locator('input[type=file]');
  for (let i = 0; i < await files.count(); i++) {
    const element = files.nth(i);
    if (accept.test(await element.getAttribute('accept') ?? '') ||
        (allowEmpty && !(await element.getAttribute('accept')))) matches.push(element);
  }
  return matches.length === 1 ? matches[0] : undefined;
}
async function upload(page: Page, paths: string[], type: 'video' | 'photo', useChooser?: RegExp) {
  const accept = type === 'video' ? /video|\.mp4|\.mov/i : /image|\.jpg|\.png/i;
  if (useChooser) {
    const button = await waitFor([...controls(page, useChooser), page.getByText(useChooser)], '上传图片');
    const chooser = page.waitForEvent('filechooser', {timeout: 3500});
    const [result] = await Promise.allSettled([chooser, button.click()]);
    if (result.status === 'fulfilled') {
      if (paths.length > 1 && !result.value.isMultiple()) throw new UserAction('此入口一次只能选择一张图片。');
      await result.value.setFiles(paths);
      return;
    }
    const dialog = await unique([page.getByRole('dialog')]);
    const surfaced = dialog && await optionalInput(dialog, accept, true);
    if (surfaced) {
      await surfaced.setInputFiles(paths);
      return;
    }
    const inner = dialog && await unique(controls(dialog, /^(本地上传|上传图片|选择图片|上传封面)$/));
    if (inner) {
      const [picker] = await Promise.all([page.waitForEvent('filechooser', {timeout: limits.selector}), inner.click()]);
      await picker.setFiles(paths);
      return;
    }
    throw new UserAction('无法识别图片上传控件，请在 Chrome 中检查。');
  }
  const until = Date.now() + limits.selector;
  do {
    const input = await optionalInput(page, accept);
    if (input) {
      if (paths.length > 1 && await input.getAttribute('multiple') === null) {
        throw new UserAction('当前页面的素材入口只接受单文件。');
      }
      await input.setInputFiles(paths);
      return;
    }
    await page.waitForTimeout(200);
  } while (Date.now() < until);
  throw new UserAction('无法识别素材上传入口，请在 Chrome 中检查。');
}

type Session = { context: BrowserContext; page: Page; headless: boolean };
type WorkEntry = { data: Work; row: Locator };

export class DouyinBrowser implements BrowserAdapter {
  private readonly sessions = new Map<string, Session>();
  private readonly musicSelector = new MusicSelector();
  private closing = false;
  constructor(private readonly root: string, private readonly options: {
    base?: string; headless?: boolean; channel?: string;
  } = {}) {}

  private get origin() { return this.options.base ?? HOME; }
  private get manage() { return new URL(new URL(MANAGE).pathname, this.origin).href; }
  private assertOrigin(page: Page) {
    if (new URL(page.url()).origin !== new URL(this.origin).origin) {
      throw new UserAction('浏览器已离开创作者中心，请在专用窗口完成登录或验证。');
    }
  }
  async verificationRequired(account: string) {
    const page = this.sessions.get(account)?.page;
    return Boolean(page && !page.isClosed() && await hasVerification(page));
  }

  private async navigate(page: Page, url: string) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await requireVerified(page);
    this.assertOrigin(page);
  }
  private async session(account: string, background = true) {
    if (this.closing) throw new UserAction('本机浏览器服务正在退出。');
    const wantHeadless = this.options.headless ?? background;
    const existing = this.sessions.get(account);
    if (existing && !existing.page.isClosed()) {
      // 用户已手动打开可视窗口时，后台任务直接复用该可视窗口，避免强行关窗导致“打不开/闪退”
      if (existing.headless === wantHeadless || (wantHeadless && !existing.headless && this.options.headless !== true)) {
        return existing;
      }
    }
    if (existing) await existing.context.close().catch(() => {});
    const profileDir = join(this.root, 'profiles', account);
    const context = await chromium.launchPersistentContext(profileDir, {
      channel: this.options.channel ?? 'chrome', headless: wantHeadless,
      locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
    });
    if (this.closing) {
      await context.close();
      throw new UserAction('本机浏览器服务正在退出。');
    }
    context.setDefaultTimeout(limits.selector);
    const page = context.pages()[0] ?? await context.newPage();
    const session = { context, page, headless: wantHeadless };
    this.sessions.set(account, session);
    context.once('close', () => {
      if (this.sessions.get(account) === session) this.sessions.delete(account);
    });
    return session;
  }
  private async focusMacWindow(account: string) {
    if (process.platform !== 'darwin' || this.options.headless) return;
    const marker = `--user-data-dir=${join(this.root, 'profiles', account)}`;
    try {
      const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'pid=,command='], { timeout: 2000 });
      const line = stdout.split('\n').find(l => l.includes(marker) && !l.includes('--type='));
      const pid = line ? Number(line.trim().split(/\s+/u)[0]) : NaN;
      if (!Number.isInteger(pid) || pid <= 0) return;
      await execFileAsync('osascript', [
        '-e',
        `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
      ], { timeout: 2000 }).catch(() => {});
    } catch {
      // ignore if macOS Automation permission is not granted
    }
  }
  async open(account: string, reset = false) {
    const previousUrl = this.sessions.get(account)?.page.url();
    const { context, page } = await this.session(account, false);
    if (reset || page.url() === 'about:blank') {
      const canRestore = !reset && previousUrl && new URL(previousUrl).origin === new URL(this.origin).origin;
      await this.navigate(page, canRestore ? previousUrl : this.origin).catch(error => {
        if (!(error instanceof VerificationRequired)) throw error;
      });
    }
    try {
      const cdp = await context.newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await cdp.detach().catch(() => {});
    } catch {
      // ignore CDP window-state errors on headless/non-chrome targets
    }
    await page.bringToFront();
    await this.focusMacWindow(account);
  }
  async historyMusics(account: string, forceRefresh = true): Promise<HistoryMusicList> {
    const { page } = await this.session(account, true);
    return this.musicSelector.fetchHistoryMusics(account, page, forceRefresh);
  }
  async favoriteMusics(account: string, forceRefresh = true): Promise<HistoryMusicList> {
    const { page } = await this.session(account, true);
    return this.musicSelector.fetchFavoriteMusics(account, page, forceRefresh);
  }
  async close() {
    this.closing = true;
    await Promise.allSettled([...this.sessions.values()].map(({ context }) => context.close()));
  }

  async identity(account: string) {
    const { context, page } = await this.session(account,this.sessions.get(account)?.headless ?? true);
    if (page.url() === 'about:blank') await this.navigate(page, this.origin);
    const probe = await context.newPage();
    try {
      await this.navigate(probe, this.origin);
      const label = /^(?:抖音号|Douyin ID)\s*[:：]\s*[@\w.-]+$/i;
      const selectors = [probe.locator('[data-douyin-account-id]'), probe.getByText(label)];
      let expanded = false;
      const end = Date.now() + 7_000;
      do {
        await requireVerified(probe);
        const accountId = await unique(selectors);
        if (accountId) {
          const attribute = await accountId.getAttribute('data-douyin-account-id');
          const value = attribute ?? (await accountId.innerText()).split(/[:：]/).at(-1)?.trim();
          if (value && /^[\w.-]+$/.test(value.replace(/^@/, ''))) return value.replace(/^@/, '');
        }
        if (!expanded) {
          const trigger = await unique(controls(probe, /^(账号信息|个人信息|个人中心|当前账号)$/));
          if (trigger) { await trigger.click(); expanded = true; }
        }
        await probe.waitForTimeout(250);
      } while (Date.now() < end);
      throw new UserAction('无法从创作者中心读到抖音号，请完成扫码或验证，并确认页面能显示稳定的账号标识。');
    } finally {
      await probe.close().catch(() => {});
    }
  }
  private async verify(account: string, identity: string) {
    await this.session(account);
    if (await this.identity(account) !== identity) throw new UserAction(`当前浏览器登录的账号与已绑定抖音号 ${identity} 不符。`);
  }
  private async commentPage(account: string, identity: string) {
    await this.verify(account, identity);
    const { page } = await this.session(account);
    await this.navigate(page, new URL(commentPath, this.origin).href);
    return page;
  }
  private async inComments<T>(account: string, identity: string, run: (page: Page) => Promise<T>) {
    const page = await this.commentPage(account, identity);
    try { return await run(page); }
    catch (error) {
      await requireVerified(page);
      throw error;
    }
  }
  commentWorks(account: string, identity: string) {
    return this.inComments(account, identity, readCommentWorks);
  }
  async recentCommentVideos(account: string, identity: string, limit: number) {
    await this.verify(account, identity);
    const { page } = await this.session(account);
    try {
      return await readRecentCommentVideos(page, limit, () => this.navigate(page, new URL(commentPath, this.origin).href));
    } catch (error) {
      await requireVerified(page);
      throw error;
    }
  }
  commentCandidates(account: string, identity: string, work: CommentWork) {
    return this.inComments(account, identity, async page =>
      readCommentCandidates(await openUnrepliedComments(page, work), work));
  }
  sendCommentReply(account: string, identity: string, work: CommentWork, comment: DouyinComment, reply: string,
    ready: () => Promise<void>, claim: () => boolean) {
    return this.inComments(account, identity, async page => {
      const panel = await openUnrepliedComments(page, work);
      const check = async () => { this.assertOrigin(page); await requireVerified(page); };
      return sendCommentOnPage(panel, work, comment, reply, check, ready, claim);
    });
  }
  private async openEditor(page: Page, kind: Kind) {
    await this.navigate(page, this.origin);
    const entry = editors[kind];
    const candidates = [...controls(page, entry.labels), page.getByText(entry.labels)];
    const link = await waitFor(candidates, '发布入口', 4500).catch(() => null);
    if (link) {
      const href = await link.getAttribute('href');
      const target = href ? new URL(href, this.origin) : null;
      if (target?.origin === new URL(this.origin).origin) await this.navigate(page, target.href);
      else {
        try {
          await link.click();
        } catch (clickErr) {
          if (entry.path) await this.navigate(page, new URL(entry.path, this.origin).href);
          else throw clickErr;
        }
      }
    }
    else if (entry.path) await this.navigate(page, new URL(entry.path, this.origin).href);
    else throw new UserAction('当前账号页面没有可识别的「发布文章」入口。');
    this.assertOrigin(page);
    if (kind === 'article' && !new URL(page.url()).pathname.endsWith('/post/article')) {
      const startLabel = /^(我要发文|写文章|开始创作)$/;
      const start = await waitFor([...controls(page, startLabel), page.getByText(startLabel),
        ...field(page, /^(?:请输入)?(?:文章|作品)标题/)], '我要发文');
      if (!await start.evaluate(element => element.matches('input, textarea, [contenteditable=true]'))) await start.click();
      this.assertOrigin(page);
    }
    if (kind === 'gallery' && !(await optionalInput(page, /image|\.jpg|\.png/i))) {
      const tab = await unique([...controls(page, /^(发布图文|上传图文|图文)$/), page.getByText(/^(发布图文|上传图文|图文)$/)]);
      if (tab) await tab.click();
    }
  }
  private async setVisibility(page: Page, value: Content['visibility']) {
    if (value !== 'platform_default') await pressOption(page, visibilityLabels[value], '可见范围');
    const groups = page.getByRole('radiogroup', {name: /可见|权限/});
    const selected = await unique([
      groups.locator('input:checked').locator('xpath=ancestor::label[1]'),
      groups.locator('[role=radio][aria-checked=true]'),
      page.locator('[role=radio][aria-checked=true]').filter({hasText: /^(公开|所有人可见|好友可见|互关好友可见|仅自己可见|仅自己|私密)$/}),
      page.locator('label').filter({has: page.locator('input[type=radio]:checked')})
        .filter({hasText: /^(公开|所有人可见|好友可见|互关好友可见|仅自己可见|仅自己|私密)$/}),
      page.locator('[aria-selected=true], [data-state=checked]').filter({hasText: /^(公开|所有人可见|好友可见|互关好友可见|仅自己可见|仅自己|私密)$/}),
    ]);
    const label = selected ? normalized(await selected.innerText()) : '';
    if (value !== 'platform_default' && !visibilityLabels[value].test(label)) {
      throw new UserAction('无法核验所选可见范围，请在 Chrome 检查。');
    }
    return label || '页面默认（当前未显示可见范围）';
  }
  private async setSchedule(page: Page | Locator, scheduledAt: number) {
    const toggle = await unique([
      page.getByRole('radio', {name: /^定时发布$/}), page.getByText(/^定时发布$/, {exact: true})
        .and(page.locator('label, [role=radio], [role=tab]')),
    ]);
    if (toggle) await toggle.click();
    const full = beijing(scheduledAt);
    const [date, time] = full.split(' ') as [string, string];
    const combined = await unique([page.locator('input[type=datetime-local]'),
      ...field(page, /^(选择发布时间|请输入发布时间|请选择发布时间|定时发布时间)$/)]);
    const dateField = await unique([page.locator('input[type=date]'), ...field(page, /^(选择日期|请选择日期|选择发布日期)$/)]);
    const timeField = await unique([page.locator('input[type=time]'), ...field(page, /^(选择时间|请选择时间|选择发布时刻)$/)]);
    if (combined) {
      await this.fillSchedule(page, combined, await combined.getAttribute('type') === 'datetime-local'
        ? `${date}T${time}` : full, date, time);
    } else if (dateField && timeField) {
      await this.fillSchedule(page, dateField, date, date, time);
      await this.fillSchedule(page, timeField, time, date, time);
    } else if (!toggle) {
      const button = await unique(controls(page, /^(设置定时发布|定时发布)$/));
      if (!button) return false;
      // A submit button may share the same label. Leave an ambiguous page for handoff.
      throw new UserAction('检测到定时发布控件，但无法区分排期设置和提交按钮。');
    } else {
      throw new UserAction('定时选项已显示，但无法识别时间控件。请在浏览器操作，或重新预览并选择本机排期。');
    }
    const invalid = await unique([page.getByText(/^(请选择有效的发布时间|发布时间不在允许范围内|请选择正确的发布时间)$/)]);
    return !invalid;
  }
  private async fillSchedule(scope: Page | Locator, input: Locator, value: string, date: string, time: string) {
    if (!(await input.getAttribute('readonly'))) {
      await input.fill(value);
      await input.press('Tab');
      const valid = await input.evaluate(element => (element as HTMLInputElement).checkValidity());
      if (!valid) throw new ScheduleUnavailable('所选发布时间超出抖音页面允许的范围。');
      if (await readField(input) !== normalized(value)) throw new UserAction('抖音页面未保留所选发布时间。');
      return;
    }
    await input.click();
    const [year, month, day] = date.split('-').map(Number);
    const dateChoice = new RegExp(`^(?:${date}|${year}年0?${month}月0?${day}日)$`);
    if (value.includes(date)) {
      const dateButton = await waitFor([scope.getByRole('button', {name: dateChoice}), scope.getByRole('gridcell', {name: dateChoice}),
        scope.locator(`[title="${date}"],[data-date="${date}"]`)], '排期日期');
      await dateButton.click();
    }
    if (value.includes(time)) {
      const timeChoice = new RegExp(`^${time}$`);
      const timeButton = await waitFor([scope.getByRole('option', {name: timeChoice}), ...controls(scope, timeChoice)], '排期时间');
      await timeButton.click();
    }
    const actual = await readField(input);
    if (actual.replace('T', ' ') !== value.replace('T', ' ')) {
      throw new UserAction('日期控件尚未显示所选时间，请在 Chrome 中检查。');
    }
  }

  async prepare(account: string, identity: string, content: Content, scheduledAt: number | null): Promise<Prepared> {
    await this.verify(account, identity);
    const { page } = await this.session(account);
    await this.openEditor(page, content.kind);
    const titleFields = field(page, /^(请输入(?:作品|文章|视频|图文)?标题|添加(?:作品|文章|视频|图文)?标题|(?:作品|文章|视频|图文)?标题).*$/);
    const descriptionFields = field(page, /^(?:请输入|添加|填写)?(?:作品|图文|视频)?(?:描述|简介).*$/);
    let formSummary = '';
    if (content.kind === 'article') {
      await fill(await waitFor(titleFields, '文章标题'), content.title);
      if (content.summary) await fill(await waitFor(field(page, /摘要|文章简介/), '文章摘要'), content.summary);
      const body = await waitFor([...field(page, /正文|输入正文|文章内容/),
        page.locator('.ProseMirror[contenteditable=true], .tiptap[contenteditable=true], [data-placeholder*="正文"][contenteditable=true]')], '文章正文');
      await fill(body, content.body);
      await this.addTopics(page, content.topics);
      for (const image of content.images) {
        await body.press('ControlOrMeta+End');
        await upload(page, [image], 'photo', /^(插入图片|添加图片|上传图片|图片)$/);
        await this.finishMediaDialog(page);
      }
      formSummary = content.title;
    } else {
      await upload(page, content.kind === 'video' ? [content.video] : content.images, content.kind === 'video' ? 'video' : 'photo');
      const bodyCandidates = [
        ...descriptionFields,
        page.locator('.zone-container[contenteditable=true], .public-DraftEditor-content[contenteditable=true], [data-placeholder*="描述"][contenteditable=true], [data-placeholder*="简介"][contenteditable=true]'),
      ];
      const desc = await waitFor(bodyCandidates, '作品文案', Math.min(limits.upload, 25_000))
        .catch(() => waitFor(titleFields, '作品文案', limits.selector));
      const titleField = await unique(titleFields);
      const separate = titleField && await titleField.evaluate((el, other) => el !== other, await desc.elementHandle());
      if (titleField && separate) await fill(titleField, content.title);
      const description = douyinCaption(content.description ?? '');
      formSummary = separate ? content.title : [content.title, description].filter(Boolean).join('\n');
      const caption = separate ? description : formSummary;
      if (caption) {
        const usesAceLines = await desc.evaluate(element =>
          element instanceof HTMLElement && element.isContentEditable
          && element.matches('.zone-container, .editor-kit-container'));
        // 抖音网页会在提交时把此编辑器的后续段落编码成「换行 + *」。
        const editorText = usesAceLines ? caption.replace(/\n+/gu, '\u3000') : caption;
        await fill(desc, editorText);
      }
      await this.addTopics(page, content.topics, desc);
    }
    if (content.kind !== 'gallery' && content.cover) {
      await upload(page, [content.cover], 'photo', /^(上传封面|更换封面|编辑封面|设置封面|选择封面|添加封面|添加头图)$/);
      await this.finishMediaDialog(page);
    }
    const musicLabel = content.kind === 'gallery' && content.music && content.music.mode !== 'none'
      ? await this.musicSelector.select(page, content.music, account)
      : undefined;
    const visibilityLabel = await this.setVisibility(page, content.visibility);
    const supported = scheduledAt === null || await this.setSchedule(page, scheduledAt).catch(error => {
      if (error instanceof ScheduleUnavailable) return false;
      throw error;
    });
    if (scheduledAt === null) {
      const selected = await unique([page.getByRole('radio', {name: /^定时发布$/, checked: true}),
        page.locator('label').filter({has: page.locator('input:checked')}).filter({hasText: /^定时发布$/})]);
      if (selected) await pressOption(page, /^(立即发布|立即)$/, '立即发布');
    }
    await requireVerified(page);
    this.assertOrigin(page);
    return { supported, visibilityLabel, ...(musicLabel ? { musicLabel } : {}), formSummary: normalized(formSummary), ...(!supported && {reason: '该页面未提供可用的原生定时入口或该时间不受支持。'}) };
  }
  private async finishMediaDialog(page: Page) {
    const dialog = await unique([page.getByRole('dialog')]);
    if (!dialog) return;
    const apply = await unique(controls(dialog, /^(确定|完成|使用|保存|确认)$/));
    if (apply) await apply.click();
  }
  private async addTopics(page: Page, topics: string[], caption?: Locator) {
    for (const topic of topics) {
      if (caption) {
        await caption.press('ControlOrMeta+End');
        await page.keyboard.insertText(` #${topic}`);
      } else {
        const picker = await waitFor([...controls(page, /^(添加话题|话题)$/), ...field(page, /话题/)], '添加话题');
        await picker.click();
        const search = await unique(field(page, /搜索话题|输入话题|添加话题/));
        if (search) await search.fill(topic);
        else await page.keyboard.insertText(topic);
      }
      const optionName = new RegExp(`^#?${topic.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&')}$`);
      const option = await waitFor([page.getByRole('option', {name: optionName}),
        page.getByRole('listbox').getByText(optionName), page.getByRole('menu').getByText(optionName),
        page.locator('[class*="suggest"], [class*="recommend"]').getByText(optionName)], `话题 #${topic}`);
      await option.click();
    }
  }
  async submit(account: string, identity: string, content: Content, scheduledAt: number | null,
    visibility: string, beforeClick: () => void, checkpoint?: () => Promise<void>) {
    const prepared = await this.prepare(account, identity, content, scheduledAt);
    if (!prepared.supported || prepared.visibilityLabel !== visibility) {
      throw new UserAction('发布设置和已确认的预览不一致，请重新预览。');
    }
    const { page } = await this.session(account);
    const submit = await waitFor([
      page.getByRole('button', {name: scheduledAt === null ? /^(发布|立即发布|确认发布)$/ : submitLabels}),
    ], '发布按钮', limits.upload);
    await checkpoint?.();
    await this.verify(account, identity);
    await requireVerified(page);
    this.assertOrigin(page);
    if (await submit.isDisabled()) throw new UserAction('抖音尚未允许提交，请检查上传进度与页面提示。');
    beforeClick();
    await submit.click();
    await requireVerified(page);
    const dialog = await unique([page.getByRole('dialog')]);
    if (dialog) {
      const confirm = await unique([dialog.getByRole('button', {name: /^(确认发布|确认定时发布)$/})]);
      if (confirm) await confirm.click();
    }
    const receipt = await this.receipt(page, /^(发布成功|提交成功|定时发布设置成功|已提交审核)$/);
    await requireVerified(page);
    return receipt;
  }

  private async receipt(page: Page, expected: RegExp) {
    const result = await waitFor([page.getByRole('status').getByText(expected), page.getByText(expected)], '平台回执', 2500)
      .catch(() => null);
    return result ? normalized(await result.innerText()) : undefined;
  }
  private async entries(page: Page, kind?: Kind): Promise<WorkEntry[]> {
    const table = page.getByRole('row').filter({hasNot: page.getByRole('columnheader')});
    const cards = page.locator('[data-work-id], [data-item-id], [class^="creator-work-card-"], [class*=" creator-work-card-"], [class^="work-card-"], [class^="video-card-"], [class^="works-item-"], [class^="work-item-"], [class^="video-item-"]');
    const candidates = table.or(cards).filter({visible: true});
    const rows: WorkEntry[] = [];
    const seen = new Set<string>();
    for (const row of await candidates.all()) {
      const titleField = await unique([row.locator('[data-work-title], [class*="creator-work-card__title-"]'), row.getByRole('heading'),
        row.locator('[class*="title"], [class*="desc"]'), row.getByRole('cell').nth(0)]);
      if (!titleField) continue;
      const title = normalized(await titleField.getAttribute('title') ?? await titleField.innerText());
      if (!title) continue;
      const linkEl = await unique([row.locator('a[href*="/video/"], a[href*="/note/"], a[href*="/article/"]')]);
      const href = linkEl && await linkEl.getAttribute('href');
      const url = href ? new URL(href, this.origin) : null;
      const link = url && url.protocol === 'https:' && /(^|\.)douyin\.com$/.test(url.hostname) ? url.href : null;
      const idText = await row.getAttribute('data-work-id') ?? await row.getAttribute('data-item-id') ??
        url?.pathname.match(/\/(?:video|note|article)\/(\d+)/)?.[1] ??
        await row.locator('a[href*="item_id="], a[href*="aweme_id="]').first().getAttribute('href', { timeout: 200 })
          .then(href => href?.match(/[?&](?:item_id|aweme_id)=(\d+)/)?.[1]).catch(() => undefined);
      const id = idText && /^\d{5,30}$/.test(idText) ? idText : null;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const stateElement = await unique([row.locator('[data-work-status]'), row.locator('[class*="status"], [class*="audit"]')]);
      const liveLabels = await unique([row.locator('[class*="creator-work-card__labels-"]')]);
      const livePublishTime = await unique([row.locator('[class*="creator-work-card__publish-"]')]);
      const timeElement = await unique([row.locator('[data-work-schedule], [class*="schedule"], time')]);
      const rowText = await row.innerText();
      const lines = rowText.split('\n').map(normalized);
      const statusText = (stateElement ? normalized(await stateElement.innerText()) : '') ||
        lines.find(line => /^(?:已发布|发布成功|审核中|待审核|已排期|待发布|定时发布(?:中)?|审核不通过|发布失败)$/.test(line)) ||
        (liveLabels ? normalized(await liveLabels.innerText()) : '');
      const rawSchedule = timeElement ? normalized(await timeElement.innerText())
        : lines.find(line => scheduleText.test(line)) ?? null;
      const scheduledAt = rawSchedule ? platformTime(rawSchedule) ?? (workStatus(statusText) === 'scheduled' ? platformTime(`定时发布 ${rawSchedule}`) : null) : null;
      const publishText = livePublishTime ? normalized(await livePublishTime.innerText()) : '';
      const publishedAt = publishText ? platformTime(`发布时间 ${publishText}`) : null;
      const status = workStatus(statusText || (scheduledAt ? '定时发布' : ''));
      const inferredPublished = status === 'unknown' && !statusText && publishedAt !== null && publishedAt <= Date.now();
      rows.push({ row, data: { id, title, link, status: inferredPublished ? 'published' : status,
        platformStatus: statusText || (inferredPublished ? `已显示发布时间 ${publishText}` : '页面未标明'),
        scheduledAt, rawSchedule, kind } });
    }
    return rows;
  }
  private async identifyWork(page: Page, entry: WorkEntry) {
    if (entry.data.id) return;
    const cover = await unique([entry.row.getByRole('button', {name: /^预览作品$/})]);
    if (!cover) return;
    const opened = page.waitForEvent('popup', {timeout: 3000});
    const [result] = await Promise.allSettled([opened, cover.click({timeout: 2500})]);
    if (result.status !== 'fulfilled') return;
    const popup = result.value;
    const publicWork = (url: URL) => url.protocol === 'https:' && /(^|\.)douyin\.com$/.test(url.hostname) &&
      /^\d{5,30}$/.test(url.searchParams.get('modal_id') ?? '');
    try {
      await popup.waitForURL(publicWork, {waitUntil: 'commit', timeout: 3500});
      const url = new URL(popup.url());
      const id = url.searchParams.get('modal_id');
      if (!id) return;
      entry.data.id = id;
      const kind = entry.data.kind || (/^\d+张$/.test(normalized(await cover.innerText())) ? 'gallery' : undefined);
      const path = kind === 'video' ? 'video' : kind === 'gallery' ? 'note' : null;
      entry.data.link = path ? new URL(`/${path}/${id}`, 'https://www.douyin.com/').href : url.href;
    } catch {
      // The preview URL may be unavailable for an unpublished work.
    } finally {
      await popup.close().catch(() => {});
    }
  }
  private async loadEntries(page: Page, identity: string, account: string, pageNumber = 1, kind?: Kind) {
    await this.verify(account, identity);
    await this.navigate(page, this.manage);
    if (kind) {
      const label = kind === 'article' ? /^(文章|长文章|长文|文章管理)$/ : kind === 'gallery' ? /^(图文|图文管理)$/ : /^(视频|视频管理)$/;
      const tab = await unique(controls(page, label));
      if (tab) await tab.click();
    }
    const empty = /^(暂无作品|暂无数据|暂无内容|还没有发布作品|你还没有发布过作品)$/;
    for (let p = 1; p <= pageNumber; p++) {
      const end = Date.now() + 8000;
      let rows: WorkEntry[] = [];
      do {
        rows = await this.entries(page, kind);
        if (rows.length || await page.getByText(empty).filter({visible:true}).count()) break;
        await page.waitForTimeout(200);
      } while (Date.now() < end);
      if (!rows.length && !(await page.getByText(empty).filter({visible:true}).count())) {
        throw new UserAction('无法读取作品列表，请检查账号登录及创作者中心页面。');
      }
      if (p === pageNumber) {
        for (const row of rows) await this.identifyWork(page, row);
        return rows;
      }
      const next = await unique(controls(page, /^(下一页|Next)$/i));
      if (!next || await next.isDisabled()) return [];
      const prior = rows.map(entry => entry.data.id ?? entry.data.title).join('|');
      await next.click();
      const deadline = Date.now() + limits.selector;
      let changed = false;
      do {
        const values = await this.entries(page, kind);
        const signature = values.map(entry => entry.data.id ?? entry.data.title).join('|');
        if (signature && signature !== prior) { changed = true; break; }
        await page.waitForTimeout(200);
      } while (Date.now() < deadline);
      if (!changed) throw new UserAction('作品列表翻页后无法确认结果。');
    }
    return [];
  }
  async works(account: string, identity: string, pageNumber = 1, kind?: Kind) {
    const { context } = await this.session(account);
    const page = await context.newPage();
    try { return (await this.loadEntries(page, identity, account, pageNumber, kind)).map(entry => entry.data); }
    finally { await page.close().catch(() => {}); }
  }
  async change(account: string, identity: string, target: Work, action: ScheduleChange['action'], beforeClick: () => void) {
    const { page } = await this.session(account);
    let matched: WorkEntry | undefined;
    for (let index = 1; index <= 3 && !matched; index++) {
      const entries = await this.loadEntries(page, identity, account, index);
      matched = entries.find(entry => entry.data.id === target.id);
      if (!entries.length) break;
    }
    if (!matched || matched.data.status !== 'scheduled' || matched.data.scheduledAt !== target.scheduledAt) {
      throw new UserAction('抖音作品或排期已变化，请重新预览。');
    }
    const label = action.type === 'cancel' ? /^(取消定时发布|取消定时|取消排期)$/ : /^(修改发布时间|修改定时|编辑排期|调整发布时间)$/;
    await this.verify(account, identity);
    this.assertOrigin(page);
    const control = await waitFor(controls(matched.row, label), action.type === 'cancel' ? '取消排期' : '修改排期');
    if (action.type === 'cancel') {
      beforeClick();
      await control.click();
      const dialog = await unique([page.getByRole('dialog').filter({hasText: /取消定时|取消排期/})]);
      if (dialog) {
        const confirm = await waitFor(controls(dialog, /^(确认取消|确定取消|确认|确定)$/), '确认取消排期');
        await confirm.click();
      }
    } else {
      await control.click();
      const dialog = await waitFor([page.getByRole('dialog')], '修改排期窗口');
      if (!(await this.setSchedule(dialog, Date.parse(action.scheduledAt)))) throw new UserAction('当前页面不接受新发布时间。');
      const save = await waitFor(controls(dialog, /^(保存|确定|确认修改|确认)$/), '保存排期');
      beforeClick();
      await save.click();
    }
    return this.receipt(page, action.type === 'cancel' ? /^(已取消定时发布|取消成功|已取消排期)$/ : /^(修改成功|排期已更新|定时发布时间已修改)$/);
  }
}
