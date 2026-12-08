import { createHash } from 'node:crypto';
import type { Locator, Page, Request } from 'playwright';
import type { CommentWork, CommentWorks, DouyinComment } from '../comment-replies.js';
import { UserAction } from '../model.js';

export const commentPath = '/creator-micro/interactive/comment';
const wait = 8_000;
const menus = 'div[class*="operations-"]';
const knownWorks = '.creator-unified-work[data-work-variant], li';
const input = '[contenteditable="true"], textarea, input[type="text"]';
const selector = (label: string) => ({ exact: true as const, name: label });
type PickerItem = { media_type?: number; item_link?: string; create_time?: string; title?: string };
type PickerPage = { item_info_list: PickerItem[]; has_more: boolean; cursor?: string };

function hash(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function pickerRows(dialog: Locator) {
  return dialog.locator(knownWorks).filter({ visible: true });
}

async function one(locator: Locator, reason: string) {
  const visible = locator.filter({ visible: true });
  await visible.first().waitFor({ timeout: wait }).catch(() => {});
  if (await visible.count() !== 1) throw new UserAction(reason);
  return visible;
}

async function openWorkPicker(page: Page) {
  const pick = await one(page.getByText('选择作品', { exact: true }), '创作者中心未显示「选择作品」，请检查登录或验证码。');
  await pick.click();
  return one(page.getByRole('dialog'), '无法定位抖音作品列表。');
}

async function workRows(dialog: Locator) {
  const visible = pickerRows(dialog);
  const empty = dialog.getByText(/^(暂无作品|暂无数据|无匹配作品)$/u).filter({ visible: true });
  await visible.or(empty).first().waitFor({ timeout: wait }).catch(() => {});
  if (!(await visible.count()) && !(await empty.count())) throw new UserAction('抖音作品列表尚未载入，请重新读取。');
  const values = await visible.evaluateAll(elements => elements.map(element => {
    const row = element as HTMLElement;
    const lines = row.innerText.split('\n').map(line => line.trim()).filter(Boolean);
    const date = row.querySelector('.creator-unified-work-meta')?.textContent?.trim() ?? lines.find(line => /^发布于/u.test(line)) ?? '';
    const title = row.querySelector('.creator-unified-work-heading')?.textContent?.trim() ?? lines[0] ?? '';
    return { title, publishedAt: date.replace(/^发布于\s*/u, '') };
  }));
  return values.flatMap((work, index) => work.title && work.publishedAt
    ? [{ work: { ...work, key: hash([work.title, work.publishedAt]) }, row: visible.nth(index) }] : []);
}

async function pickerResponse<T>(page: Page, action: () => Promise<T>) {
  const [response, result] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.ok() && response.request().method() !== 'OPTIONS' && url.origin === 'https://creator.douyin.com'
        && /^\/aweme\/v1\/creator\/item\/list\/?$/u.test(url.pathname);
    }, { timeout: 20_000 }).catch(() => null),
    action(),
  ]);
  const data = await response?.json().catch(() => null) as (Partial<PickerPage> & { status_code?: number }) | null;
  if (!response?.ok() || data?.status_code !== 0 || typeof data.has_more !== 'boolean'
    || ((data.has_more || data.item_info_list != null) && !Array.isArray(data.item_info_list))) {
    throw new UserAction('无法核对抖音作品类型或翻页结果。');
  }
  return { result, listing: { item_info_list: data.item_info_list ?? [], has_more: data.has_more, cursor: data.cursor } };
}

async function nextPickerPage(page: Page, dialog: Locator, previousCount: number) {
  const scroll = await one(dialog.locator('[class*="scroll-"]'), '无法找到抖音作品列表的滚动区域。');
  const { listing } = await pickerResponse(page, () => scroll.evaluate(element => { element.scrollTop = element.scrollHeight; }));
  if (listing.item_info_list.length) await waitForPageRows(dialog, previousCount + listing.item_info_list.length);
  return listing;
}

async function waitForPageRows(dialog: Locator, count: number) {
  if (!count) return;
  await pickerRows(dialog).nth(count - 1).waitFor({ timeout: wait })
    .catch(() => { throw new UserAction('抖音已返回作品数据，列表未完整载入，请重新读取。'); });
}

