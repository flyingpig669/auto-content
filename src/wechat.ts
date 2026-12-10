import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { UserAction } from './model.js';
import type { QueueContext, QueueTaskResult } from './queue.js';
import { requiredField, WechatApi, WechatError, wechatSettingsSchema } from './wechat-api.js';
import type { WechatSettings } from './wechat-api.js';
import { articleHtml, hash, MAX_WECHAT_CAPTION, WechatImageEncoder, wechatFieldsSchema } from './wechat-content.js';
import type { WechatContent, WechatFields, WechatFormat, WechatImage } from './wechat-content.js';
import type { WechatBrowser } from './wechat-browser.js';

const receiptSchema = z.object({
  appId: z.string().optional(),
  browserDraftId: z.string().optional(),
  mediaId: z.string().optional(),
  publishId: z.string().optional(),
  publicationStatus: z.number().optional(),
  workUrl: z.string().optional(),
  pending: z.enum(['draft', 'publish']).optional(),
  manualReview:z.object({ result:z.enum(['published','not_published']), note:z.string().optional(), reviewedAt:z.number() }).optional(),
  fingerprint: z.string().optional(),
  remoteHash: z.string().optional(),
  sourceVersion: z.string().optional(),
  fields: wechatFieldsSchema.optional(),
  uploads: z.record(z.string(), z.string()).default({}),
});
type Receipt = z.output<typeof receiptSchema>;

const stateSchema = z.object({
  browserName: z.string().optional(),
  account: wechatSettingsSchema.extend({ appSecret: z.string().min(1) }).optional(),
  receipts: z.record(z.string(), receiptSchema).default({}),
});
type State = z.output<typeof stateSchema>;

export type WechatPrepared = {
  account: WechatSettings;
  content: WechatContent;
  format: WechatFormat;
  fields: WechatFields;
  key: string;
  fingerprint: string;
};
export type WechatBrowserPrepared = Omit<WechatPrepared, 'account'> & { name: string };

const normalize = (value: unknown) => typeof value === 'string' ? value : '';
function draftArticle(data: Record<string, unknown>) {
  const article = z.object({ news_item: z.array(z.record(z.string(), z.unknown())).length(1) }).safeParse(data);
  if (!article.success) throw new UserAction('无法读回单篇微信草稿，请到公众号后台核对。');
  return article.data.news_item[0]!;
}
function remoteFingerprint(article: Record<string, unknown>) {
  return hash(JSON.stringify([
    normalize(article.title), normalize(article.author), normalize(article.digest),
    normalize(article.content), normalize(article.thumb_media_id), article.image_info ?? null,
  ]));
}
function pendingMessage(pending: Receipt['pending']) {
  return pending === 'publish'
    ? '微信公众号发表请求结果待核对。请在公众号后台查看发表记录，避免重复提交。'
    : '微信公众号草稿写入结果待核对。请在公众号后台查看草稿箱，避免重复创建。';
}

export class WechatPublisher {
  private readonly path: string;
  private state: State;
  private checkedAccount?: WechatSettings;
  private canPublish = false;

