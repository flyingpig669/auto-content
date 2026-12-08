import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { douyinCaption } from './douyin-caption.js';
import { UserAction } from './model.js';
import type { Content } from './model.js';

export const imageExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic']);
export const videoExtensions = new Set(['.mp4', '.mov', '.avi', '.webm', '.m4v', '.mkv']);

export async function importContent(root: string, content: Content): Promise<Content> {
  if (content.kind !== 'article' && content.description !== undefined) {
    content = { ...content, description: douyinCaption(content.description) || undefined };
  }
  const assets = join(root, 'assets');
  const stage = join(assets, randomUUID());
  await mkdir(stage, { recursive: true, mode: 0o700 });
  let ordinal = 0;
  async function importFile(source: string, extensions: Set<string>) {
    if (!isAbsolute(source)) throw new UserAction('素材须使用本地绝对路径。');
    const resolved = await realpath(source).catch(() => null);
    if (!resolved) throw new UserAction(`素材不可读取：${basename(source)}`);
    const metadata = await stat(resolved);
    const ext = extname(source).toLowerCase();
    if (!metadata.isFile() || metadata.size === 0 || !extensions.has(ext)) {
      throw new UserAction(`素材为空或文件类型不受支持：${basename(source)}`);
    }
    const temporary = join(stage, String(++ordinal));
    await copyFile(resolved, temporary);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(temporary)) hash.update(chunk);
    const name = basename(source, extname(source)).slice(0, 45).replace(/[^\p{L}\p{N}_ -]/gu, '_');
    const dest = join(assets, `${hash.digest('hex')}-${name}${ext}`);
    await rename(temporary, dest);
    return dest;
  }
  try {
    if (content.kind === 'video') {
      const video = await importFile(content.video, videoExtensions);
      const cover = content.cover && await importFile(content.cover, imageExtensions);
      return { ...content, video, cover };
    }
    const imported = [];
    for (const image of content.images) imported.push(await importFile(image, imageExtensions));
    if (content.kind === 'gallery') return { ...content, images: imported };
    const cover = content.cover && await importFile(content.cover, imageExtensions);
    return { ...content, images: imported, cover };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function verifyContent(root: string, content: Content) {
  const paths = content.kind === 'video' ? [content.video] : [...content.images];
  if (content.kind !== 'gallery' && content.cover) paths.push(content.cover);
  for (const asset of paths) {
    const expected = basename(asset).match(/^([a-f0-9]{64})-/)?.[1];
    try {
      if (!expected || await realpath(asset) !== join(await realpath(join(root, 'assets')), basename(asset))) throw new Error();
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(asset)) hash.update(chunk);
      if (hash.digest('hex') !== expected) throw new Error();
    } catch {
      throw new UserAction('本地素材已修改或丢失，请重新导入素材并确认草稿。');
    }
  }
}