async function* workPages(page: Page, load?: () => Promise<void>) {
  if (!load && new URL(page.url()).origin !== 'https://creator.douyin.com') {
    yield { rows: await workRows(await openWorkPicker(page)), entries: [] as PickerItem[] };
    return;
  }
  const { result: dialog, listing: first } = await pickerResponse(page, async () => {
    await load?.();
    return openWorkPicker(page);
  });
  const seen = new Set<string>();
  let listing = first;
  await waitForPageRows(dialog, first.item_info_list.length);
  for (;;) {
    yield { rows: await workRows(dialog), entries: listing.item_info_list };
    if (!listing.has_more) return;
    if (!listing.cursor || seen.has(listing.cursor)) throw new UserAction('抖音作品列表未能翻页，请重新读取。');
    seen.add(listing.cursor);
    const count = await pickerRows(dialog).count();
    listing = await nextPickerPage(page, dialog, count);
  }
}

function isVideo(item: PickerItem) {
  if (item.media_type === 4) return true;
  const url = typeof item.item_link === 'string' ? URL.parse(item.item_link) : null;
  return Boolean(url && /(^|\.)(?:douyin|iesdouyin)\.com$/u.test(url.hostname)
    && /^(?:\/share)?\/video\/\d+\/?$/u.test(url.pathname));
}

function workMinute(value: string | undefined) {
  const match = value?.match(/(20\d\d)年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/u);
  return match?.slice(1).map(part => part.padStart(2, '0')).join('') ?? '';
}

function comparisonTitle(value: string | undefined) {
  return value?.replace(/[\s*\u200b\ufeff]/gu, '') ?? '';
}

export async function readCommentWorks(page: Page, load?: () => Promise<void>): Promise<CommentWorks> {
  let works: CommentWork[] = [];
  const videoKeys = new Set<string>();
  let matchesComplete = true;
  for await (const { rows, entries: pageItems } of workPages(page, load)) {
    works = rows.map(({ work }) => work);
    const entries = pageItems
      .filter(item => workMinute(item.create_time))
      .sort((left, right) => workMinute(right.create_time).localeCompare(workMinute(left.create_time)));
    for (const item of entries.filter(isVideo)) {
      const minute = workMinute(item.create_time);
      const sameMinute = rows.filter(({ work }) => workMinute(work.publishedAt) === minute);
      const exact = sameMinute.filter(({ work }) => comparisonTitle(work.title) === comparisonTitle(item.title));
      const sameMinuteCount = entries.filter(other => workMinute(other.create_time) === minute).length;
      const match = exact.length === 1 ? exact[0] : sameMinute.length === 1 && sameMinuteCount === 1 ? sameMinute[0] : undefined;
      if (match) videoKeys.add(match.work.key);
      else matchesComplete = false;
    }
    if (pageItems.some(item => isVideo(item) && !workMinute(item.create_time))) matchesComplete = false;
  }
  const counts = new Map<string, number>();
  for (const { key } of works) counts.set(key, (counts.get(key) ?? 0) + 1);
  return {
    items: works.filter(({ key }) => counts.get(key) === 1),
    videoKeys: matchesComplete && [...videoKeys].every(key => counts.get(key) === 1) ? [...videoKeys] : null,
  };
}

export async function openUnrepliedComments(page: Page, work: CommentWork, load?: () => Promise<void>) {
  let match: Locator | undefined;
  for await (const { rows } of workPages(page, load)) {
    const matches = rows.filter(item => item.work.key === work.key);
    if (matches.length === 1) match = matches[0]?.row;
    if (matches.length) break;
  }
  if (!match) throw new UserAction('找不到唯一的目标作品，请刷新列表后重新选择。');
  await match.click();
  const panel = await one(page.getByRole('tabpanel'), '找不到作品评论区。');
  const all = await one(panel.getByText('全部评论', { exact: true }), '创作者中心未显示「全部评论」筛选。');
  await all.click();
  const option = await one(page.getByRole('option', selector('未回复')), '创作者中心未显示「未回复」筛选。');
  if (new URL(page.url()).origin === 'https://creator.douyin.com') {
    // 只观察平台因筛选动作发起的原生请求，避免在旧列表上生成或发送回复。
    const requests = new Set<Request>();
    const observe = (request: Request) => {
      const url = new URL(request.url());
      if (url.origin === 'https://creator.douyin.com' && /\/comment\/list\/select\/?$/u.test(url.pathname)) requests.add(request);
    };
    page.on('request', observe);
    try {
      const [response] = await Promise.all([
        page.waitForResponse(response => requests.has(response.request()), { timeout: wait }).catch(() => null),
        option.click(),
      ]);
      if (!response?.ok() || await response.finished()) throw new UserAction('无法核验抖音「未回复」列表加载结果。');
    } finally {
      page.off('request', observe);
    }
  } else {
    await option.click();
  }
  const active = panel.getByText('未回复', { exact: true }).filter({ visible: true });
  await one(active, '无法确认评论已切换到「未回复」。');
  const rendered = panel.locator(menus).filter({ has: page.getByText('回复', { exact: true }) })
    .or(panel.getByText(/^(暂无评论|暂无符合条件的评论|暂无更多评论|暂无数据|没有更多了|没有更多评论)$/u)).filter({ visible: true });
  await rendered.first().waitFor({ timeout: wait }).catch(() => {});
  if (!(await rendered.count())) throw new UserAction('抖音未回复评论列表尚未载入。');
  return panel;
}

