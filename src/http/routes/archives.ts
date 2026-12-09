import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import { composeGalleryContent, truncateUtf16 } from '../../automation.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, bilingualConfig, musicConfig, UserAction } from '../../model.js';
import type { PublishQueue } from '../../queue.js';
import { archiveCapture, archiveMatches, archiveTags, archiveTranslation, archiveUrl, maxCaptureBody } from '../../trends/archive.js';
import type { Archives } from '../../trends/archive.js';
import { canonicalPost } from '../../trends/search.js';
import type { Trends } from '../../trends/tools.js';
import { looksChinese, translateToChinese } from '../../trends/translator.js';
import type { XBrowser } from '../../trends/x-browser.js';
import type { HttpApp } from '../kernel.js';

const translatedImagesSchema = z.strictObject({
  translated: z.array(z.string().min(1).max(6 * 1024 ** 2)).min(1).max(30),
  translatedText: z.string().max(80_000).optional(),
});

const archiveAutoPublishSchema = z.strictObject({
  account: accountName.optional(),
  music: musicConfig.optional(),
  bilingual: bilingualConfig.optional(),
  visibility: z.enum(['public', 'friends', 'private', 'platform_default']).optional(),
  scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
  mode: z.enum(['auto', 'local']).optional(),
});

// Workbench tabs opened before the original-only release still read localized.length.
function archiveView<T extends object>(item: T) {
  return { ...item, translated: (item as { translated?: string[] }).translated ?? [], localized: [] };
}

