import { chromium } from 'playwright';
import { readlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { z } from 'zod';
import { UserAction } from '../model.js';
import { canonicalPost } from './search.js';
import type { TranslationRuntimeConfig } from './settings.js';
import { translateToChinese } from './translator.js';

const word = z.string().trim().min(1).max(70).refine(value => /[^"\\\s]/u.test(value));
const threshold=z.number().int().nonnegative().max(1_000_000_000);
const handle=z.string().trim().regex(/^@?[a-zA-Z0-9_]{1,15}$/u,'请输入有效的 X 用户名。');
export const xSearchForm = z.strictObject({
  keywords:z.array(word).min(1).max(10),
  match:z.enum(['all','any']).optional(),
  hours:z.union([z.literal(6),z.literal(12),z.literal(24)]).default(24),
  sort:z.enum(['hot','latest','top']).default('hot'),
  minEngagement:threshold.default(0),
  concurrency:z.number().int().min(1).max(3).default(2),
  excludeKeywords:z.array(word).max(10).optional(),
  minLikes:threshold.optional(),
  minReposts:threshold.optional(),
  minReplies:threshold.optional(),
  fromAccount:handle.optional(),
  toAccount:handle.optional(),
  media:z.enum(['images','videos','links','media']).optional(),
  excludeReplies:z.boolean().optional(),
  excludeReposts:z.boolean().optional(),
  excludeLinks:z.boolean().optional(),
  language:z.string().regex(/^[a-z]{2}$/).optional(),
  limit:z.number().int().min(1).max(50).default(20),
}).refine(input=>!(input.toAccount && input.excludeReplies),'搜索发给某账号的帖子时，请允许回复。')
  .refine(input=>!(input.media==='links' && input.excludeLinks),'请仅选择一个外链筛选条件。');
export type XSearchInput = z.output<typeof xSearchForm>;

export type XSession = {
  state:'not_checked'|'needs_login'|'connected'|'unavailable'|'browser_busy';
  handle:string|null;
  message:string;
};

type Metrics = { likes:number|null; reposts:number|null; replies:number|null; quotes:number|null; impressions:number|null };
type Result = {id:string; url:string; author:string; snippet:string; publishedAt:string;
  metrics:Metrics; engagement:number|null};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const browserBusy: XSession = {
  state:'browser_busy',
  handle:null,
  message:'专用 Chrome 仍在运行。若 X 已登录，请在该 Chrome 窗口按 ⌘Q 退出，再检查登录状态。',
};
const datePart = (time: number) => new Date(time).toISOString().slice(0,10);
function searchWindow(input:XSearchInput,end:number) {
  return {start:end-input.hours*HOUR,end};
}
const exact=(text:string)=>`"${text.replace(/["\\]/gu,' ').replace(/\s+/gu,' ').trim()}"`;
export function xQuery(input:XSearchInput,keyword:string,end=Date.now(),useDateOperators=true) {
  const {start}=searchWindow(input,end);
  const dates=useDateOperators ? [`since:${datePart(start)}`,`until:${datePart(end+DAY)}`] : [];
  const excluded=[...new Set(input.excludeKeywords ?? [])].map(text=>'-'+exact(text));
  const query=[exact(keyword),...excluded,...dates,
    input.language && `lang:${input.language}`,
    input.minLikes && `min_faves:${input.minLikes}`,
    input.minReposts && `min_retweets:${input.minReposts}`,
    input.minReplies && `min_replies:${input.minReplies}`,
    input.fromAccount && `from:${input.fromAccount.replace(/^@/u,'')}`,
    input.toAccount && `to:${input.toAccount.replace(/^@/u,'')}`,
    input.media && `filter:${input.media}`,
    input.excludeReplies && '-filter:replies',input.excludeReposts && '-filter:retweets',
    input.excludeLinks && '-filter:links',
  ].filter(Boolean).join(' ');
  return {query,start,end};
}

const metricText = z.string().max(32).nullable();
const xRow = z.strictObject({
  href:z.string().max(512).optional(), date:z.string().max(64).nullish(), text:z.string().max(700),
  likes:metricText, reposts:metricText, replies:metricText, quotes:metricText, impressions:metricText,
});
const chromeBatch=z.strictObject({keyword:word,rows:z.array(xRow).max(100)});
const chromeResultBase=z.strictObject({
  input:xSearchForm,
  asOf:z.number().int().refine(value => {
    const now = Date.now();
    return now-20*60_000 <= value && value <= now;
  },'这次搜索的时间窗口已过期，请重新搜索。'),
});
export const xBrowserResults=z.union([
  chromeResultBase.extend({batches:z.array(chromeBatch).min(1).max(10)}),
  chromeResultBase.extend({rows:z.array(xRow).max(400)}),
]);

export function xSearchAddress(input:XSearchInput,keyword:string,origin='https://x.com',asOf=Date.now(),useDateOperators=true) {
  const url=new URL('/search',origin);
  url.searchParams.set('q',xQuery(input,keyword,asOf,useDateOperators).query);
  url.searchParams.set('src','typed_query');
  if(input.sort!=='top') url.searchParams.set('f','live');
  return url.href;
}

export function xSearchPlan(input:XSearchInput,origin='https://x.com',asOf=Date.now()) {
  const queries=[...new Map(input.keywords.map(keyword=>[exact(keyword).normalize('NFKC').toLowerCase(),keyword])).values()]
    .map(keyword=>({keyword,url:xSearchAddress(input,keyword,origin,asOf),
      retryUrl:xSearchAddress(input,keyword,origin,asOf,false)}));
  return {asOf,queries};
}

function normalizeRows(rows: z.output<typeof xRow>[]) {
  return rows.flatMap<Result>(row => {
    const link = row.href && canonicalPost(row.href);
    if (!link || !link.id || !row.date) return [];
    const metrics = {likes:parseCounter(row.likes),reposts:parseCounter(row.reposts),replies:parseCounter(row.replies),
      quotes:parseCounter(row.quotes),impressions:parseCounter(row.impressions)};
    const heat = [metrics.likes,metrics.reposts,metrics.replies];
    return [{...link,id:link.id,author:link.url.split('/')[3] ?? '',publishedAt:row.date,snippet:row.text,
      metrics,engagement:heat.every(value=>value===null) ? null : heat.reduce<number>((n,v)=>n+(v ?? 0),0)}];
  });
}

function withinWindow(post: Result, start: number, end: number) {
  const published = Date.parse(post.publishedAt);
  return published >= start && published <= end;
}

function matchesHeat(post:Result,input:XSearchInput) {
  return (post.engagement ?? 0)>=input.minEngagement &&
    (post.metrics.likes ?? 0)>=(input.minLikes ?? 0) &&
    (post.metrics.reposts ?? 0)>=(input.minReposts ?? 0) &&
    (post.metrics.replies ?? 0)>=(input.minReplies ?? 0);
}

export function matchingKeywords(text: string, keywords: string[]) {
  const normalize=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
  const haystack=normalize(text);
  return [...new Set(keywords)].filter(keyword=>normalize(keyword) && haystack.includes(normalize(keyword)));
}

type SearchBatch={keyword:string;posts:Result[]};

function responseFor(batches:SearchBatch[],input:XSearchInput,asOf:number,provider:'x_browser'|'x_chrome',origin?:string) {
  const {start,end}=searchWindow(input,asOf);
  const posts=new Map<string,Result & {searchKeywords:string[];matchedKeywords:string[]}>();
  for(const {keyword,posts:sample} of batches) {
    for(const post of sample) {
      const prior=posts.get(post.id);
      const preferred=prior && (prior.engagement ?? -1)>(post.engagement ?? -1) ? prior : post;
      posts.set(post.id,{...preferred,
        snippet:(prior?.snippet.length ?? 0)>post.snippet.length ? prior!.snippet : post.snippet,
        searchKeywords:[...new Set([...(prior?.searchKeywords ?? []),...(keyword ? [keyword] : [])])],
        matchedKeywords:[...new Set([...(prior?.matchedKeywords ?? []),...matchingKeywords(post.snippet,input.keywords)])],
      });
    }
  }
  const recent=[...posts.values()].filter(post=>withinWindow(post,start,end));
  const list=recent.filter(post=>matchesHeat(post,input));
  if(input.sort==='hot') list.sort((a,b)=>(b.engagement ?? -1)-(a.engagement ?? -1) || Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  if(input.sort==='latest') list.sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  const searchLinks=xSearchPlan(input,origin,asOf).queries;
  const counts=new Map(batches.map(({keyword,posts})=>[keyword,new Set(posts.filter(post=>
    withinWindow(post,start,end) && matchesHeat(post,input)).map(post=>post.id)).size]));
  const keywordResults=searchLinks.map(({keyword})=>({keyword,matches:counts.get(keyword) ?? null}));
  return {provider,results:list.slice(0,input.limit),sampled:posts.size,inWindow:recent.length,
    withHeat:recent.filter(post=>post.engagement!==null).length,matched:list.length,searchLinks,keywordResults,searchUrl:searchLinks[0]!.url,
    basis:input.sort==='hot' ? '合并各关键词的 X 最新结果，按可读取的点赞、转发和回复之和排序。'
      : input.sort==='top' ? '按关键词依次合并 X 的热门结果。' : '合并各关键词的结果后，按发帖时间从新到旧排列。'};
}

export function collectChromeResults(data:z.output<typeof xBrowserResults>) {
  const {input,asOf}=data;
  const batches='batches' in data ? data.batches.filter(batch=>input.keywords.includes(batch.keyword))
    : [{keyword:input.keywords.length===1 ? input.keywords[0]! : '',rows:data.rows}];
  return responseFor(batches.map(({keyword,rows})=>({keyword,posts:normalizeRows(rows)})),input,asOf,'x_chrome');
}

export function parseCounter(text: string | null) {
  if (text === null) return null;
  const matched = text.normalize('NFKC').trim().match(/^(\d[\d,]*(?:\.\d+)?)\s*(K|M|B|万|亿)?\s*$/iu);
  if (!matched?.[1]) return null;
  const unit = matched[2]?.toUpperCase() ?? '';
  const multiple = {K:1e3,M:1e6,B:1e9,'万':1e4,'亿':1e8}[unit] ?? 1;
  const value = Number(matched[1].replaceAll(',','')) * multiple;
  return Number.isSafeInteger(Math.round(value)) ? Math.round(value) : null;
}

export class XBrowser {
  private context?: BrowserContext;
  private pending: Promise<unknown> = Promise.resolve();
  private closing = false;
  private lastState: XSession = {state:'not_checked',handle:null,message:'请连接 X 账号。'};
  constructor(
    private readonly profile: string,
    private readonly options: { origin?:string; headless?:boolean; getTranslationConfig?: () => TranslationRuntimeConfig } = {},
  ) {}
  private get origin() { return this.options.origin ?? 'https://x.com'; }
  private isX(url: string) {
    const parsed = new URL(url);
    return parsed.origin === this.origin || (!this.options.origin && parsed.protocol === 'https:' &&
      ['www.x.com','lite.x.com'].includes(parsed.hostname));
  }
  private enqueue<T>(fn: () => Promise<T>) {
    const result = this.pending.catch(() => {}).then(() => {
      if (this.closing) throw new UserAction('X 浏览器正在关闭。');
      return fn();
    });
    this.pending = result;
    return result;
  }
  private async profileInUse() {
    const lock = await readlink(join(this.profile,'SingletonLock')).catch(()=>null);
    const pid = Number(lock?.match(/-(\d+)$/u)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid,0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  private async page() {
    const active = this.context;
    if (active) return active.pages()[0] ?? await active.newPage();
    if (await this.profileInUse()) throw new UserAction(browserBusy.message);
    const created = await chromium.launchPersistentContext(this.profile,{
      channel:'chrome',headless:this.options.headless ?? false,locale:'en-US',timezoneId:'Asia/Shanghai',
    }).catch(error => {
      if (error instanceof Error && /ProcessSingleton|SingletonLock|profile.*already in use/iu.test(error.message)) {
        throw new UserAction(browserBusy.message);
      }
      throw error;
    });
    if (this.closing) {
      await created.close();
      throw new UserAction('X 浏览器正在关闭。');
    }
    this.context = created;
    created.on('close',()=>{if(this.context===created) this.context=undefined;});
    return created.pages()[0] ?? await created.newPage();
  }
  private isLoginPage(url: string) {
    return /^(?:\/i\/flow\/login|\/login|\/account\/access)(?:\/|$)/u.test(new URL(url).pathname);
  }
  private signals(page: Page) {
    const profile = page.getByTestId('AppTabBar_Profile_Link').filter({visible:true}).first();
    const menu = page.getByTestId('SideNav_AccountSwitcher_Button')
      .or(page.getByRole('button',{name:/^Account menu$/i})).filter({visible:true}).first();
    const login = page.getByTestId('loginButton')
      .or(page.getByRole('link',{name:/^(Log in|Sign in|登录)$/i})).filter({visible:true}).first();
    return {profile,menu,login};
  }
  private async inspect(page: Page, wait = false): Promise<XSession> {
    if (!this.isX(page.url())) {
      return this.lastState.state === 'unavailable' ? this.lastState :
        {state:'not_checked',handle:null,message:'请打开 X 登录窗口或检查已有会话。'};
    }
    if (this.isLoginPage(page.url())) {
      return this.lastState = {state:'needs_login',handle:null,message:'请在专用 Chrome 的 X 页面完成登录。'};
    }
    const {profile,menu,login} = this.signals(page);
    if (wait) await profile.or(menu).or(login).first().waitFor({timeout:5000}).catch(()=>{});
    if (await profile.count() || await menu.count()) {
      const href = await profile.getAttribute('href',{timeout:400}).catch(()=>null);
      const path = href ? URL.parse(href,this.origin)?.pathname : undefined;
      const handle = path?.match(/^\/([a-zA-Z0-9_]{1,15})\/?$/)?.[1] ?? null;
      return this.lastState = {state:'connected',handle,message:handle ? `已登录 @${handle}，可以搜索。` : '已登录 X，可以搜索。'};
    }
    if (await login.count()) {
      return this.lastState = {state:'needs_login',handle:null,message:'请在专用 Chrome 的 X 页面完成登录。'};
    }
    if (this.lastState.state === 'unavailable') return this.lastState;
    // A redirect can complete while the account controls are still loading.
    return this.lastState = {state:'not_checked',handle:null,message:'还未识别到 X 登录状态，可稍后重新检查。'};
  }
  private async navigate(page: Page, path: string) {
    const target = new URL(path,this.origin);
    const response = await page.goto(target.href,{waitUntil:'domcontentloaded',timeout:15000}).catch(()=>null);
    if (!response || response.status() >= 400) {
      const error = this.accessError(response?.status());
      this.lastState = {state:'unavailable',handle:null,message:error.message};
      throw error;
    }
    if (!this.isX(page.url())) {
      this.lastState = {state:'unavailable',handle:null,message:'当前页面不在 X，请回到专用 Chrome 的 X 页面。'};
      throw new UserAction(this.lastState.message);
    }
    this.lastState = {state:'not_checked',handle:null,message:'正在核验 X 登录状态。'};
  }
  open() {
    return this.enqueue(async () => {
      const page = await this.page();
      await page.bringToFront();
      const state = await this.inspect(page);
      if (state.state==='connected') return state;
      if (!this.isX(page.url()) || !this.isLoginPage(page.url()) || state.state==='unavailable') {
        await this.navigate(page,'/i/flow/login');
      }
      return this.inspect(page,true);
    });
  }
  status(verify = false) {
    return this.enqueue(async () => {
      if (!this.context && await this.profileInUse()) return browserBusy;
      if (!verify) {
        const page=this.context?.pages()[0];
        return page ? this.inspect(page) : this.lastState.state === 'unavailable' ? this.lastState :
          {state:'not_checked',handle:null,message:'请打开 X 登录窗口或检查已有会话。'} satisfies XSession;
      }
      const page = await this.page();
      if (!this.isX(page.url()) || this.lastState.state==='unavailable') await this.navigate(page,'/home');
      return this.inspect(page,true);
    });
  }
  search(input: XSearchInput) {
    return this.enqueue(async () => {
      const page = await this.page();
      const current = this.isX(page.url()) ? await this.inspect(page) : this.lastState;
      if (current.state==='needs_login') {
        await page.bringToFront();
        throw new UserAction('请先完成 X 登录，再回到工作台搜索。');
      }
      const plan=xSearchPlan(input,this.origin);
      const {start,end}=searchWindow(input,plan.asOf);
      const workers=[page];
      const extra:Page[]=[];
      for(let count=1;count<Math.min(input.concurrency,plan.queries.length);count++) {
        const created=await this.context?.newPage().catch(()=>undefined);
        if(!created) break;
        extra.push(created);
        workers.push(created);
      }
      const batchResults:(SearchBatch|undefined)[]=[];
      const errors:({keyword:string;message:string}|undefined)[]=[];
      let next=0;
      try {
        await Promise.all(workers.map(async worker=>{
          while(next<plan.queries.length) {
            const index=next++;
            const query=plan.queries[index]!;
            try {
              let posts=await this.sample(worker,input,query.url,start,end);
              if(!posts.some(post=>withinWindow(post,start,end))) {
                const retry=await this.sample(worker,input,query.retryUrl,start,end);
                if(retry.length) posts=retry;
              }
              batchResults[index]={keyword:query.keyword,posts};
            } catch(error) {
              errors[index]={keyword:query.keyword,message:error instanceof UserAction ? error.message : 'X 搜索失败。'};
            }
          }
        }));
      } finally {await Promise.allSettled(extra.map(tab=>tab.close()));}
      const batches=batchResults.filter(item=>item!==undefined);
      const failures=errors.filter(item=>item!==undefined);
      if(!batches.length && failures[0]) throw new UserAction(failures[0].message);
      return {...responseFor(batches,input,end,'x_browser',this.origin),searched:batches.length,
        total:plan.queries.length,failures,concurrency:workers.length};
    });
  }
  capture(url: string) {
    return this.enqueue(async () => {
      const source=canonicalPost(url);
      if(!source?.id) throw new UserAction('无效的 X 原帖地址。');
      const page=await this.page();
      await this.navigate(page,new URL(source.url).pathname);
      type Box={x:number;y:number;width:number;height:number};
      type Post={text:string;language:string;authorName:string;publishedAt:string;box:Box};
      const {inspectPost,clickTranslatePost,inspectTranslatedPost,applyChineseText,isChinesePost,scrollPost,screenshotSlices}=await import(new URL('../../chrome-extension/post.js',import.meta.url).href) as {
        inspectPost:(id:string,prepare?:boolean)=>Post|null;
        clickTranslatePost:(id:string)=>{clicked:boolean;beforeText:string};
        inspectTranslatedPost:(id:string,beforeText?:string)=>{translatedText:string;box:Box}|null;
        applyChineseText:(id:string,zhText:string)=>{box:Box}|null;
        isChinesePost:(language:string,text:string)=>boolean;
        scrollPost:(y:number)=>{scrollX:number;scrollY:number;width:number;height:number};
        screenshotSlices:(box:Box,height:number)=>Box[];
      };
      // Playwright passes a single argument to the document.
      const inspect=async()=>page.evaluate(`(${inspectPost.toString()})(${JSON.stringify(source.id)}, true)`) as Promise<Post|null>;
      let post: Post|null=null;
      for(let attempt=0;attempt<30;attempt++){
        post=await inspect();
        await page.waitForTimeout(post ? 600 : 350);
        if(post && (post=await inspect())) break;
      }
      if(!post?.publishedAt) throw new UserAction('无法读取完整 X 原帖，请检查原帖是否可访问。');
      const view=await page.evaluate(scrollPost,Math.max(0,post.box.y-16));
      const originals:Buffer[]=[];
      const crop=async(box:Box)=>{
        await page.evaluate(scrollPost,Math.max(0,box.y-68));
        await page.waitForTimeout(140);
        const viewport=await page.evaluate(scrollPost,Math.max(0,box.y-68));
        if(!this.isX(page.url()) || !new URL(page.url()).pathname.replace(/\/$/u,'').endsWith('/status/'+source.id)) {
          throw new UserAction('截图期间专用 Chrome 已离开该原帖。');
        }
        return page.screenshot({clip:{...box,x:box.x-viewport.scrollX,y:box.y-viewport.scrollY},timeout:5000});
      };
      try {
        for(const box of screenshotSlices(post.box,view.height)) originals.push(await crop(box));
      } catch(error) {
        if(error instanceof UserAction) throw error;
        throw new UserAction('原帖截图不完整，请检查 X 窗口是否被切换或调整大小。');
      }
      const {text,language,authorName,publishedAt}=post;
      const translated:Buffer[]=[];
      let translatedText:string|undefined;
      if (!isChinesePost(language, text)) {
        const trigger=await page.evaluate(`(${clickTranslatePost.toString()})(${JSON.stringify(source.id)})`).catch(()=>({clicked:false,beforeText:text})) as {clicked:boolean;beforeText:string};
        if (trigger?.clicked) {
          let ready:{translatedText:string;box:Box}|null=null;
          for (let attempt=0; attempt<20; attempt++) {
            await page.waitForTimeout(400);
            ready=await page.evaluate(`(${inspectTranslatedPost.toString()})(${JSON.stringify(source.id)}, ${JSON.stringify(trigger.beforeText ?? text)})`).catch(()=>null) as {translatedText:string;box:Box}|null;
            if (ready?.box?.width) break;
          }
          if (ready?.box?.width) {
            try {
              const translatedView=await page.evaluate(scrollPost,Math.max(0,ready.box.y-16));
              for (const box of screenshotSlices(ready.box,translatedView.height)) translated.push(await crop(box));
              if (ready.translatedText) translatedText=ready.translatedText;
            } catch {
              // 翻译截图失败时平滑降级
              translated.length=0;
            }
          }
        }
        // X 页面无翻译按钮或未成功时，自动调用后端翻译并原地注入中文渲染中文截图
        if (!translated.length && text.trim() && this.origin === 'https://x.com') {
          try {
            const res = await translateToChinese(text, language, this.options.getTranslationConfig?.());
            if (res.text) {
              translatedText = res.text;
              const injected = await page.evaluate(`(${applyChineseText.toString()})(${JSON.stringify(source.id)}, ${JSON.stringify(res.text)})`).catch(() => null) as { box: Box } | null;
              if (injected?.box?.width) {
                const zhView = await page.evaluate(scrollPost, Math.max(0, injected.box.y - 16));
                for (const box of screenshotSlices(injected.box, zhView.height)) translated.push(await crop(box));
              }
            }
          } catch {
            // 翻译失败时仍保留原版截图
          }
        }
      }
      return {text,language,authorName,publishedAt,originals,
        ...(translated.length ? {translated} : {}),
        ...(translatedText ? {translatedText} : {})};
    });
  }
  private async sample(page: Page, input: XSearchInput, url: string, start: number, end: number) {
    await this.navigate(page,url).catch(async error=>{
      await page.bringToFront();
      throw error;
    });
    const articles = page.locator('article[data-testid="tweet"]');
    const empty = page.getByText(/^(No results for .+|Something went wrong[.!]?|找不到.+的结果|没有找到.+)$/i);
    const login = this.signals(page).login;
    await articles.first().or(empty.first()).or(login).first().waitFor({timeout:8500}).catch(()=>{});
    if ((await this.inspect(page,true)).state !== 'connected') {
      await page.bringToFront();
      throw new UserAction('请先在 X 专用 Chrome 窗口登录或完成验证，再搜索。');
    }
    if (await page.getByText(/^Something went wrong[.!]?$/i).count()) {
      throw new UserAction('X 搜索页面暂不可用，请打开专用窗口检查登录、网络或平台提示。');
    }
    if (!await articles.count() && !await empty.count()) {
      throw new UserAction('无法识别 X 搜索结果，请检查专用 Chrome 窗口。');
    }
    const posts = new Map<string,Result>();
    for (let batch=0; batch<5; batch++) {
      const visible = await this.read(page);
      for (const post of visible) posts.set(post.id,post);
      const enough = input.sort !== 'hot' && [...posts.values()]
        .filter(post=>withinWindow(post,start,end) && matchesHeat(post,input)).length >= input.limit;
      if (!visible.length || enough || batch===4) break;
      const tail = visible.at(-1)?.id;
      await articles.last().scrollIntoViewIfNeeded().catch(()=>{});
      await page.mouse.wheel(0,900);
      await page.waitForTimeout(650);
      if ((await this.read(page)).at(-1)?.id === tail) break;
    }
    return [...posts.values()];
  }
  private accessError(status: number | undefined) {
    if (status === 403) return new UserAction('X 拒绝了当前浏览器访问（403）。请检查专用 Chrome 窗口和网络。');
    if (status === 429) return new UserAction('X 暂时限制搜索频率，请稍后再试。');
    return new UserAction('当前浏览器无法打开 X，请检查专用 Chrome 窗口和网络。');
  }
  private async read(page: Page) {
    const visible = await page.locator('article[data-testid="tweet"]').evaluateAll(articles => articles.map(article => {
      const time = [...article.querySelectorAll('time')].find(node=>node.closest('a')?.href.includes('/status/'));
      const href = time?.closest('a')?.href;
      const text = [...article.querySelectorAll<HTMLElement>('[data-testid="tweetText"]')][0]?.innerText ?? '';
      const count = (selector: string) => {
        const node = article.querySelector<HTMLElement>(selector);
        if (!node) return null;
        const aria = node.getAttribute('aria-label') ?? '';
        const label = /^([\d,.]+\s*[KMB万亿]?)\s+(?:likes?|reposts?|retweets?|repl(?:y|ies)|views?|quotes?)\b/iu.exec(aria);
        const content = node.innerText.trim();
        return label?.[1]?.trim() || content || (aria ? null : '');
      };
      return {href,date:time?.getAttribute('datetime'),text:text.slice(0,700),
        likes:count('[data-testid="like"],[data-testid="unlike"]'),
        reposts:count('[data-testid="retweet"],[data-testid="unretweet"]'),
        replies:count('[data-testid="reply"]'),
        quotes:count('[data-testid="quote"]'),
        impressions:count('a[href$="/analytics"]'),
      };
    }));
    return normalizeRows(visible);
  }
  async close() {
    this.closing = true;
    await this.context?.close().catch(()=>{});
    await this.pending.catch(()=>{});
  }
}