async function commentRows(panel: Locator, work: CommentWork) {
  const operations = panel.locator(menus).filter({ has: panel.page().getByText('回复', { exact: true }) }).filter({ visible: true });
  const data = await operations.evaluateAll(elements => elements.map(element => {
    let row = element.parentElement;
    for (let depth = 0; row && depth < 4; depth++, row = row.parentElement) {
      const body = row.querySelector<HTMLElement>('[class*="comment-content-text-"], [data-comment-body]');
      const author = row.querySelector<HTMLElement>('[class*="username-"], [data-comment-author]');
      if (!body || !author) continue;
      const time = row.querySelector<HTMLElement>('[class*="time-"], [data-comment-time]');
      const emoji = Array.from(body.querySelectorAll<HTMLImageElement>('img[data-type][alt]'))
        .map(image => image.alt.trim()).filter(alt => /^\[[^\]\r\n]{1,24}\]$/u.test(alt));
      const inlineText = [body.innerText.trim(), ...emoji].filter(Boolean).join(' ');
      if (!inlineText || !author.innerText.trim()) return null;
      return { text: inlineText, author: author.innerText.trim(), postedAt: time?.innerText.trim() ?? '' };
    }
    return null;
  }));
  const rows = data.flatMap((item, index) => item ? [{
    item: { ...item, key: hash([work.key, item.author, item.text]) }, operations: operations.nth(index),
  }] : []);
  const seen = new Map<string, number>();
  for (const { item } of rows) seen.set(item.key, (seen.get(item.key) ?? 0) + 1);
  return rows.filter(({ item }) => seen.get(item.key) === 1);
}

export async function readCommentCandidates(panel: Locator, work: CommentWork) {
  return (await commentRows(panel, work)).map(({ item }) => item);
}

export async function sendCommentOnPage(panel: Locator, work: CommentWork, comment: DouyinComment, reply: string,
  check: () => Promise<void>, ready: () => Promise<void>, claim: () => boolean) {
  const page = panel.page();
  const editor = panel.locator('[class*="reply-content-"], [data-comment-reply-editor]').filter({ visible: true });
  const match = (await commentRows(panel, work)).find(row => row.item.key === comment.key);
  if (!match) return false;
  if (await editor.count()) throw new UserAction('评论区已有打开的回复框，请关闭后重新抽取。');
  const trigger = await one(match.operations.getByText('回复', { exact: true }), '找不到目标评论的回复按钮。');
  await trigger.click();
  await check();
  const field = await one(editor.locator(input), '无法定位目标评论的行内回复框。');
  await field.fill(reply);
  const send = await one(editor.getByRole('button', selector('发送')), '无法定位行内回复的发送按钮。');
  await ready();
  await check();
  const actual = await field.evaluate(element => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    ? element.value : (element as HTMLElement).innerText);
  if (actual.trim() !== reply) throw new UserAction('抖音未完整保留待发送回复。');
  // Trial 定位和校验可点击性，只有记下本次提交后才进行真实点击。
  await send.click({ trial: true });
  if (!claim()) return false;
  const receipt = page.getByText(/^(回复成功|评论回复成功|发送成功)$/u, { exact: true }).filter({ visible: true });
  const [confirmed] = await Promise.all([
    receipt.first().waitFor({ timeout: 5_000 }).then(() => true, () => false),
    send.click(),
  ]);
  await check();
  if (!confirmed) throw new UserAction('未看到抖音回复成功回执。');
  return true;
}
