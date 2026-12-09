import { readFile, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { chromium } from 'playwright';
import type { BrowserContext, FrameLocator, Locator, Page } from 'playwright';
import { renderArticleMarkdown } from './blog.js';
import { UserAction } from './model.js';
import type { QueueContext, QueueTaskResult } from './queue.js';
import type { WechatContent, WechatFields, WechatFormat } from './wechat-content.js';

const titleSelectors = ['textarea#title', 'input#title', '.title-editor__input [contenteditable=true]', '#js_title_main [contenteditable=true]',
  '[contenteditable=true][data-placeholder*="标题"]', '[contenteditable=true][aria-label*="标题"]',
  'input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'];
const bodySelectors = ['#js_ueditor .ProseMirror', '#ueditor_0 .ProseMirror', '.rich_media_content.ProseMirror', '.mock-iframe-body .ProseMirror', 'textarea[placeholder*="正文"]'];
const pictureBody = ['textarea[placeholder*="描述"]', 'textarea[placeholder*="正文"]', 'textarea[placeholder*="内容"]',
  '.js_pmEditorArea .ProseMirror[contenteditable=true]',
  '[contenteditable=true][data-placeholder*="描述"]', '[contenteditable=true][data-placeholder*="正文"]',
  '[contenteditable=true][data-placeholder*="内容"]', '[contenteditable=true][placeholder*="描述"]',
  '[contenteditable=true][aria-label*="描述"]', '.newspic-content [contenteditable=true]',
  '[contenteditable=true]:has([data-placeholder*="描述"])', '[contenteditable=true]:has-text("填写描述信息")',
  '.ProseMirror[contenteditable=true]:not(.title-editor__input *)', '.js_pmEditorArea[contenteditable=true]'];
const entryNames: Record<WechatFormat, string[]> = {
  news: ['文章', '图文消息', '新建图文'],
  newspic: ['贴图', '图片消息', '图片/文字', '图片'],
};
const pictureLists = ['.newspic-img-list', '.image-list', '.image_list', '.picture-list', '[data-testid="image-list"]',
  '[class*="newspic"][class*="list"]', '[class*="newspic"][class*="gallery"]', '[class*="picture"][class*="preview-list"]'];
const uploadFields: Record<WechatFormat, string[]> = {
  news: ['#js_insertimg input[type=file]', '#edui1_image input[type=file]', '.edui-for-insertimage input[type=file]'],
  newspic: ['.js_upload_btn_container:visible input[type=file]', ...pictureLists.map(selector => `${selector} input[type=file]`),
    '.js_upload_btn_container input[type=file]', '.image-upload input[type=file]'],
};

async function unique(root: Page | FrameLocator, choices: readonly string[], visible = true): Promise<Locator | undefined> {
  for (const selector of choices) {
    const found = root.locator(visible ? `${selector}:visible` : selector);
    if (await found.count() === 1) return found;
  }
}

async function exact(page: Page, names: string[]) {
  for (const name of names) {
    for (const role of ['button', 'link', 'menuitem'] as const) {
      const option = page.getByRole(role, { name, exact: true }).filter({ visible: true });
      if (await option.count() === 1) return option;
    }
    const text = page.getByText(name, { exact: true }).filter({ visible: true });
    if (await text.count() === 1) return text;
  }
}

async function uniqueWithin(parent: Locator, selector: string) {
  const result = parent.locator(selector);
  if (await result.count() === 1) return result;
}

async function eventually<T>(read: () => Promise<T | undefined>, timeout = 6500) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
}

type BrowserDraft = {
  name: string; content: WechatContent; fields: WechatFields; format: WechatFormat;
  savedDraftId?: string;
  alreadySaved?: boolean;
};

const fieldText = (field: Locator) => field.evaluate(node =>
  node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ? node.value : (node as HTMLElement).innerText ?? node.textContent ?? '');
const normalizeText = (text: string) => text.replace(/\s+/gu, '').replace(/[\u200b\u00ad]/gu, '');
const draftId = (page: Page) => {
  const url = URL.parse(page.url());
  const id = url?.searchParams.get('appmsgid') ?? url?.searchParams.get('appmsg_id');
  return id && /^\d{1,24}$/u.test(id) ? id : undefined;
};

export class WechatBrowser {
  private context?: BrowserContext;
  private starting?: Promise<BrowserContext>;
  private page?: Page;
  private homePage?: Page;
  private busy = false;

  constructor(private readonly root: string, private readonly options: { origin?: string; headless?: boolean } = {}) {}

  private get origin() { return this.options.origin ?? 'https://mp.weixin.qq.com'; }

  private trusted(page: Page) {
    return URL.parse(page.url())?.origin === this.origin;
  }

