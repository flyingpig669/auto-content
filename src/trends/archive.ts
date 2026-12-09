import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import OpenCC from 'opencc-js/t2cn';
import { PNG } from 'pngjs';
import { UserAction } from '../model.js';
import { canonicalPost } from './search.js';
import { matchingKeywords } from './x-browser.js';

const execute=promisify(execFile);
const simplify=OpenCC.Converter({from:'t',to:'cn'});
const maxImage=4*1024**2;
export const maxCaptureBody=29*1024**2;
export const archiveId=z.string().regex(/^\d{1,19}$/u);
export const archiveUrl=z.strictObject({url:z.url().max(512)});
const matchWords=z.array(z.string().trim().min(1).max(70)).max(10);
export const archiveMatches=z.strictObject({keywords:matchWords,snippet:z.string().max(700),searchKeywords:matchWords.optional()});
export const archiveTags=z.strictObject({tags:z.array(z.string().trim().min(1).max(40)).max(20)});
export const archiveTranslation=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.enum(['machine','manual','chinese']),text:z.string().trim().min(1).max(80_000)}),
  z.strictObject({kind:z.literal('media'),text:z.literal('')}),
]);
const sourceInfo=z.strictObject({
  text:z.string().max(40_000),language:z.string().max(35),authorName:z.string().max(240),
  publishedAt:z.iso.datetime({offset:true}),
});
export const archiveCapture=sourceInfo.extend({
  url:z.url().max(512),
  originals:z.array(z.string().max(Math.ceil(maxImage/3)*4)).min(1).max(30),
  translated:z.array(z.string().max(Math.ceil(maxImage/3)*4)).max(30).optional(),
  translatedText:z.string().max(40_000).optional(),
  photos:z.array(z.string().max(Math.ceil(maxImage/3)*4)).max(4).optional(),
});
type Capture=z.output<typeof sourceInfo> & {originals:Buffer[];translated?:Buffer[];translatedText?:string};
type Translation=z.output<typeof archiveTranslation>;
export type Archive=z.output<typeof sourceInfo> & {
  id:string;url:string;author:string;tags:string[];originals:string[];translated?:string[];
  matchedKeywords?:string[];searchKeywords?:string[];translation:Translation|null;createdAt:number;
};
export type BilingualSelection = {
  imageMode?: 'auto' | 'both' | 'chinese_only' | 'original_only';
  maxTotalImages?: number;
};
export function selectBilingualImages(item: Pick<Archive, 'originals' | 'translated'>, options: BilingualSelection = {}) {
  const mode = options.imageMode ?? 'auto';
  const maxTotal = Math.max(1, Math.min(30, options.maxTotalImages ?? 9));
  const originals = item.originals ?? [];
  const translated = item.translated ?? [];
  if (!translated.length) return [...originals];
  if (mode === 'chinese_only') return [...translated];
  if (mode === 'original_only') return [...originals];
  if (mode === 'both') return [...translated, ...originals].slice(0, 30);
  // auto: 中文在前、英文在后；若图片合计超过阈值则默认只保留中文
  return translated.length + originals.length <= maxTotal
    ? [...translated, ...originals]
    : [...translated];
}
export function describeBilingualSelection(item: Pick<Archive, 'originals' | 'translated'>, options: BilingualSelection = {}) {
  const mode = options.imageMode ?? 'auto';
  const maxTotal = Math.max(1, Math.min(30, options.maxTotalImages ?? 9));
  const orig = item.originals?.length ?? 0;
  const zh = item.translated?.length ?? 0;
  if (!zh) return `仅发原版图（${orig} 张）`;
  if (mode === 'chinese_only') return `仅发中文图（${zh} 张 · 不附原版）`;
  if (mode === 'original_only') return `仅发原版图（${orig} 张）`;
  if (mode === 'both') return `中英双图（中文 ${zh} + 原版 ${orig}）`;
  return zh + orig <= maxTotal
    ? `中英双图（中文 ${zh} + 原版 ${orig}）`
    : `仅发中文图（${zh} 张 · 超过 ${maxTotal} 张上限）`;
}

