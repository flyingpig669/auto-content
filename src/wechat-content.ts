import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, relative } from 'node:path';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { z } from 'zod';
import { renderArticleMarkdown } from './blog.js';
import { UserAction } from './model.js';

export const wechatSourceSchema = z.strictObject({
  type: z.enum(['blog', 'collection']),
  id: z.string().regex(/^[a-zA-Z0-9_-]{4,100}$/u),
});

export const wechatFormatSchema = z.enum(['news', 'newspic']);
export type WechatFormat = z.output<typeof wechatFormatSchema>;
export const MAX_WECHAT_CAPTION = 1000;
export const wechatFieldsSchema = z.strictObject({
  title: z.string().trim().min(1, '请输入公众号文章标题。').max(64),
  author: z.string().trim().max(16),
  digest: z.string().trim().max(120),
  body: z.string().trim().min(1, '请输入公众号正文。').max(19_999),
  cover: z.number().int().min(0).max(29),
});

export type WechatFields = z.output<typeof wechatFieldsSchema>;

export type WechatImage = { path: string; version: string; size: number; url: string; name: string };
export type WechatContent = {
  key: string;
  title: string;
  author: string;
  body: string;
  caption: string;
  version: string;
  defaultFormat: WechatFormat;
  images: WechatImage[];
};

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function escapeAttribute(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function articleHtml(markdown: string, images: string[]) {
  const figures = images.map(url => `<p style="text-align:center"><img src="${escapeAttribute(url)}" style="max-width:100%;height:auto;" alt="文章配图"></p>`);
  const html = renderArticleMarkdown(markdown) + figures.join('');
  if (!html.trim() || html.length >= 20_000 || Buffer.byteLength(html) >= 1024 ** 2) {
    throw new UserAction('公众号图文正文转换后的 HTML 为空或超过微信限制，请缩短正文或减少配图。');
  }
  return html;
}

export async function loadWechatImages(
  inputs: Array<{ path: string; url: string; name: string }>, allowedRoots: string[],
) {
  const roots = await Promise.all(allowedRoots.map(root => realpath(root).catch(() => root)));
  return Promise.all(inputs.map(async input => {
    const path = await realpath(input.path).catch(() => null);
    if (!path || !roots.some(root => {
      const part = relative(root, path);
      return Boolean(part) && !part.startsWith('..') && !part.startsWith('/');
    })) throw new UserAction(`无法访问图片「${input.name}」，请在素材中重新选择。`);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size < 1 || info.size > 30 * 1024 ** 2) {
      throw new UserAction(`图片「${input.name}」不可用或过大。`);
    }
    return { ...input, path, size: info.size, version: `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
  }));
}

const mimeTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};

export class WechatImageEncoder {
  private browser?: Browser;

  async form(image: WechatImage, inline: boolean) {
    const ext = extname(image.path).toLowerCase();
    let mime = mimeTypes[ext];
    if (!mime) throw new UserAction(`图片「${image.name}」格式不受支持。`);
    const file = await readFile(image.path);
    const current = await stat(image.path);
    if (`${current.ino}:${current.size}:${current.mtimeMs}:${current.ctimeMs}` !== image.version) {
      throw new UserAction(`图片「${image.name}」已修改，请重新预览。`);
    }
    // Inline uploads accept JPG/PNG under 1 MB. Use the same Chrome runtime as Blog rendering.
    const limit = (inline ? 1 : 10) * 1024 ** 2;
    let blob = new Blob([new Uint8Array(file)], { type: mime });
    let filename = `image${ext}`;
    if (blob.size >= limit || !['image/jpeg', 'image/png'].includes(mime)) {
      this.browser ??= await chromium.launch({ channel: 'chrome', headless: true });
      const page = await this.browser.newPage();
      try {
        const data = await page.evaluate(async ({ source, limit }) => {
          const image = new Image();
          image.src = source;
          await image.decode();
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (!ctx) return '';
          for (const pixels of [1800, 1400, 1050, 800, 600]) {
            const ratio = Math.min(1, pixels / Math.max(image.width, image.height));
            canvas.width = Math.max(1, Math.round(image.width * ratio));
            canvas.height = Math.max(1, Math.round(image.height * ratio));
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            const result = canvas.toDataURL('image/jpeg', 0.85).split(',')[1] ?? '';
            if (result.length * 0.75 < limit) return result;
          }
          return '';
        }, { source: `data:${mime};base64,${file.toString('base64')}`, limit });
        if (!data) throw new UserAction(`图片「${image.name}」无法压缩到微信允许的大小。`);
        mime = 'image/jpeg';
        filename = 'image.jpg';
        blob = new Blob([new Uint8Array(Buffer.from(data, 'base64'))], { type: mime });
      } finally {
        await page.close();
      }
    }
    const form = new FormData();
    form.append('media', blob, filename);
    return form;
  }

  async close() {
    await this.browser?.close();
  }
}