  private async window() {
    if (!this.context) {
      this.starting ??= chromium.launchPersistentContext(join(this.root, 'profiles', 'wechat'), {
        channel: 'chrome', headless: this.options.headless ?? false, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
      });
      try {
        this.context = await this.starting;
        const context = this.context;
        context.once('close', () => { if (this.context === context) this.context = undefined; });
      } finally {
        this.starting = undefined;
      }
    }
    return this.context;
  }

  async close() {
    await (this.context ?? await this.starting?.catch(() => undefined))?.close();
  }

  private async home(focus: boolean, navigate = true) {
    const context = await this.window();
    if (!navigate && this.page && !this.page.isClosed()) {
      if (focus) await this.page.bringToFront();
      return this.page;
    }
    if (!this.homePage || this.homePage.isClosed() || await unique(this.homePage, titleSelectors)) {
      this.homePage = this.homePage ? await context.newPage() : context.pages()[0] ?? await context.newPage();
    }
    const page = this.homePage;
    this.page = page;
    if (navigate || page.url() === 'about:blank') {
      await page.goto(this.origin, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    }
    if (focus) await page.bringToFront();
    return page;
  }

  async open() { await this.home(true, false); }

  private async exclusively<T>(work: () => Promise<T>) {
    if (this.busy) throw new UserAction('公众号浏览器正在执行另一项操作，请稍后重试。');
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }

  private async identify(page: Page) {
    if (!this.trusted(page)) return;
    const name = await unique(page, ['.weui-desktop__name', '.weui-desktop_name', '.weui-desktop-account__nickname']);
    return (await name?.innerText())?.trim() || undefined;
  }

  async bind() {
    return this.exclusively(async () => {
      const page = await this.home(false);
      const name = await eventually(() => this.identify(page));
      if (!name) throw new UserAction('未读到公众号名称。请在专用 Chrome 扫码并选择要绑定的公众号。');
      return name;
    });
  }

  private async verify(page: Page, name: string, ctx: QueueContext) {
    let loggedIn = await eventually(() => this.identify(page));
    while (loggedIn !== name) {
      await page.bringToFront();
      await ctx.checkpoint(loggedIn
        ? `当前登录「${loggedIn}」，请在专用 Chrome 切换至「${name}」，然后恢复任务。`
        : '请在公众号专用 Chrome 完成扫码登录，再恢复任务。', name);
      loggedIn = await eventually(() => this.identify(page));
    }
  }

  private async editor(home: Page, format: WechatFormat, name: string, ctx: QueueContext) {
    const context = home.context();
    const pages = new Map(context.pages().map(tab => [tab, tab.url()]));
    const find = async () => {
      for (const page of [...context.pages()].reverse()) {
        if (!this.trusted(page) || (page !== home && pages.get(page) === page.url())) continue;
        const title = await unique(page, titleSelectors);
        if (title && (await this.textEditor(page, format) || await exact(page, ['保存为草稿', '保存草稿', '发表']))) return page;
        if (format === 'newspic' && (await exact(page, ['调整封面']) ||
            (await unique(page, uploadFields.newspic, false) && await exact(page, ['发表', '保存为草稿'])))) return page;
      }
    };
    ctx.setStage(format === 'news' ? '正在打开公众号文章编辑器…' : '正在打开公众号贴图编辑器…', 30);
    let entry = await eventually(() => exact(home, entryNames[format]), 1800);
    if (!entry) {
      await (await exact(home, ['新的创作', '新建创作']))?.click({ timeout: 4000 });
      entry = await eventually(() => exact(home, entryNames[format]), 3000);
    }
    if (entry) await entry.click({ timeout: 4000 }).catch(() => {});
    let page = await eventually(find, 5500);
    while (!page) {
      if (!home.isClosed()) await home.bringToFront();
      await ctx.checkpoint(`请在专用 Chrome 的「新的创作」打开空白${format === 'news' ? '文章' : '贴图（图片消息）'}编辑页，再恢复任务。`, name);
      page = await eventually(find, 3000);
      if (!page && context.pages().every(tab => tab.isClosed())) throw new UserAction('公众号专用 Chrome 已关闭，请打开后重试。');
    }
    return page;
  }

  private async textEditor(page: Page, format: WechatFormat) {
    const editor = await unique(page, format === 'news' ? bodySelectors : pictureBody) ??
      (format === 'news' && await page.locator('iframe[id^="ueditor"]').count() === 1
        ? unique(page.frameLocator('iframe[id^="ueditor"]'), ['body[contenteditable=true]'])
        : undefined);
    if (editor || format === 'news') return editor;
    const hint = page.getByText(/^填写描述信息[，, ]?让大家了解更多内容$/u).filter({ visible: true });
    if (await hint.count() !== 1) return;
    const editable = hint.locator('xpath=ancestor-or-self::*[@contenteditable="true" or self::textarea][1]');
    if (await editable.count() === 1) return editable;
    const wrapper = hint.locator('..');
    const within = wrapper.locator('textarea:visible,[contenteditable=true]:visible');
    if (await within.count() === 1) return within;
  }

  private async openDraftBox(page: Page) {
    const link = await exact(page, ['草稿箱']) ??
      await unique(page, ['a[href*="action=list_card"]', 'a[href*="draftlist"]']);
    if (link) {
      await link.click({ timeout: 4000 });
      return true;
    }
    const session = URL.parse(page.url());
    const token = session?.searchParams.get('token');
    if (!this.trusted(page) || !token || !/^\d+$/u.test(token)) return false;
    const destination = new URL('/cgi-bin/appmsg', this.origin);
    destination.search = new URLSearchParams({ action: 'list_card', type: '77', begin: '0', count: '10', lang: 'zh_CN', token }).toString();
    await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 12_000 });
    return this.trusted(page);
  }

  private async openDraftCard(row: Locator) {
    const container = row.locator('xpath=ancestor-or-self::*[contains(concat(" ",normalize-space(@class)," ")," weui-desktop-card__bd ") or .//a[contains(@href,"action=edit")] or .//*[@title="编辑" or @aria-label="编辑"]][1]');
    if (await container.count() === 1) {
      await row.hover({ timeout: 2800 }).catch(() => {});
      for (const selector of ['a[href*="action=edit"]', '[title="编辑"]', '[aria-label="编辑"]', '.js_edit', '[class*="appmsg"][class*="edit"]', '[class*="icon"][class*="edit"]']) {
        const action = container.locator(selector + ':visible');
        if (await action.count() === 1) {
          await action.click({ timeout: 4000 });
          return;
        }
      }
      const edit = container.getByText('编辑', { exact: true }).filter({ visible: true });
      if (await edit.count() === 1) {
        await edit.click({ timeout: 3000 });
        return;
      }
      for (const wrapper of await container.locator('.weui-desktop-tooltip__wrp').all()) {
        const icon = wrapper.locator('a.weui-desktop-icon-btn:visible');
        if (await icon.count() !== 1) continue;
        const tooltip = wrapper.getByText(/^(编辑|编辑草稿)$/u);
        if (await tooltip.count() === 1) {
          await icon.click({ timeout: 3500 });
          return;
        }
      }
    }
    await row.click({ timeout: 4000 });
  }

  private async saveOnPage(page: Page, save: Locator) {
    const response = page.waitForResponse(candidate => {
      const url = URL.parse(candidate.url());
      return candidate.request().method() === 'POST' && url?.origin === this.origin &&
        /(?:appmsg|draft)/iu.test(url.pathname);
    }, { timeout: 12_000 }).catch(() => null);
    await save.click({ timeout: 6500 });
    await response;
  }

  private async reopenDraft(home: Page, draft: BrowserDraft, ctx: QueueContext) {
    const owned = (page: Page) => !draft.savedDraftId || draftId(page) === draft.savedDraftId;
    const find = async () => {
      const candidates: Page[] = [];
      for (const page of [...home.context().pages()].reverse()) {
        if (!this.trusted(page) || !owned(page)) continue;
        const title = await unique(page, titleSelectors);
        if (title && await fieldText(title) === draft.fields.title && await this.textEditor(page, draft.format)) candidates.push(page);
      }
      if (candidates.length === 1) return candidates[0];
    };
    ctx.setStage('正在从公众号草稿箱打开已保存稿件…', 30);
    let editor = await find();
    if (editor) return editor;
    await this.openDraftBox(home).catch(() => false);
    const row = await eventually(() => exact(home, [draft.fields.title]), 3000);
    if (row) await this.openDraftCard(row).catch(() => {});
    editor = await eventually(find, 4000);
    while (!editor) {
      if (!home.isClosed()) await home.bringToFront();
      await ctx.checkpoint(`请在专用 Chrome 的「草稿箱」打开「${draft.fields.title}」，然后恢复任务。`, draft.name);
      editor = await eventually(find, 2500);
      if (!home.context().pages().length) throw new UserAction('公众号专用 Chrome 已关闭。');
    }
    return editor;
  }

  private async verifySavedDraft(editor: Page, draft: BrowserDraft, ctx: QueueContext, repairMissingImages = false):
    Promise<{ id?: string } | undefined> {
    const id = draft.savedDraftId ?? draftId(editor);
    const context = editor.context();
    const prior = new Set(context.pages());
    const home = await context.newPage();
    try {
      await home.goto(this.origin, { waitUntil: 'domcontentloaded', timeout: 12_000 });
      if (await eventually(() => this.identify(home), 5200) !== draft.name) {
        console.error('[wechat-browser] 草稿核对：无法验证当前登录账号');
        return;
      }
      if (!await this.openDraftBox(home)) {
        console.error('[wechat-browser] 草稿核对：找不到草稿箱入口');
        return;
      }
      const row = await eventually(async () => {
        for (const page of context.pages()) {
          if (!prior.has(page) && this.trusted(page)) {
            const link = await exact(page, [draft.fields.title]);
            if (link) return link;
          }
        }
      }, 5500);
      if (!row) {
        console.error('[wechat-browser] 草稿核对：草稿箱没有匹配标题');
        return;
      }
      await this.openDraftCard(row);
      let observed: { titleMatches: boolean; bodyMatches: boolean; pictures: number } | undefined;
      let matchedEditor: Page | undefined;
      const verified = await eventually(async () => {
        for (const page of context.pages()) {
          if (prior.has(page) || !this.trusted(page) || (id && draftId(page) !== id)) continue;
          const title = await unique(page, titleSelectors);
          const body = await this.textEditor(page, draft.format);
          if (!title || !body) continue;
          const expected = draft.format === 'newspic' ? draft.fields.body : await this.articleText(body, draft.fields.body);
          observed = { titleMatches: (await fieldText(title)).trim() === draft.fields.title,
            bodyMatches: normalizeText(await fieldText(body)) === normalizeText(expected),
            pictures: await this.pictureCount(page, draft.format) };
          if (observed.titleMatches && observed.bodyMatches) matchedEditor = page;
          if (!observed.titleMatches || !observed.bodyMatches || observed.pictures !== draft.content.images.length) continue;
          if (draft.format === 'news' && !await unique(page, [
            '.js_cover_preview_new', '#js_cover_area .appmsg_thumb', '#js_cover_area img',
          ])) continue;
          return { id: draftId(page) };
        }
      }, 6000);
      if (!verified) {
        if (repairMissingImages && matchedEditor && observed?.pictures === 0 && draftId(matchedEditor) &&
            await matchedEditor.locator('.image-selector:visible').count() === 1) {
          const editorUrl = URL.parse(matchedEditor.url());
          if (editorUrl?.pathname === '/cgi-bin/appmsg' && editorUrl.searchParams.get('type') === '77' &&
              !editorUrl.searchParams.has('createType')) {
            editorUrl.searchParams.set('createType', '8');
            await matchedEditor.goto(editorUrl.href, { waitUntil: 'domcontentloaded', timeout: 12_000 });
            const title = await eventually(() => unique(matchedEditor!, titleSelectors));
            if (!title || (await fieldText(title)).trim() !== draft.fields.title || !draftId(matchedEditor)) {
              throw new UserAction('重新打开贴图模式后未核对到原草稿，已停止修改。');
            }
          }
          await this.uploadImages(matchedEditor, draft, ctx, true);
          const uploaded = await eventually(async () =>
            await this.pictureCount(matchedEditor!, draft.format) === draft.content.images.length &&
            await this.confirmUploadedPictures(matchedEditor!, draft.content.images.length) ? true : undefined, 24_000);
          if (!uploaded) throw new UserAction('已找到原草稿，但微信没有确认全部图片上传，未再次保存。');
          const save = await exact(matchedEditor, ['保存为草稿', '保存草稿']);
          if (!save) throw new UserAction('已找到原草稿并上传图片，但未识别保存按钮。');
          await this.saveOnPage(matchedEditor, save);
          await matchedEditor.reload({ waitUntil: 'domcontentloaded', timeout: 12_000 });
          const reloaded = await eventually(async () => {
            if (!this.trusted(matchedEditor!) || !draftId(matchedEditor!)) return;
            const title = await unique(matchedEditor!, titleSelectors);
            const body = await this.textEditor(matchedEditor!, draft.format);
            if (title && body && (await fieldText(title)).trim() === draft.fields.title &&
                normalizeText(await fieldText(body)) === normalizeText(draft.fields.body) &&
                await this.pictureCount(matchedEditor!, draft.format) === draft.content.images.length) {
              return { id: draftId(matchedEditor!) };
            }
          }, 6500);
          if (reloaded) return reloaded;
          const repaired = await this.verifySavedDraft(matchedEditor, draft, ctx);
          if (repaired) return repaired;
          throw new UserAction('已更新同一篇原草稿，但未能再次核对图片。');
        }
        console.error('[wechat-browser] 草稿内容未通过读回核对：', JSON.stringify(observed ?? null));
      }
      return verified;
    } finally {
      if (home !== this.page && !home.isClosed()) await home.close().catch(() => {});
      await ctx.checkpoint();
    }
  }

  async recheckDraft(draft: BrowserDraft, repairMissingImages = false) {
    return this.exclusively(async () => {
      const home = await this.home(false);
      const ctx = { setStage() {}, async checkpoint() {} };
      return await this.verifySavedDraft(home, draft, ctx, repairMissingImages);
    });
  }

  private async articleText(body: Locator, markdown: string) {
    return body.evaluate((node, html) => {
      const sample = node.ownerDocument.createElement('div');
      sample.innerHTML = html;
      return sample.textContent ?? '';
    }, renderArticleMarkdown(markdown));
  }

  private async pasteHtml(editor: Locator, text: string) {
    const html = renderArticleMarkdown(text);
    const accepted = await editor.evaluate((node, markup) => {
      if (!(node instanceof HTMLElement) || !node.isContentEditable) return false;
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/html', markup);
      node.focus();
      const selection = node.ownerDocument.getSelection();
      const region = node.ownerDocument.createRange();
      region.selectNodeContents(node);
      selection?.removeAllRanges();
      selection?.addRange(region);
      return !node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, html);
    if (!accepted) await editor.fill(text);
  }

  private async pictureCount(page: Page, format: WechatFormat) {
    if (format === 'news') return await (await this.textEditor(page, format))?.locator('img:not(.ProseMirror-separator)').count() ?? 0;
    const carouselItems = page.locator('.image-selector__bottom-list .image-selector__bottom-list-item:visible');
    const carouselCount = await carouselItems.count();
    if (carouselCount) return carouselCount;
    const gallery = await unique(page, pictureLists);
    const count = await gallery?.locator('img:visible[src]:not([alt="添加图片"])').count();
    if (count) return count;
    const thumbnails = page.locator('.weui-desktop-upload__thumb:visible,.pic_item:visible');
    if (await thumbnails.count()) return await thumbnails.evaluateAll(nodes =>
      nodes.filter(node => !nodes.some(parent => parent !== node && parent.contains(node))).length);
    const editorImages = page.locator('img:visible[src*="mmbiz.qpic.cn"],img:visible[src^="blob:"]');
    return await editorImages.evaluateAll(images => images.filter(image => {
      const box = image.getBoundingClientRect();
      return box.width >= 40 && box.height >= 40 && !image.closest('header,nav,[class*="avatar"],[class*="cover"]');
    }).length);
  }

  private async confirmUploadedPictures(page: Page, expected: number) {
    if (this.options.origin) return true;
    if (await page.getByText(/默认首图为封面/u).filter({ visible: true }).count() === 0) return false;
    const thumbnails = page.locator('.image-selector__bottom-list .image-selector__bottom-list-item:visible');
    if (await thumbnails.count() !== expected) return false;
    const confirmed = await thumbnails.evaluateAll(entries => entries.map(entry => {
      const media = [entry, ...entry.querySelectorAll('*')].flatMap(node => [
        ...(node instanceof HTMLImageElement ? [node.currentSrc || node.src] : []),
        getComputedStyle(node).backgroundImage,
        node.getAttribute('data-src') ?? '',
      ]);
      return media.some(source => /https?:[^"'\s)]*\.(?:qpic|qlogo)\.cn\//u.test(source));
    }));
    return confirmed.every(Boolean);
  }

  private async uploadInput(page: Page, format: WechatFormat) {
    if (format === 'newspic') {
      const hint = page.getByText(/选择或拖拽图片/u).filter({ visible: true });
      if (await hint.count() === 1) {
        const uploadArea = hint.locator('xpath=ancestor-or-self::*[.//input[@type="file"]][1]');
        const files = uploadArea.locator('input[type=file]');
        if (await files.count() === 1) return files;
      }
    }
    const input = await unique(page, uploadFields[format], false);
    if (input) return input;
    const imageInputs = page.locator('input[type=file][accept*="image"],input[type=file][accept*=".png"]');
    if (await imageInputs.count() === 1) return imageInputs;
    return unique(page, ['input[type=file][multiple]:not([accept])'], false);
  }

  private async dropPictures(page: Page, paths: string[]) {
    const hint = page.getByText(/选择或拖拽图片/u).filter({ visible: true });
    if (await hint.count() !== 1) return false;
    const mimes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    if (paths.some(path => !mimes[extname(path).toLowerCase()])) return false;
    const files = await Promise.all(paths.map(async path => ({
      name: basename(path), type: mimes[extname(path).toLowerCase()]!, data: (await readFile(path)).toString('base64'),
    })));
    return hint.evaluate((node, items) => {
      const transfer = new DataTransfer();
      for (const { name, type, data } of items) {
        const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
        transfer.items.add(new File([bytes], name, { type }));
      }
      const init = { bubbles: true, cancelable: true, dataTransfer: transfer };
      node.dispatchEvent(new DragEvent('dragenter', init));
      node.dispatchEvent(new DragEvent('dragover', init));
      return !node.dispatchEvent(new DragEvent('drop', init));
    }, files);
  }

  private async uploadImages(page: Page, draft: BrowserDraft, ctx: QueueContext, preferNative = false) {
    const { format, content } = draft;
    const paths = [];
    for (const image of content.images) {
      const info = await stat(image.path);
      if (`${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` !== image.version) {
        throw new UserAction('原始图片已变化，请重新预览。');
      }
      paths.push(image.path);
    }
    await ctx.checkpoint();
    if (!this.trusted(page) || await this.pictureCount(page, format)) return;
    if (format === 'newspic' && !this.options.origin) {
      const tile = page.getByText(/选择或拖拽图片/u).filter({ visible: true });
      if (await tile.count() !== 1) return;
      await tile.click({ timeout: 4000 });
      const uploader = await eventually(async () => {
        const picker = page.locator('div.weui-desktop-upload:visible').filter({ has: page.getByText(/本地上传/u) });
        return await uniqueWithin(picker, 'input[type=file]') ??
          unique(page, ['div.weui-desktop-upload:visible input[type=file]'], false);
      }, 5000);
      if (!uploader) return;
      await uploader.setInputFiles(paths);
      return;
    }
    const totalBytes = content.images.reduce((total, image) => total + image.size, 0);
    if (!preferNative && format === 'newspic' && totalBytes <= 16 * 1024 ** 2 && await this.dropPictures(page, paths).catch(() => false)) {
      const added = await eventually(async () => {
        if (await this.pictureCount(page, format)) return true;
      }, 8500);
      if (added) return;
    }
    let input = await this.uploadInput(page, format);
    if (!input) {
      const dropZone = page.getByText(/选择或拖拽图片/u).filter({ visible: true });
      const menu = (format === 'newspic' && await dropZone.count() === 1 ? dropZone : undefined) ??
        await exact(page, format === 'news' ? ['插入图片', '图片'] : ['添加图片', '上传图片', '添加贴图']) ??
        (format === 'newspic' ? await unique(page, [
          '[aria-label="添加图片"]', '[title="添加图片"]', '[aria-label="上传图片"]',
          '.image-upload button', '.newspic-img-list button', '[class*="upload"][class*="add"]',
        ]) : undefined);
      if (menu) {
        const selector = page.waitForEvent('filechooser', { timeout: 1800 }).catch(() => null);
        await menu.click({ timeout: 2500 }).catch(() => {});
        const files = await selector;
        if (files) {
          await files.setFiles(files.isMultiple() ? paths : paths.slice(0, 1));
          return;
        }
      }
      input = await this.uploadInput(page, format);
      if (!input) {
        const upload = await exact(page, ['本地上传', '从本地上传']);
        if (!upload) return;
        const chooser = page.waitForEvent('filechooser', { timeout: 3500 }).catch(() => null);
        await upload.click({ timeout: 2500 }).catch(() => {});
        const files = await chooser;
        if (!files) return;
        await files.setFiles(files.isMultiple() ? paths : paths.slice(0, 1));
        return;
      }
    }
    const multiple = await input.evaluate(node => node instanceof HTMLInputElement && node.multiple);
    if (multiple) {
      await input.setInputFiles(paths);
      return;
    }
    for (const [index, path] of paths.entries()) {
      await ctx.checkpoint();
      if (!this.trusted(page)) return;
      await input.setInputFiles(path);
      if (!await eventually(async () => await this.pictureCount(page, format) === index + 1 ? true : undefined, 4200)) return;
    }
  }

  private async selectCover(page: Page, index: number, total: number) {
    const trigger = await unique(page, ['#js_cover_area .js_cover_btn_area', '.js_cover_btn_area']);
    if (!trigger) return false;
    await trigger.click({ timeout: 2500 });
    const source = await eventually(() => unique(page, ['.js_selectCoverFromContent']), 2000);
    if (!source) return false;
    await source.click({ timeout: 2500 });
    const choose = page.locator('.weui-desktop-dialog:visible').filter({ hasText: '选择图片' });
    const images = choose.locator('.appmsg_content_img_item:visible');
    if (!await eventually(async () => await images.count() === total ? true : undefined, 2000)) return false;
    await images.nth(index).click({ timeout: 2500 });
    await choose.getByText('下一步', { exact: true }).click({ timeout: 2500 });
    const crop = page.locator('.weui-desktop-dialog:visible').filter({ hasText: '编辑封面' });
    await crop.getByText(/^(确认|完成)$/u).click({ timeout: 2500 });
    return Boolean(await eventually(() => unique(page, ['.js_cover_preview_new', '.js_cover_preview_square']), 2200));
  }

  private async readyToCommit(page: Page, draft: BrowserDraft, ctx: QueueContext) {
    const { format, content, name, fields } = draft;
    const imagesReady = await eventually(async () => {
      if (!this.trusted(page)) throw new UserAction('编辑页已离开微信公众平台。');
      const count = await this.pictureCount(page, format);
      if (count === content.images.length && (format === 'news' || await this.confirmUploadedPictures(page, content.images.length))) return true;
    }, format === 'newspic' ? 16_000 : 3000);
    if (imagesReady) {
      if (format === 'newspic') return;
      const cover = await unique(page, ['.js_cover_preview_new', '#js_cover_area .appmsg_thumb', '#js_cover_area img']);
      if (cover && fields.cover === 0) return;
      await ctx.checkpoint();
      if (await this.selectCover(page, fields.cover, content.images.length).catch(() => false)) return;
    }
    await page.bringToFront();
    const images = content.images.map(image => image.path).join('\n');
    const coverHint = format === 'news' ? `，封面选「${content.images[fields.cover]?.name}」` : '';
    await ctx.checkpoint(`请在专用 Chrome 核对并补齐图片${coverHint}，再恢复任务。图片顺序：\n${images}`, name);
  }

  private async verifyEditorContent(page: Page, draft: BrowserDraft) {
    const title = await unique(page, titleSelectors);
    if (!title || (await fieldText(title)).trim() !== draft.fields.title) {
      throw new UserAction('公众号编辑页标题与确认的稿件不符，请重新预览。');
    }
    const body = await this.textEditor(page, draft.format);
    const expected = body && draft.format === 'news' ? await this.articleText(body, draft.fields.body) : draft.fields.body;
    if (!body || normalizeText(await fieldText(body)) !== normalizeText(expected)) {
      throw new UserAction('公众号编辑页正文与已确认的内容不一致，请在编辑页核对。');
    }
    if (await this.pictureCount(page, draft.format) !== draft.content.images.length) {
      throw new UserAction(`公众号编辑页图片数量与预览不一致，需确认全部 ${draft.content.images.length} 张图片已上传。`);
    }
    if (draft.format === 'newspic' && !await this.confirmUploadedPictures(page, draft.content.images.length)) {
      throw new UserAction('微信尚未确认这些贴图已经加入稿件，请在编辑页核对上传状态。');
    }
    if (draft.format === 'news' && !await unique(page, ['.js_cover_preview_new', '#js_cover_area .appmsg_thumb', '#js_cover_area img'])) {
      throw new UserAction('公众号文章缺少封面，请在编辑页设置封面后继续。');
    }
  }

  async run(draft: BrowserDraft, mode: 'draft' | 'publish', ctx: QueueContext, beforeSubmit: () => void): Promise<QueueTaskResult> {
    return this.exclusively(() => this.execute(draft, mode, ctx, beforeSubmit));
  }

  private async execute(draft: BrowserDraft, mode: 'draft' | 'publish', ctx: QueueContext, beforeSubmit: () => void): Promise<QueueTaskResult> {
    let committing = false;
    try {
      const page = await this.home(true);
      ctx.setStage('核对公众号登录账号…', 20);
      await this.verify(page, draft.name, ctx);
      const editorPage = draft.alreadySaved ? await this.reopenDraft(page, draft, ctx)
        : await this.editor(page, draft.format, draft.name, ctx);
      this.page = editorPage;
      await ctx.checkpoint();
      if (!this.trusted(editorPage)) throw new UserAction('微信编辑器已变化，请重新打开。');
      if (!draft.alreadySaved) {
        // Some editions of the image editor only render the text fields after the first upload.
        if (draft.format === 'newspic') {
          ctx.setStage('正在上传公众号贴图…', 45);
          await this.uploadImages(editorPage, draft, ctx);
          if (!await eventually(() => unique(editorPage, titleSelectors), 3600)) await this.readyToCommit(editorPage, draft, ctx);
        }
        const title = await unique(editorPage, titleSelectors);
        if (title && (await fieldText(title)).trim()) throw new UserAction('当前编辑页已有标题，请新建空白稿件。');
        ctx.setStage('正在填写公众号标题和正文…', 55);
        await title?.fill(draft.fields.title);
        const author = await unique(editorPage, ['input#author', 'input[placeholder*="作者"]']);
        const digest = await unique(editorPage, ['textarea#digest', 'textarea[placeholder*="摘要"]']);
        if (draft.format === 'news' && author && draft.fields.author) await author.fill(draft.fields.author);
        if (draft.format === 'news' && digest && draft.fields.digest) await digest.fill(draft.fields.digest);
        const body = await this.textEditor(editorPage, draft.format);
        if (body) {
          if (draft.format === 'news') await this.pasteHtml(body, draft.fields.body);
          else await body.fill(draft.fields.body);
        }
        if (draft.format === 'news') {
          ctx.setStage('正在上传正文图片和设置封面…', 65);
          await this.uploadImages(editorPage, draft, ctx);
        }
        await this.readyToCommit(editorPage, draft, ctx);
        if (!title || !body || (draft.format === 'news' && ((draft.fields.author && !author) || (draft.fields.digest && !digest)))) {
          await ctx.checkpoint('请在专用 Chrome 补齐编辑器未识别的标题、正文、作者或摘要，核对后再恢复。', draft.name);
        }
      }
      const commitNames = mode === 'draft' ? ['保存为草稿', '保存草稿', '保存'] : ['发表'];
      const commit = await eventually(() => exact(editorPage, commitNames), 3300);
      await ctx.checkpoint();
      if (!this.trusted(editorPage)) throw new UserAction('编辑页已离开微信公众平台。');
      await this.verifyEditorContent(editorPage, draft);
      if (!commit) throw new UserAction(`未识别微信「${commitNames[0]}」入口，编辑内容已留在专用 Chrome，可在该窗口继续。`);
      beforeSubmit();
      committing = true;
      ctx.setStage(mode === 'draft' ? '正在保存公众号草稿…' : '正在进入公众号发表确认…', 85);
      if (mode === 'draft') await this.saveOnPage(editorPage, commit);
      else await commit.click({ timeout: 5500 });
      const success = mode === 'draft' ? /^(草稿保存成功|保存成功|已保存到草稿箱)[！。]?$/u
        : /^(发表成功|发布成功|已成功发表)[！。]?$/u;
      const readSuccess = async () => {
        if (!this.trusted(editorPage)) return;
        if (await editorPage.getByText(success).filter({ visible: true }).count()) return true;
      };
      let confirmed = await eventually(readSuccess, mode === 'draft' ? 5000 : 2000);
      const verification = editorPage.getByText(/请.*扫码|请输入.*验证码|安全验证|管理员验证/u).filter({ visible: true });
      if (!confirmed && (mode === 'publish' || await verification.count())) {
        await editorPage.bringToFront();
        ctx.setStage('等待公众号确认或人工验证…', 90);
        do {
          await ctx.checkpoint('请在公众号专用 Chrome 核对发表选项并完成确认。遇到扫码或验证码请先处理，页面显示结果后再恢复任务。', draft.name);
          confirmed = await eventually(readSuccess, 3200);
        } while (!confirmed && !editorPage.isClosed() && await verification.count());
      }
      let workUrl: string | undefined;
      if (confirmed && mode === 'publish') {
        const link = editorPage.getByRole('link', { name: /^(查看文章|查看已发表内容)$/u }).filter({ visible: true });
        if (await link.count() === 1) {
          const url = URL.parse(await link.getAttribute('href') ?? '', this.origin);
          if (url?.origin === this.origin && /^\/s(?:\/|$)/u.test(url.pathname)) workUrl = url.href;
        }
      }
      if (mode === 'draft') {
        ctx.setStage('正在从微信草稿箱重新打开并核对内容…', 96);
        const readBack = await this.verifySavedDraft(editorPage, draft, ctx);
        return readBack
          ? { message: `已在微信草稿箱重新打开，核对了标题、正文和 ${draft.content.images.length} 张图片。`, submissionId: readBack.id }
          : { failed: true, requiresReview: true, submissionId: draftId(editorPage),
            message: confirmed ? '微信已提示保存成功，但从草稿箱重新打开核对未完成。' : '微信保存结果待核对。请检查草稿箱，避免重传。' };
      }
      return confirmed
        ? { message: '微信页面确认已发表。', workUrl }
        : this.unconfirmed();
    } catch (error) {
      if (committing) return this.unconfirmed();
      if (error instanceof UserAction) throw error;
      throw new UserAction('微信页面操作未完成，请在公众号专用 Chrome 核对。');
    }
  }

  private unconfirmed(): QueueTaskResult {
    return { failed: true, requiresReview: true, message: '微信页面未明确返回结果。请到公众号草稿箱或发表记录核对，避免重复操作。' };
  }
}
