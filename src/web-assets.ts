import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { UserAction } from './model.js';
import type { Content } from './model.js';

import { imageExtensions, videoExtensions } from './assets.js';
const DAY = 86_400_000;

export class WebAssets {
  private readonly staging: string;
  private lastCleanup = 0;
  constructor(private readonly root: string) { this.staging = join(root,'web-uploads'); }
  async upload(request: IncomingMessage) {
    let name;
    try {name=basename(decodeURIComponent(String(request.headers['x-file-name'] ?? '')));}
    catch {throw new UserAction('文件名无效。');}
    const extension = extname(name).toLowerCase();
    const max = imageExtensions.has(extension) ? 30*1024**2 : videoExtensions.has(extension) ? 4*1024**3 : 0;
    const size = Number(request.headers['content-length']);
    if (!max || !Number.isSafeInteger(size) || size<1 || size>max) throw new UserAction('素材为空、超出大小限制或格式不支持。');
    await mkdir(this.staging,{recursive:true,mode:0o700});
    if (Date.now()-this.lastCleanup > DAY) {
      this.lastCleanup=Date.now();
      for (const file of await readdir(this.staging)) {
        const path=join(this.staging,file);
        const info=await stat(path).catch(()=>null);
        if(info?.isFile() && Date.now()-info.mtimeMs > DAY) await rm(path,{force:true});
      }
    }
    const safeName = basename(name,extname(name)).slice(0,45).replace(/[^\p{L}\p{N}_ -]/gu,'_');
    const dest = join(this.staging,`${randomUUID()}-${safeName}${extension}`);
    const temp = dest+'.part';
    try {
      await pipeline(request,createWriteStream(temp,{mode:0o600,flags:'wx'}));
      if ((await stat(temp)).size!==size) throw new UserAction('素材上传不完整，请重试。');
      await rename(temp,dest);
      return {path:dest,name};
    } finally {await rm(temp,{force:true});}
  }
  async validate(content: Content) {
    const paths = content.kind==='video' ? [content.video] : [...content.images];
    if (content.kind!=='gallery' && content.cover) paths.push(content.cover);
    for (const path of paths) {
      const checked = await realpath(path).catch(()=>null);
      const folder = dirname(path);
      const known = folder === this.staging || folder === join(this.root,'assets');
      const actualDirectory = known ? await realpath(folder).catch(()=>null) : null;
      if (!checked || !actualDirectory || checked!==join(actualDirectory,basename(path))) {
        throw new UserAction('请从网页上传素材，或重新选择草稿已有的素材。');
      }
    }
  }
  async readImage(path: string): Promise<{ contentType: string; data: Buffer } | null> {
    const ext = extname(path).toLowerCase();
    if (!imageExtensions.has(ext)) return null;
    const checked = await realpath(path).catch(() => null);
    const folder = dirname(path);
    const known = folder === this.staging || folder === join(this.root, 'assets');
    const actualDirectory = known ? await realpath(folder).catch(() => null) : null;
    if (!checked || !actualDirectory || checked !== join(actualDirectory, basename(path))) return null;
    const data = await readFile(checked).catch(() => null);
    if (!data) return null;
    const mime: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
    };
    return { contentType: mime[ext] ?? 'application/octet-stream', data };
  }
}
