import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { BlogStudio } from '../../blog.js';
import type { ContentCollection } from '../../collection.js';
import { blogPublicationFields } from '../../collection.js';
import { UserAction } from '../../model.js';
import type { PublishQueue } from '../../queue.js';
import { wechatSettingsSchema } from '../../wechat-api.js';
import { articleHtml, loadWechatImages, MAX_WECHAT_CAPTION, wechatFieldsSchema, wechatFormatSchema, wechatSourceSchema } from '../../wechat-content.js';
import type { WechatContent } from '../../wechat-content.js';
import type { WechatPrepared, WechatPublisher } from '../../wechat.js';
import type { WechatBrowserPrepared } from '../../wechat.js';
import type { WechatBrowser } from '../../wechat-browser.js';
import type { HttpApp } from '../kernel.js';

const inputSchema = z.strictObject({
  source: wechatSourceSchema,
  format: wechatFormatSchema.optional(),
  fields: wechatFieldsSchema.optional(),
  channel: z.enum(['api', 'browser']).default('api'),
});
const submitSchema = z.strictObject({ previewId: z.uuid(), mode: z.enum(['draft', 'publish']) });
type Source = z.output<typeof wechatSourceSchema>;

export function registerWechatRoutes(app: HttpApp, deps: {
  publisher: WechatPublisher;
  browser?: WechatBrowser;
  blogs: BlogStudio;
  collection: ContentCollection;
  queue: PublishQueue;
  imageRoots: string[];
}) {
  const { publisher, blogs, collection, queue, imageRoots, browser } = deps;
  const previews = new Map<string, { source: Source; prepared: WechatPrepared | WechatBrowserPrepared; expiresAt: number }>();

  const loadSource = async (source: Source): Promise<WechatContent> => {
    if (source.type === 'blog') {
      const post = await blogs.get(source.id);
      if (!post) throw new UserAction('找不到原创 Blog，请先生成并保存图文卡片。');
      const paths = blogs.slidePaths(post);
      const images = await loadWechatImages(post.slides.map((name, index) => ({
        name, path: paths[index]!, url: `/api/blogs/${encodeURIComponent(post.id)}/slide/${encodeURIComponent(name)}?v=${post.updatedAt}`,
      })), imageRoots);
      return {
        key: `blog:${post.id}`, title: post.title, author: post.authorName,
        body: [post.subtitle, post.markdown].filter(Boolean).join('\n\n'),
        caption: blogPublicationFields(post).body,
        version: `blog:${post.updatedAt}`, defaultFormat: 'news', images,
      };
    }
    const item = collection.get(source.id);
    if (!item) throw new UserAction('找不到这条收藏素材。');
    const isBlog = item.sourceType === 'blog';
    const post = isBlog ? await blogs.get(item.sourceId) : null;
    const original = post ? blogPublicationFields(post) : null;
    return {
      key: isBlog ? `blog:${item.sourceId}` : `collection:${item.id}`,
      title: post && original?.title === item.title ? post.title : item.title,
      author: item.authorName || item.author || '',
      body: post && original?.body === item.body ? [post.subtitle, post.markdown].filter(Boolean).join('\n\n') : item.body,
      caption: item.body,
      version: `collection:${item.updatedAt}`, defaultFormat: isBlog ? 'news' : 'newspic',
      images: await loadWechatImages(item.images.filter(image => image.enabled).map(({ path, name }) => ({
        path, name, url: `/api/collection/image?path=${encodeURIComponent(path)}&v=${item.updatedAt}`,
      })), imageRoots),
    };
  };

  app.get('/api/wechat/settings', ctx => {
    ctx.json(200, { account: publisher.settings(), browserAccount: publisher.browserAccount() });
  });
  app.post('/api/wechat/settings', async ctx => {
    const settings = await ctx.body(wechatSettingsSchema);
    ctx.json(200, { account: publisher.configure(settings) });
  });
  app.post('/api/wechat/check', async ctx => {
    await ctx.body(z.strictObject({}));
    await publisher.check();
    ctx.json(200, { account: publisher.settings() });
  });
  app.post('/api/wechat/browser/open', async ctx => {
    await ctx.body(z.strictObject({}));
    if (!browser) throw new UserAction('公众号浏览器不可用。');
    await browser.open();
    ctx.json(200, { opened: true });
  });
  app.post('/api/wechat/browser/bind', async ctx => {
    await ctx.body(z.strictObject({}));
    if (!browser) throw new UserAction('公众号浏览器不可用。');
    ctx.json(200, { browserAccount: publisher.bindBrowser(await browser.bind()) });
  });
  app.post('/api/wechat/browser/recheck', async ctx => {
    const { source, format, fields, repairMissingImages } = await ctx.body(inputSchema.extend({
      repairMissingImages: z.boolean().default(false),
    }));
    if (!browser || !format || !fields) throw new UserAction('请提供需要核对的公众号预览。');
    const prepared = publisher.prepareBrowser(await loadSource(source), format, fields);
    ctx.json(200, await publisher.recheckBrowserDraft(browser, prepared, repairMissingImages));
  });

  app.post('/api/wechat/preview', async ctx => {
    const { source, format, fields, channel } = await ctx.body(inputSchema);
    const useBrowser = channel === 'browser';
    const account = useBrowser ? publisher.browserAccount() : publisher.settings();
    if (!account) throw new UserAction(useBrowser ? '请先在配置中心扫码并绑定公众号浏览器。' : '请先到系统设置连接微信公众号。');
    const content = await loadSource(source);
    const selectedFormat = format ?? content.defaultFormat;
    const saved = useBrowser ? publisher.browserFields(content, selectedFormat) : publisher.savedFields(content, selectedFormat);
    const defaults = {
      title: content.title.trim().slice(0, 64), author: content.author.trim().slice(0, 16),
      digest: '', body: (selectedFormat === 'news' ? content.body : content.caption).slice(0, 19_999), cover: 0,
    };
    const values = fields ?? saved ?? defaults;
    const preview = {
      account, channel, format: selectedFormat, fields: values,
      bodyLimit: selectedFormat === 'news' ? 19_999 : MAX_WECHAT_CAPTION,
      images: content.images.map(({ url, name }) => ({ url, name })),
      ...(useBrowser ? publisher.browserStatus(publisher.browserKey(content, selectedFormat))
        : publisher.status(publisher.key(content, selectedFormat))),
    };
    if (!fields) {
      ctx.json(200, preview);
      return;
    }
    const prepared = useBrowser ? publisher.prepareBrowser(content, selectedFormat, fields) : publisher.prepare(content, selectedFormat, fields);
    const previewId = randomUUID();
    const now = Date.now();
    for (const [id, entry] of previews) if (entry.expiresAt < now || previews.size >= 100) previews.delete(id);
    previews.set(previewId, { source, prepared, expiresAt: now + 10 * 60_000 });
    ctx.json(200, {
      ...preview, ...(useBrowser ? publisher.browserStatus(prepared.key, prepared.fingerprint) : publisher.status(prepared.key, prepared.fingerprint)), previewId,
      html: selectedFormat === 'news' ? articleHtml(values.body, content.images.map(image => image.url)) : undefined,
    });
  });

  app.post('/api/wechat/manual-result', async ctx => {
    const { previewId, ...review } = await ctx.body(z.strictObject({
      previewId:z.uuid(),result:z.enum(['published','not_published']),
      note:z.string().trim().max(500).optional(),workUrl:z.string().url().max(2048).optional(),
    }));
    const entry = previews.get(previewId);
    if (!entry || entry.expiresAt < Date.now()) throw new UserAction('请重新打开待核实稿件。');
    const prepared = entry.prepared;
    const content=await loadSource(entry.source);
    const latest='name' in prepared ? publisher.prepareBrowser(content,prepared.format,prepared.fields)
      : publisher.prepare(content,prepared.format,prepared.fields);
    if (latest.fingerprint !== prepared.fingerprint) throw new UserAction('当前账号或稿件已变更，请重新预览。');
    publisher.recordManualPublication(prepared, review);
    const published=review.result === 'published';
    queue.recordExternalReview(`wechat:${prepared.key}`,published,
      published ? '人工确认公众号已发表。' : '人工确认公众号未发表。',review.workUrl);
    previews.delete(previewId);
    ctx.json(200,{ok:true});
  });

  app.post('/api/wechat/submit', async ctx => {
    const { previewId, mode } = await ctx.body(submitSchema);
    const entry = previews.get(previewId);
    if (!entry || entry.expiresAt < Date.now()) throw new UserAction('预览已失效，请重新核对正文和图片。');
    const { prepared, source } = entry;
    const state = 'name' in prepared ? publisher.browserStatus(prepared.key) : publisher.status(prepared.key, prepared.fingerprint);
    if (state.problem) throw new UserAction(state.problem);
    if ('name' in prepared && !browser) throw new UserAction('公众号浏览器不可用。');
    if (mode === 'publish' && !('name' in prepared) && (!publisher.settings()?.canPublish || !('readyToPublish' in state && state.readyToPublish))) {
      throw new UserAction('请先检查发表权限，并同步当前版本到微信公众号草稿箱。');
    }
    previews.delete(previewId);
    const task = queue.enqueue({
      kind: 'name' in prepared
        ? (mode === 'publish' ? 'wechat_browser_publish' : 'wechat_browser_draft')
        : (mode === 'publish' ? 'wechat_publish' : 'wechat_draft'),
      title: prepared.fields.title, account: 'name' in prepared ? prepared.name : prepared.account.name,
      reviewKey:mode === 'publish' ? `wechat:${prepared.key}` : undefined,
      imageSummary: `${prepared.content.images.length} 张 · ${prepared.format === 'news' ? '图文文章' : '图片消息'}`,
      maxAutoRetries: 0,
    }, async taskCtx => {
      await taskCtx.checkpoint();
      const content = await loadSource(source);
      const latest = 'name' in prepared ? publisher.prepareBrowser(content, prepared.format, prepared.fields)
        : publisher.prepare(content, prepared.format, prepared.fields);
      if (latest.fingerprint !== prepared.fingerprint || latest.content.version !== prepared.content.version) {
        throw new UserAction('原始素材或公众号账号已变化，请重新预览。');
      }
      return 'name' in prepared ? publisher.runBrowser(browser!, prepared, mode, taskCtx) : publisher.run(prepared, mode, taskCtx);
    });
    ctx.json(200, { task, queue: queue.snapshot() });
  });

  app.post('/api/wechat/publication', async ctx => {
    const { publishId } = await ctx.body(z.strictObject({ publishId: z.string().min(1).max(128) }));
    ctx.json(200, await publisher.refresh(publishId));
  });
}