async function padScreenshot(image: Buffer) {
  if (image.length<45 || image.length>maxImage || image.subarray(0,8).toString('hex')!=='89504e470d0a1a0a' ||
      image.subarray(12,16).toString()!=='IHDR' || image.subarray(-8,-4).toString()!=='IEND' ||
      image.readUInt32BE(16)<1 || image.readUInt32BE(16)>6000 || image.readUInt32BE(20)<1 || image.readUInt32BE(20)>6000) {
    throw new UserAction('截图不是有效的 PNG，或超出归档尺寸。');
  }
  let original: PNG;
  try {
    original = await new Promise<PNG>((resolve, reject) => new PNG().parse(image, (error, parsed) =>
      error ? reject(error) : resolve(parsed)));
  } catch {
    throw new UserAction('截图不是有效的 PNG，或超出归档尺寸。');
  }
  const padding = Math.max(1, Math.round(original.width * 0.06));
  const padded = new PNG({ width: original.width + 2 * padding, height: original.height });
  padded.data.fill(Buffer.from([0, 0, 0, 255]));
  PNG.bitblt(original, padded, 0, 0, original.width, original.height, padding, 0);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    padded.on('data', (chunk: Buffer) => chunks.push(chunk));
    padded.once('error', reject);
    padded.once('end', () => resolve(Buffer.concat(chunks)));
    padded.pack();
  });
}
function sourceOf(url:string) {
  const post=canonicalPost(url);
  if(!post?.id) throw new UserAction('无效的 X 原帖地址。');
  return {id:post.id,url:post.url,author:new URL(post.url).pathname.split('/')[1] ?? 'i'};
}
const imageName=(prefix:string,index:number)=>`${prefix}-${String(index+1).padStart(2,'0')}.png`;
const missing=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';