  constructor(root: string, private readonly api = new WechatApi()) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.path = join(root, 'wechat-state.json');
    let raw = '{}';
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.state = stateSchema.parse(JSON.parse(raw));
  }

  private persist(state: State) {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.path);
      this.state = state;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private receipt(key: string) {
    return this.state.receipts[key] ?? { uploads: {} };
  }

  private save(key: string, receipt: Receipt) {
    this.persist({ ...this.state, receipts: { ...this.state.receipts, [key]: receipt } });
    return receipt;
  }

  settings() {
    const account = this.state.account;
    return account ? {
      name: account.name, appId: account.appId, allowPublish: account.allowPublish,
      canPublish: this.checkedAccount === account && this.canPublish,
    } : null;
  }

  configure(input: z.output<typeof wechatSettingsSchema>) {
    const previous = this.state.account;
    const appSecret = input.appSecret ?? (previous?.appId === input.appId ? previous.appSecret : '');
    if (!appSecret) throw new UserAction('请填写这个公众号的 AppSecret。');
    this.persist({ ...this.state, account: { ...input, appSecret } });
    this.checkedAccount = undefined;
    return this.settings();
  }

  browserAccount() {
    return this.state.browserName ? { name: this.state.browserName, canPublish: true } : null;
  }

  bindBrowser(name: string) {
    this.persist({ ...this.state, browserName: name });
    return this.browserAccount();
  }

  account() {
    if (!this.state.account) throw new UserAction('请先到系统设置连接微信公众号。');
    return this.state.account;
  }

  async check(account = this.account()) {
    const result = await this.api.check(account);
    this.checkedAccount = account;
    this.canPublish = result.canPublish;
    return result;
  }

  key(content: WechatContent, format: WechatFormat) {
    return hash(JSON.stringify([this.account().appId, content.key, format]));
  }

  savedFields(content: WechatContent, format: WechatFormat) {
    const receipt = this.receipt(this.key(content, format));
    return receipt.sourceVersion === content.version ? receipt.fields : undefined;
  }

  private validate(content: WechatContent, format: WechatFormat, fields: WechatFields) {
    if (!content.images.length) throw new UserAction('请先为公众号图文准备至少一张图片。');
    if (fields.cover >= content.images.length) throw new UserAction('请选择有效的封面图片。');
    if (format === 'newspic' && content.images.length > 20) {
      throw new UserAction('微信公众号图片消息最多 20 张，请在收藏中调整启用的图片。');
    }
    if (format === 'newspic' && fields.body.length > MAX_WECHAT_CAPTION) {
      throw new UserAction(`微信公众号图片说明最多 ${MAX_WECHAT_CAPTION} 字，请缩短说明。`);
    }
    if (format === 'news') articleHtml(fields.body, content.images.map(image => image.url));
  }

  prepare(content: WechatContent, format: WechatFormat, fields: WechatFields): WechatPrepared {
    this.validate(content, format, fields);
    const key = this.key(content, format);
    const fingerprint = this.fingerprint(key, content, fields);
    return { account: this.account(), content, format, fields, key, fingerprint };
  }

  private fingerprint(key: string, content: WechatContent, fields: WechatFields) {
    return hash(JSON.stringify([key, fields, content.images.map(image => [image.path, image.version])]));
  }

  browserKey(content: WechatContent, format: WechatFormat) {
    return hash(JSON.stringify(['browser', this.state.browserName, content.key, format]));
  }

  prepareBrowser(content: WechatContent, format: WechatFormat, fields: WechatFields): WechatBrowserPrepared {
    const name = this.state.browserName;
    if (!name) throw new UserAction('请先在配置中心扫码并绑定公众号浏览器。');
    this.validate(content, format, fields);
    const key = this.browserKey(content, format);
    return { name, content, format, fields, key, fingerprint: this.fingerprint(key, content, fields) };
  }

  browserStatus(key: string, fingerprint?: string) {
    const receipt = this.receipt(key);
    return {
      problem: receipt.pending ? pendingMessage(receipt.pending) : undefined,
      canReviewPublication:receipt.pending === 'publish', manualReview:receipt.manualReview,
      draftSaved: Boolean(receipt.mediaId),
      draftId: receipt.browserDraftId,
      canRecheckDraft: receipt.publicationStatus !== 0 && receipt.pending !== 'publish' &&
        Boolean(receipt.mediaId || receipt.pending === 'draft') &&
        (!fingerprint || !receipt.fingerprint || receipt.fingerprint === fingerprint),
      published: receipt.publicationStatus === 0,
      workUrl: receipt.workUrl,
      readyToPublish: Boolean(receipt.mediaId && receipt.fingerprint === fingerprint && !receipt.pending && receipt.publicationStatus !== 0),
    };
  }

  browserFields(content: WechatContent, format: WechatFormat) {
    const receipt = this.receipt(this.browserKey(content, format));
    return receipt.sourceVersion === content.version ? receipt.fields : undefined;
  }

  async runBrowser(browser: WechatBrowser, prepared: WechatBrowserPrepared, mode: 'draft' | 'publish', ctx: QueueContext) {
    const { key, name, fingerprint } = prepared;
    if (this.state.browserName !== name) throw new UserAction('公众号浏览器绑定已变化，请重新预览。');
    const receipt = this.receipt(key);
    if (receipt.pending) return { failed: true, requiresReview: true, message: pendingMessage(receipt.pending) };
    if (receipt.publicationStatus === 0) throw new UserAction('此稿件已通过公众号浏览器发表。');
    if (receipt.mediaId && receipt.fingerprint !== fingerprint) {
      throw new UserAction('当前预览与微信草稿不同。请核对已同步版本，或在公众号草稿箱编辑原稿。');
    }
    if (receipt.mediaId && mode === 'draft') return { message: '此版本已通过专用 Chrome 保存到公众号草稿箱。' };
    const result = await browser.run(
      { ...prepared, alreadySaved: Boolean(receipt.mediaId), savedDraftId: receipt.browserDraftId },
      mode, ctx, () => this.save(key, { ...receipt, pending: mode, fingerprint,
        fields: prepared.fields, sourceVersion: prepared.content.version }),
    );
    if (!result.failed) this.save(key, {
      ...receipt, fingerprint, fields: prepared.fields, sourceVersion: prepared.content.version,
      ...(mode === 'draft' ? { mediaId: 'browser-saved', browserDraftId: result.submissionId ?? undefined }
        : { publicationStatus: 0, workUrl: result.workUrl ?? undefined }),
    });
    else if (mode === 'draft' && result.submissionId && this.receipt(key).pending === 'draft') {
      this.save(key, { ...this.receipt(key), browserDraftId: result.submissionId });
    }
    return result;
  }

  async recheckBrowserDraft(browser: WechatBrowser, prepared: WechatBrowserPrepared, repairMissingImages = false) {
    const receipt = this.receipt(prepared.key);
    if (receipt.pending === 'publish' || receipt.publicationStatus === 0) {
      throw new UserAction('该稿件已进入发表流程，请核对公众号发表记录。');
    }
    if (receipt.fingerprint && receipt.fingerprint !== prepared.fingerprint) {
      throw new UserAction('当前版本与送往微信公众号的版本不一致。');
    }
    if (repairMissingImages && (prepared.format !== 'newspic' || (receipt.pending !== 'draft' && !receipt.mediaId))) {
      throw new UserAction('仅可补齐已有贴图草稿缺失的图片。');
    }
    const found = await browser.recheckDraft({ ...prepared, savedDraftId: receipt.browserDraftId }, repairMissingImages);
    if (!found) throw new UserAction('暂未从微信草稿箱核对到完整稿件，未重复上传。');
    this.save(prepared.key, { ...receipt, pending: undefined, mediaId: 'browser-saved',
      browserDraftId: found.id ?? receipt.browserDraftId, fingerprint: prepared.fingerprint,
      fields: prepared.fields, sourceVersion: prepared.content.version });
    return { draftId: found.id ?? receipt.browserDraftId, images: prepared.content.images.length, verified: true };
  }

  status(key: string, fingerprint?: string) {
    const receipt = this.receipt(key);
    return {
      draftSaved: Boolean(receipt.mediaId),
      publishId: receipt.publishId,
      canReviewPublication:receipt.pending === 'publish', manualReview:receipt.manualReview,
      published:receipt.publicationStatus === 0,
      publicationStatus: receipt.publicationStatus,
      workUrl: receipt.workUrl,
      problem: receipt.pending ? pendingMessage(receipt.pending) : undefined,
      readyToPublish: Boolean(receipt.mediaId && receipt.remoteHash &&
        receipt.fingerprint === fingerprint && !receipt.publishId && !receipt.pending),
    };
  }

  private async readDraft(account: WechatSettings, mediaId: string) {
    return draftArticle(await this.api.invoke(account, '/cgi-bin/draft/get', { media_id: mediaId }));
  }

  private async writeDraft(prepared: WechatPrepared, ctx: QueueContext): Promise<QueueTaskResult> {
    const { account, content, fields, fingerprint, format, key } = prepared;
    let receipt = this.receipt(key);
    let mediaId = receipt.mediaId;
    if (receipt.publishId) {
      throw new UserAction('此稿件已有发表记录，请在公众号后台查看。');
    }
    ctx.setStage('核对已有的微信公众号草稿…', 20);
    await ctx.checkpoint();
    if (mediaId) {
      const prior = await this.readDraft(account, mediaId).catch(error => {
        if (error instanceof WechatError && error.code === 40007) return null;
        throw error;
      });
      if (!prior) mediaId = undefined;
      else if (receipt.remoteHash && remoteFingerprint(prior) !== receipt.remoteHash) {
        throw new UserAction('微信草稿已在后台修改。请在公众号后台继续编辑或发表，避免覆盖已有修改。');
      } else if (receipt.fingerprint === fingerprint) {
        this.save(key, { ...receipt, remoteHash: remoteFingerprint(prior) });
        return { message: '同一版本已在微信公众号草稿箱，已读回核对。' };
      }
    }

    const encoder = new WechatImageEncoder();
    const uploads: Record<string, string> = {};
    const upload = async (image: WechatImage, inline: boolean) => {
      const imageKey = hash(JSON.stringify([image.path, image.version, inline]));
      await ctx.checkpoint();
      const stored = receipt.uploads[imageKey] ?? uploads[imageKey];
      if (stored) return uploads[imageKey] = stored;
      const form = await encoder.form(image, inline);
      await ctx.checkpoint();
      const data = inline
        ? await this.api.invoke(account, '/cgi-bin/media/uploadimg', form)
        : await this.api.invoke(account, '/cgi-bin/material/add_material', form, { type: 'image' });
      const value = requiredField(data, inline ? 'url' : 'media_id');
      if (inline && !allowedMediaUrl(value)) throw new UserAction('微信返回的正文图片地址无效。');
      uploads[imageKey] = value;
      receipt = this.save(key, { ...receipt, uploads: { ...receipt.uploads, [imageKey]: value } });
      return value;
    };

    let article: object;
    try {
      const addresses: string[] = [];
      for (const [index, image] of content.images.entries()) {
        ctx.setStage(`正在准备微信公众号图片 ${index + 1}/${content.images.length}…`, 25 + index * 48 / content.images.length);
        addresses.push(await upload(image, format === 'news'));
      }
      article = format === 'news' ? {
        article_type: format, title: fields.title, author: fields.author, digest: fields.digest,
        content: articleHtml(fields.body, addresses),
        thumb_media_id: await upload(content.images[fields.cover]!, false),
      } : {
        article_type: format, title: fields.title, content: fields.body,
        image_info: { image_list: addresses.map(image_media_id => ({ image_media_id })) },
      };
    } finally {
      await encoder.close();
    }

    ctx.setStage('正在写入微信公众号草稿箱…', 80);
    await ctx.checkpoint();
    if (this.account() !== account) throw new UserAction('微信公众号配置已变化，请重新预览。');
    this.save(key, { ...receipt, pending: 'draft' });
    try {
      if (mediaId) {
        const result = await this.api.invoke(account, '/cgi-bin/draft/update', { media_id: mediaId, index: 0, articles: article });
        if (result.errcode !== 0) throw new UserAction('微信草稿更新结果待核对。');
      } else {
        const result = await this.api.invoke(account, '/cgi-bin/draft/add', { articles: [article] });
        mediaId = requiredField(result, 'media_id');
      }
    } catch (error) {
      if (error instanceof WechatError) {
        this.save(key, receipt);
        throw error;
      }
      return { failed: true, requiresReview: true, message: pendingMessage('draft') };
    }
    const saved = this.save(key, { appId: account.appId, mediaId, fingerprint, sourceVersion: content.version, fields, uploads });
    ctx.setStage('正在读回核对微信公众号草稿…', 95);
    try {
      const remote = await this.readDraft(account, mediaId);
      if (remote.title !== fields.title) throw new UserAction('读回的微信草稿标题与预览有差异。');
      this.save(key, { ...saved, remoteHash: remoteFingerprint(remote) });
    } catch {
      return { failed: true, requiresReview: true, message: '微信已返回草稿 ID，读回核对未完成。请到公众号后台检查，或重新同步同一版本以读回核对。' };
    }
    return { message: `已${receipt.mediaId ? '同步' : '保存'}到微信公众号草稿箱，并已读回核对。` };
  }

  private async publish(prepared: WechatPrepared, ctx: QueueContext): Promise<QueueTaskResult> {
    const { account, key, fingerprint } = prepared;
    const receipt = this.receipt(key);
    if (!this.status(key, fingerprint).readyToPublish || !receipt.mediaId) {
      throw new UserAction('请先同步并核对当前版本的微信公众号草稿。');
    }
    ctx.setStage('检查公众号发表权限和草稿版本…', 25);
    await ctx.checkpoint();
    if (!(await this.check(account)).canPublish) throw new UserAction('此公众号未启用接口发表，请在公众号后台发表草稿。');
    const remote = await this.readDraft(account, receipt.mediaId);
    if (remoteFingerprint(remote) !== receipt.remoteHash) throw new UserAction('微信草稿在后台有改动，请在后台确认和发表。');
    ctx.setStage('正在向微信公众号提交发表…', 60);
    await ctx.checkpoint();
    if (this.account() !== account) throw new UserAction('微信公众号配置已变化，请重新预览。');
    this.save(key, { ...receipt, pending: 'publish' });
    let publishId;
    try {
      publishId = requiredField(await this.api.invoke(account, '/cgi-bin/freepublish/submit', { media_id: receipt.mediaId }), 'publish_id');
    } catch (error) {
      if (error instanceof WechatError) {
        this.save(key, receipt);
        throw error;
      }
      return { failed: true, requiresReview: true, message: pendingMessage('publish') };
    }
    this.save(key, { ...receipt, publishId });
    ctx.setStage('微信已接收，正在查询发表状态…', 90);
    try {
      const state = await this.refresh(publishId);
      return { ...state, submissionId: publishId };
    } catch {
      return { submissionId: publishId, message: '微信已接收发表请求，请回查发表状态。' };
    }
  }

  async run(prepared: WechatPrepared, mode: 'draft' | 'publish', ctx: QueueContext) {
    if (this.account() !== prepared.account) {
      throw new UserAction('微信公众号配置已变化，请重新预览。');
    }
    const pending = this.receipt(prepared.key).pending;
    if (pending) return { failed: true, requiresReview: true, message: pendingMessage(pending) };
    if (mode === 'publish' && !this.account().allowPublish) throw new UserAction('当前已关闭接口发表。');
    return mode === 'draft' ? this.writeDraft(prepared, ctx) : this.publish(prepared, ctx);
  }

  recordManualPublication(prepared: WechatPrepared | WechatBrowserPrepared, review: {
    result:'published' | 'not_published'; note?:string; workUrl?:string;
  }) {
    const receipt = this.receipt(prepared.key);
    if (receipt.pending !== 'publish' || receipt.fingerprint !== prepared.fingerprint) {
      throw new UserAction('发表待核实记录已变化，请重新打开原稿核对。');
    }
    const url = review.workUrl ? URL.parse(review.workUrl) : null;
    if (review.workUrl && (review.result !== 'published' || !url || url.origin !== 'https://mp.weixin.qq.com' ||
        url.username || url.password || !/^\/s(?:\/|$)/u.test(url.pathname))) {
      throw new UserAction('请输入微信公众号文章的完整链接。');
    }
    this.save(prepared.key, {
      ...receipt, pending:undefined,
      publicationStatus:review.result === 'published' ? 0 : undefined,
      workUrl:review.result === 'published' ? url?.href : undefined,
      publishId:review.result === 'published' ? receipt.publishId : undefined,
      manualReview:{result:review.result,note:review.note,reviewedAt:Date.now()},
    });
  }

  async refresh(publishId: string): Promise<QueueTaskResult> {
    const account = this.account();
    const entry = Object.entries(this.state.receipts).find(([, receipt]) =>
      receipt.appId === account.appId && receipt.publishId === publishId);
    if (!entry) throw new UserAction('找不到这条微信公众号发表记录。');
    const [key, receipt] = entry;
    if (receipt.manualReview?.result === 'published') return { workUrl:receipt.workUrl,message:'人工确认微信公众号已发表。' };
    if (receipt.workUrl) return { workUrl: receipt.workUrl, message: '微信公众号已发表。' };
    const data = await this.api.invoke(account, '/cgi-bin/freepublish/get', { publish_id: publishId });
    const status = data.publish_status;
    if (typeof status !== 'number') throw new UserAction('微信没有返回发表状态。');
    const result = z.object({ item: z.array(z.object({ article_url: z.string() })) }).safeParse(data.article_detail);
    const url = result.success ? result.data.item[0]?.article_url : undefined;
    const workUrl = status === 0 && url && URL.parse(url)?.origin === 'https://mp.weixin.qq.com' ? url : undefined;
    this.save(key, { ...receipt, publicationStatus: status, workUrl, pending:status === 0 ? undefined : receipt.pending });
    if (status === 0) return { workUrl, message: '微信公众号已发表。' };
    if (status === 1) return { message: '微信公众号正在处理发表，请稍后回查。' };
    return { failed: true, requiresReview: true, message: `微信发表未成功（状态 ${status}），请到公众号后台核对。` };
  }
}

function allowedMediaUrl(value: string) {
  const url = URL.parse(value);
  return url && ['https:', 'http:'].includes(url.protocol) &&
    (url.hostname === 'mmbiz.qpic.cn' || url.hostname === 'mmbiz.qlogo.cn');
}