export function registerArchiveRoutes(
  app: HttpApp,
  deps: {
    agent: DashboardAgent;
    archives: Archives;
    trends?: Trends;
    automation?: AutomationEngine;
    queue: PublishQueue;
    xBrowser?: Pick<XBrowser, 'open' | 'search' | 'status'> & Partial<Pick<XBrowser, 'capture'>>;
  },
) {
  const { agent, archives, trends, automation, xBrowser, queue } = deps;

  app.get('/api/trends/archives', async ctx => {
    ctx.json(200, (await archives.list(false)).map(archiveView));
  });

  app.get('/api/trends/archives/trash', async ctx => {
    ctx.json(200, (await archives.list(true)).map(archiveView));
  });

  app.get(/^\/api\/trends\/archives\/(\d{1,19})(?:\/(.+))?$/u, async ctx => {
    const id = ctx.params.id ?? '';
    const sub = ctx.params.sub;
    if (!sub) {
      const item = await archives.get(id);
      ctx.json(200, { item: item && archiveView(item), deleted: item ? null : await archives.deletionState(id) });
      return;
    }
    if (sub.startsWith('file/') || sub.startsWith('trash-file/')) {
      let name: string;
      try { name = decodeURIComponent(sub.slice(sub.indexOf('/') + 1)); }
      catch { throw new UserAction('无效的素材文件名。'); }
      const content = await archives.read(id, name, sub.startsWith('trash-file/'));
      if (content) {
        ctx.send(200, name.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8', content);
      }
    }
  }, ['id', 'sub']);

  app.post('/api/trends/archives/clear', async ctx => {
    const { permanent } = await ctx.body(z.strictObject({ permanent: z.boolean().default(false) }));
    if (!permanent && queue.hasActiveArchiveTask()) throw new UserAction('有 X 素材仍被发布任务使用，请先处理队列任务。');
    ctx.json(200, await archives.clear(permanent));
  });

  app.post('/api/trends/archives/translate-all', async ctx => {
    await ctx.body(z.strictObject({}));
    const list = await archives.list(false);
    const cfg = trends?.settings.getTranslationConfig();
    let translated = 0;
    let skipped = 0;
    let failed = 0;
    for (const summary of list) {
      const full = await archives.get(summary.id);
      if (!full || !full.text.trim()) { skipped++; continue; }
      if (full.translation?.text?.trim()) { skipped++; continue; }
      try {
        const res = await translateToChinese(full.text, full.language || '', cfg);
        if (res.text) {
          await archives.translate(full.id, {
            kind: res.provider === 'chinese' || looksChinese(full.language || '', full.text) ? 'chinese' : 'machine',
            text: res.text,
          });
          translated++;
        } else skipped++;
      } catch {
        failed++;
      }
    }
    ctx.json(200, { total: list.length, translated, skipped, failed });
  });

  app.post('/api/trends/archives/resolve-links', async ctx => {
    const { links } = await ctx.body(z.strictObject({
      links: z.string().trim().min(1, '请输入至少一条 X 原帖链接。').max(25_000),
    }));
    const entries = links.split(/[\s,，;；、]+/u).filter(Boolean);
    if (entries.length > 50) throw new UserAction('一次最多处理 50 条链接，请分批粘贴。');
    const seen = new Set<string>();
    const valid = [];
    const invalid = [];
    let duplicates = 0;
    for (const entry of entries) {
      const post = canonicalPost(entry);
      if (!post?.id) {
        invalid.push(entry);
        continue;
      }
      if (seen.has(post.id)) {
        duplicates++;
        continue;
      }
      seen.add(post.id);
      valid.push({ ...post, id: post.id });
    }
    const posts = await Promise.all(valid.map(async post => ({
      ...post,
      archived: Boolean(await archives.get(post.id)),
    })));
    ctx.json(200, { posts, invalid, duplicates });
  });

  app.post('/api/trends/archives/capture', async ctx => {
    const { url } = await ctx.body(archiveUrl);
    if (!xBrowser?.capture) throw new UserAction('专用 Chrome 截图服务不可用。');
    ctx.json(200, archiveView(await archives.capture(url, () => xBrowser.capture!(url))));
  });

  app.post('/api/trends/archives/import', async ctx => {
    const { url, originals, translated, translatedText, text, language, authorName, publishedAt } =
      await ctx.body(archiveCapture, maxCaptureBody);
    ctx.json(200, archiveView(await archives.capture(url, async () => ({
      text, language, authorName, publishedAt,
      originals: originals.map(image => Buffer.from(image, 'base64')),
      ...(translated?.length ? { translated: translated.map(image => Buffer.from(image, 'base64')) } : {}),
      ...(translatedText ? { translatedText } : {}),
    }))));
  });

  app.post(/^\/api\/trends\/archives\/(\d{1,19})\/(.+)$/u, async ctx => {
    const id = ctx.params.id ?? '';
    const sub = ctx.params.sub ?? '';
    if (sub === 'delete' || sub === 'restore' || sub === 'purge') {
      await ctx.body(z.strictObject({}));
      if (sub !== 'restore' && queue.hasActiveArchiveTask(id)) {
        throw new UserAction('素材仍被发布任务使用，请先处理原任务。');
      }
      ctx.json(200, await (sub === 'delete' ? archives.remove(id) : sub === 'restore' ? archives.restore(id) : archives.purge(id)));
      return;
    }
    if (sub === 'tags') {
      const { tags } = await ctx.body(archiveTags);
      ctx.json(200, archiveView(await archives.tags(id, tags)));
      return;
    }
    if (sub === 'matches') {
      const { keywords, snippet, searchKeywords } = await ctx.body(archiveMatches);
      ctx.json(200, await archives.matches(id, keywords, snippet, searchKeywords));
      return;
    }
    if (sub === 'translation' || sub === 'translation-auto') {
      ctx.json(200, archiveView(await archives.translate(id, await ctx.body(archiveTranslation), sub === 'translation-auto')));
      return;
    }
    if (sub === 'translated-images') {
      const { translated, translatedText } = await ctx.body(translatedImagesSchema, maxCaptureBody);
      const buffers = translated.map(image => Buffer.from(image, 'base64'));
      ctx.json(200, archiveView(await archives.saveTranslatedImages(id, buffers, translatedText)));
      return;
    }
    if (sub === 'open') {
      await ctx.body(z.strictObject({}));
      ctx.json(200, await archives.open(id));
      return;
    }
    if (sub === 'draft') {
      const { account, bilingual } = await ctx.body(z.strictObject({ account: accountName, bilingual: bilingualConfig.optional() }));
      const rule = automation ? automation.status().rule : null;
      ctx.json(200, await archives.draft(id, (item, images) => {
        if (rule) {
          return agent.douyin_save_draft({ account, content: composeGalleryContent(item, images, rule) });
        }
        const text = item.translation?.text || (item.language.startsWith('zh') ? item.text : '');
        const firstLine = text.split(/\r?\n/u).find(line => line.trim())?.trim() || `@${item.author} 的海外动态`;
        const title = truncateUtf16(firstLine, 20) || truncateUtf16(`@${item.author} 的海外动态`, 20);
        const description = text || '详见配图中文翻译。';
        return agent.douyin_save_draft({ account, content: { kind: 'gallery', title, description, topics: [], images, visibility: 'platform_default' } });
      }, bilingual ?? rule?.bilingual));
      return;
    }
    if (sub === 'auto-publish') {
      if (!automation) throw new UserAction('全自动发布服务不可用。');
      const options = await ctx.body(archiveAutoPublishSchema);
      ctx.json(200, await automation.autoPublishArchive(id, options));
    }
  }, ['id', 'sub']);
}