export class Archives {
  private root:string;
  private trash:string;
  private pending=new Map<string,Promise<unknown>>();
  constructor(path:string) {
    this.root=join(path,'archives');
    this.trash=join(this.root,'.trash');
  }
  private directory(id:string,trashed=false) {
    if(!archiveId.safeParse(id).success) throw new UserAction('无效的素材编号。');
    return join(trashed ? this.trash : this.root,id);
  }
  private serial<T>(id:string,work:()=>Promise<T>) {
    const operation=(this.pending.get(id) ?? Promise.resolve()).catch(()=>{}).then(work);
    this.pending.set(id,operation);
    const clear=()=>{if(this.pending.get(id)===operation) this.pending.delete(id);};
    void operation.then(clear,clear);
    return operation;
  }
  private async ensureDirectory(path:string) {
    if(!(await lstat(path)).isDirectory()) throw new UserAction('素材目录无效。');
  }
  private async safeDirectory(id:string,trashed=false) {
    const path=this.directory(id,trashed);
    await this.ensureDirectory(this.root);
    if(trashed) await this.ensureDirectory(this.trash);
    await this.ensureDirectory(path);
    return path;
  }
  async get(id:string,trashed=false):Promise<Archive|null> {
    try {
      const path=await this.safeDirectory(id,trashed);
      return JSON.parse((await this.file(path,'归档.json')).toString('utf8')) as Archive;
    } catch(error) { if(missing(error)) return null; throw error; }
  }
  async deletionState(id:string) {
    try {
      await this.safeDirectory(id,true);
      return 'trashed' as const;
    } catch(error) { if(missing(error)) return null; throw error; }
  }
  remove(id:string) {
    return this.serial(id,async()=>{
      if(await this.deletionState(id)) return {ok:true};
      await this.require(id);
      const source=await this.safeDirectory(id);
      await mkdir(this.trash,{mode:0o700}).catch(error=>{
        if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
      });
      await this.ensureDirectory(this.trash);
      await rename(source,this.directory(id,true));
      return {ok:true};
    });
  }
  restore(id:string) {
    return this.serial(id,async()=>{
      if(await this.get(id)) return {ok:true};
      if(await this.deletionState(id)!=='trashed') throw new UserAction('回收站里找不到可恢复的素材。');
      await rename(await this.safeDirectory(id,true),this.directory(id));
      return {ok:true};
    });
  }
  purge(id:string) {
    return this.serial(id,async()=>{
      if(await this.deletionState(id)!=='trashed') {
        if(await this.get(id)) throw new UserAction('请先把素材移到回收站。');
        return {ok:true};
      }
      const folder=await this.safeDirectory(id,true);
      const pending=join(this.trash,'.purge-'+randomUUID());
      try {
        await rename(folder,pending);
        await rm(pending,{recursive:true,force:true,maxRetries:2});
      } catch {
        if(await lstat(pending).catch(()=>null)) await rename(pending,folder);
        throw new UserAction('素材文件暂时无法完全删除，请重试永久删除。');
      }
      return {ok:true};
    });
  }
  async clear(permanent = false) {
    const items = await this.list(permanent);
    let removed = 0;
    for (const item of items) {
      if (permanent) await this.purge(item.id);
      else await this.remove(item.id);
      removed++;
    }
    return { removed };
  }
  async require(id:string) {
    const item=await this.get(id);
    if(!item) throw new UserAction('请先保存原帖截图。');
    return item;
  }
  async list(trashed=false) {
    const folder=trashed ? this.trash : this.root;
    const dirs=await this.ensureDirectory(this.root).then(async()=>{
      if(trashed) await this.ensureDirectory(this.trash);
      return readdir(folder,{withFileTypes:true});
    }).catch(error=>{
      if(missing(error)) return [];
      throw error;
    });
    const items=await Promise.all(dirs.filter(dir=>dir.isDirectory() && archiveId.safeParse(dir.name).success)
      .map(dir=>this.get(dir.name,trashed)));
    return items.filter(item=>item!==null).sort((a,b)=>b.createdAt-a.createdAt).map(item=>({
      id:item.id,url:item.url,author:item.author,authorName:item.authorName,publishedAt:item.publishedAt,
      language:item.language ?? '',tags:item.tags,originals:item.originals,translated:item.translated ?? [],
      matchedKeywords:item.matchedKeywords ?? [],searchKeywords:item.searchKeywords ?? [],translation:item.translation?.kind ?? null,excerpt:(item.translation?.text || item.text).slice(0,160),
    }));
  }
  capture(url:string,load:()=>Promise<Capture>) {
    const link=sourceOf(url);
    return this.serial(link.id,async()=>{
      const existing=await this.get(link.id);
      if(existing) {
        // 若已有素材缺少中文翻译截图或中文译文，允许原地补抓补写
        const hasTranslated = Boolean(existing.translated?.length);
        const hasTranslationText = Boolean(existing.translation?.text);
        if (hasTranslated && hasTranslationText) return existing;
        const {translated=[],translatedText} = await load();
        if (!translated.length && !translatedText?.trim()) return existing;
        if (translated.length > 30) throw new UserAction('中文翻译截图超过归档限制。');
        const folder = await this.safeDirectory(link.id);
        let updated: Archive = { ...existing };
        if (!hasTranslated && translated.length) {
          const translatedNames = translated.map((_, i) => imageName('中文', i));
          for (const [index, name] of translatedNames.entries()) {
            await this.write(folder, name, await padScreenshot(translated[index]!));
          }
          updated = { ...updated, translated: translatedNames };
        }
        if (!hasTranslationText && translatedText?.trim()) {
          updated = { ...updated, translation: { kind: 'machine', text: simplify(translatedText.trim()) } };
        }
        await this.record(folder, updated);
        return updated;
      }
      const trashed=await this.get(link.id,true);
      if(trashed) {
        await rename(await this.safeDirectory(link.id,true),this.directory(link.id));
        return trashed;
      }
      const {originals,translated=[],translatedText,...source}=await load();
      const data=sourceInfo.safeParse(source);
      if(!data.success || originals.length<1 || originals.length>30 || translated.length>30)
        throw new UserAction('X 原帖截图数据不完整或超过归档限制。');
      const translatedNames=translated.map((_,i)=>imageName('中文',i));
      const cleanTranslatedText=translatedText?.trim() ? simplify(translatedText.trim()) : '';
      const item:Archive={...data.data,...link,tags:[],originals:originals.map((_,i)=>imageName('原版',i)),
        ...(translatedNames.length ? {translated:translatedNames} : {}),
        translation:cleanTranslatedText ? {kind:'machine',text:cleanTranslatedText} : null,createdAt:Date.now()};
      await mkdir(this.root,{recursive:true,mode:0o700});
      if(!(await lstat(this.root)).isDirectory()) throw new UserAction('归档目录无效。');
      const temp=join(this.root,'.capture-'+randomUUID());
      await mkdir(temp,{mode:0o700});
      try {
        for(const [index,name] of item.originals.entries()) {
          await writeFile(join(temp,name),await padScreenshot(originals[index]!),{flag:'wx',mode:0o600});
        }
        for(const [index,name] of translatedNames.entries()) {
          await writeFile(join(temp,name),await padScreenshot(translated[index]!),{flag:'wx',mode:0o600});
        }
        await this.record(temp,item);
        await rename(temp,this.directory(link.id));
      } finally {await rm(temp,{recursive:true,force:true});}
      return item;
    });
  }
  translate(id:string,translation:Translation,onlyPending=false) {
    if(translation.kind!=='media') translation={...translation,text:simplify(translation.text)};
    return this.serial(id,async()=>{
      const item=await this.require(id);
      if(item.translation && (onlyPending || (item.translation.text===translation.text && item.translation.kind===translation.kind))) return item;
      const updated={...item,translation};
      await this.record(await this.safeDirectory(id),updated);
      return updated;
    });
  }
  saveTranslatedImages(id: string, images: Buffer[], translatedText?: string) {
    return this.serial(id, async () => {
      if (!images.length || images.length > 30) throw new UserAction('中文翻译截图数量必须在 1 到 30 张之间。');
      const item = await this.require(id);
      const folder = await this.safeDirectory(id);
      const padded: Buffer[] = [];
      for (const image of images) padded.push(await padScreenshot(image));
      const names = images.map((_, i) => imageName('中文', i));
      for (const [index, name] of names.entries()) {
        await this.write(folder, name, padded[index]!);
      }
      for (const old of (item.translated ?? []).slice(names.length)) {
        await rm(join(folder, old), { force: true }).catch(() => {});
      }
      const clean = translatedText?.trim() ? simplify(translatedText.trim()) : '';
      const updated: Archive = {
        ...item,
        translated: names,
        ...(clean ? { translation: { kind: 'machine', text: clean } } : {}),
      };
      await this.record(folder, updated);
      return updated;
    });
  }
  matches(id:string,keywords:string[],snippet:string,searchKeywords:string[]=[]) {
    return this.serial(id,async()=>{
      const item=await this.require(id);
      const matched=matchingKeywords(item.text+'\n'+snippet,keywords);
      const existing=item.matchedKeywords ?? [];
      const combined=[...new Set([...existing,...matched])].slice(-100);
      const priorSearch=item.searchKeywords ?? [];
      const sources=[...new Set([...priorSearch,...searchKeywords.filter(word=>keywords.includes(word))])].slice(-100);
      if(combined.some(keyword=>!existing.includes(keyword)) || sources.some(keyword=>!priorSearch.includes(keyword))) {
        await this.record(await this.safeDirectory(id),{...item,matchedKeywords:combined,searchKeywords:sources});
      }
      return {matched};
    });
  }
  tags(id:string,tags:string[]) {
    return this.serial(id,async()=>{
      const item=await this.require(id);
      const updated={...item,tags:[...new Set(tags)]};
      await this.record(await this.safeDirectory(id),updated);
      return updated;
    });
  }
  async open(id:string) {
    await this.require(id);
    await execute('/usr/bin/open',[await this.safeDirectory(id)]);
    return {ok:true};
  }
  private async file(directory:string,name:string) {
    const path=join(directory,name);
    if(!(await lstat(path)).isFile()) throw new UserAction('素材文件无效。');
    return readFile(path);
  }
  read(id:string,name:string,trashed=false) {
    return this.serial(id,async()=>{
      const item=await this.get(id,trashed);
      if(!item || !['文案.txt',...item.originals,...(item.translated ?? [])].includes(name)) return null;
      return this.file(await this.safeDirectory(id,trashed),name);
    });
  }
  draft<T>(id:string,save:(item:Archive,images:string[])=>Promise<T>,bilingual:BilingualSelection={}) {
    return this.serial(id,async()=>{
      const item=await this.require(id);
      const path=await this.safeDirectory(id);
      const chosen=selectBilingualImages(item,bilingual);
      if((await Promise.all(chosen.map(name=>lstat(join(path,name))))).some(info=>!info.isFile()))
        throw new UserAction('原帖截图文件无效。');
      return save(item,chosen.map(name=>join(path,name)));
    });
  }
  private async write(folder:string,name:string,value:string|Buffer) {
    const temp=join(folder,'.write-'+randomUUID());
    try {
      await writeFile(temp,value,{mode:0o600,flag:'wx'});
      await rename(temp,join(folder,name));
    } finally { await rm(temp,{force:true}); }
  }
  private async record(folder:string,item:Archive) {
    const date=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'})
      .format(new Date(item.publishedAt));
    const label=item.translation?.kind==='machine' ? '简体中文（机器译文）' : '简体中文';
    const copy=['X 原帖',item.url,`作者  ${item.authorName ? item.authorName+' ' : ''}@${item.author}`,
      `时间  ${date}（北京时间）`,`标签  ${item.tags.join('，') || '无'}`,`命中关键词  ${item.matchedKeywords?.join('，') || '无可核实的匹配词'}`,
      ...(item.searchKeywords?.length ? [`搜索来源词  ${item.searchKeywords.join('，')}`] : []),'','原文',item.text || '原帖无纯文字。',
      '',label,item.translation?.text || (item.translation?.kind==='media' ? '原帖无纯文字。' : '待生成'), ''].join('\n');
    await this.write(folder,'文案.txt',copy);
    await this.write(folder,'归档.json',JSON.stringify(item,null,2));
  }
}
