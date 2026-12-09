import { postDocument, isChinesePost, scrollPost, screenshotSlices } from './post.js';

const workbench='http://127.0.0.1:43877';
const hosts=new Set(['x.com','www.x.com','lite.x.com']);
function xUrl(value) {
  const url=URL.parse(value);
  return url?.protocol==='https:' && hosts.has(url.hostname) ? url : null;
}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const busyTabs=new Set();
let capturing=false;
let authorizing=Promise.resolve();

function snapshot() {
  const one=(parent,selector)=>parent.querySelector(selector);
  const profile=one(document,'[data-testid="AppTabBar_Profile_Link"]');
  const menu=one(document,'[data-testid="SideNav_AccountSwitcher_Button"],button[aria-label="Account menu"]');
  const action=element=>Boolean(element?.getClientRects().length);
  const handle=profile && new URL(profile.href).pathname.match(/^\/([a-zA-Z0-9_]{1,15})\/?$/u)?.[1];
  const connected=action(profile)||action(menu);
  const loginPath=/^\/(?:login|i\/flow\/login|account\/access)(?:\/|$)/u.test(location.pathname);
  const rows=[...document.querySelectorAll('article[data-testid="tweet"]')].slice(0,60).map(article=>{
    const time=[...article.querySelectorAll('time')].find(node=>node.closest('a')?.href.includes('/status/'));
    const count=selector=>{
      const node=one(article,selector);
      if(!node) return null;
      const aria=node.getAttribute('aria-label') ?? '';
      const label=/^([\d,.]+\s*[KMB万亿]?)\s+(?:likes?|reposts?|retweets?|repl(?:y|ies)|views?|quotes?)\b/iu.exec(aria);
      return (label?.[1]?.trim() || node.innerText.trim()).slice(0,32) || null;
    };
    return {href:time?.closest('a')?.href?.slice(0,512),date:time?.dateTime?.slice(0,64),text:one(article,'[data-testid="tweetText"]')?.innerText?.slice(0,700) ?? '',
      likes:count('[data-testid="like"],[data-testid="unlike"]'),reposts:count('[data-testid="retweet"],[data-testid="unretweet"]'),
      replies:count('[data-testid="reply"]'),quotes:count('[data-testid="quote"]'),impressions:count('a[href$="/analytics"]')};
  });
  const empty=Array.from(document.querySelectorAll('[data-testid="emptyState"],[data-testid="error-detail"]'))
    .some(node=>/no results|找不到|没有找到/iu.test(node.innerText));
  return {connected,handle:handle ?? null,loginPath,rows,empty,path:location.pathname,query:new URL(location.href).searchParams.get('q')};
}

async function authorizedTabs() {
  await authorizing;
  const {xTab,xTabs}=await chrome.storage.session.get(['xTab','xTabs']);
  return [...new Set([xTab,...(xTabs ?? [])].filter(Number.isInteger))];
}
async function currentTab(tabId) {
  const ids=await authorizedTabs();
  if(tabId!==undefined && !ids.includes(tabId)) throw new Error('请先在该 X 标签页点击「内容助手」授权。');
  for(const id of tabId===undefined ? ids : [tabId]) {
    const tab=await chrome.tabs.get(id).catch(()=>null);
    if(tab && xUrl(tab.url)) return tab;
  }
  throw new Error('请打开已登录的 X 标签页，再点击「内容助手」授权。');
}
async function availableTabs() {
  const ids=await authorizedTabs();
  const tabs=await Promise.all(ids.map(async id=>{
    try {
      const tab=await currentTab(id);
      const session=await read(tab);
      return session?.connected ? {id,handle:session.handle ?? null} : null;
    } catch {return null;}
  }));
  return tabs.filter(Boolean);
}
async function read(tab) {
  let frames;
  try {frames=await chrome.scripting.executeScript({target:{tabId:tab.id},func:snapshot});}
  catch {throw new Error('当前 X 标签页授权已失效，请在 X 标签页再次点击扩展图标。');}
  return frames[0]?.result;
}
chrome.action.onClicked.addListener(tab=>{
  if(!xUrl(tab.url)||!Number.isInteger(tab.id)) return;
  const save=authorizing.then(async()=>{
    const {xTab,xTabs}=await chrome.storage.session.get(['xTab','xTabs']);
    const ids=[...new Set([tab.id,xTab,...(xTabs ?? [])].filter(Number.isInteger))].slice(0,10);
    await chrome.storage.session.set({xTab:tab.id,xTabs:ids});
    await chrome.action.setBadgeText({tabId:tab.id,text:'X'});
    await chrome.action.setBadgeBackgroundColor({tabId:tab.id,color:'#18634d'});
  });
  authorizing=save.catch(()=>{});
});
async function runSearch(request) {
  const url=xUrl(request.url);
  if (!url || url.pathname!=='/search' || !url.searchParams.get('q') || url.href.length>3000) throw new Error('无效的 X 搜索地址。');
  const tab=await currentTab(request.tabId);
  if(busyTabs.has(tab.id)) throw new Error('该 X 标签页正在处理另一项任务。');
  busyTabs.add(tab.id);
  try {
    const session=await read(tab);
    if(!session?.connected) throw new Error('请先在已授权的 X 标签页完成登录。');
    const target=new URL(url.pathname+url.search,new URL(tab.url).origin);
    const existing=new URL(tab.url);
    if(existing.href!==target.href) await chrome.tabs.update(tab.id,{url:target.href});
    const query=target.searchParams.get('q');
    let view;
    const end=Date.now()+17_000;
    do {
      await pause(300);
      const updated=await currentTab(tab.id);
      try {view=await read(updated);}
      catch (error) {
        if(updated.status!=='loading') throw error;
        continue;
      }
      if(view?.loginPath) throw new Error('X 登录已失效，请先在常用 Chrome 登录。');
      if(view?.path==='/search' && view.query===query && view.connected && (view.rows.length||view.empty)) break;
    } while(Date.now()<end);
    if(view?.path!=='/search' || view.query!==query || !view.connected || (!view.rows.length&&!view.empty)) {
      throw new Error('无法从授权标签页读取搜索结果，请在 X 标签页检查网络或页面提示。');
    }

    const rows=new Map();
    for(let batch=0;batch<5;batch++){
      const before=rows.size;
      for(const row of view?.rows ?? []) if(row.href && row.date) rows.set(row.href,row);
      if(rows.size===before || rows.size>=100 || batch===4) break;
      const updated=await currentTab(tab.id);
      await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>window.scrollBy(0,900)});
      await pause(550);
      view=await read(updated);
      if(view?.path!=='/search' || view.query!==query) throw new Error('X 标签页已离开当前搜索，结果未导入。');
    }
    return {rows:[...rows.values()].slice(0,100)};
  } finally {busyTabs.delete(tab.id);}
}

let lastCapture=0;
async function capturePost(request) {
  if(capturing) throw new Error('X 标签页正在处理另一项截图任务。');
  const url=xUrl(request.url);
  const id=url?.pathname.match(/^\/(?:[a-zA-Z0-9_]{1,15})\/status\/(\d{1,19})$/u)?.[1];
  if(!id) throw new Error('无效的 X 原帖地址。');
  capturing=true;
  let tab;
  let reserved=false;
  let restore;
  try {
    tab=await currentTab();
    if(busyTabs.has(tab.id)) throw new Error('该 X 标签页正在搜索，请稍后重试截图。');
    busyTabs.add(tab.id);
    reserved=true;
    const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
    restore=active?.id;
    const target=new URL(url.pathname,new URL(tab.url).origin);
    await chrome.tabs.update(tab.id,{url:target.href,active:true});
    const run=async(func,...args)=>{
      const selected=await currentTab(tab.id);
      if(selected.id!==tab.id) throw new Error('X 标签页授权已切换。');
      const [{result}={}]=await chrome.scripting.executeScript({target:{tabId:tab.id},func,args});
      return result;
    };
    let post;
    for(let attempt=0;attempt<36;attempt++){
      await pause(350);
      try {post=await run(postDocument,{id,action:'prepare'});}
      catch(error) {
        if((await currentTab(tab.id)).status!=='loading') throw error;
        continue;
      }
      if(post) {
        await pause(650);
        post=await run(postDocument,{id,action:'prepare'});
        if(post) break;
      }
    }
    if(!post || !post.publishedAt || !post.box.width) throw new Error('无法读取完整 X 原帖，请检查原帖是否可访问。');
    const viewport=await run(scrollPost,Math.max(0,post.box.y-16));
    const verify=async()=>{
      const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
      const selected=await currentTab(tab.id);
      if(active?.id!==tab.id || selected.id!==tab.id ||
        !new URL(selected.url).pathname.replace(/\/$/u,'').endsWith('/status/'+id)) {
        throw new Error('截图期间 X 标签页已切换，请重试。');
      }
    };
    async function crop(box){
      await pause(Math.max(220,560-(Date.now()-lastCapture)));
      await verify();
      await run(scrollPost,Math.max(0,box.y-68));
      await pause(150);
      const view=await run(scrollPost,Math.max(0,box.y-68));
      await verify();
      const data=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});
      lastCapture=Date.now();
      await verify();
      const bitmap=await createImageBitmap(await (await fetch(data)).blob());
      try {
        if(box.x-view.scrollX < -1 || box.y-view.scrollY < -1 ||
          box.x-view.scrollX+box.width > view.width+1 || box.y-view.scrollY+box.height > view.height+1)
          throw new Error('X 帖子未完全显示，请放大 Chrome 窗口后重试。');
        const sx=bitmap.width/view.width,sy=bitmap.height/view.height;
        const canvas=new OffscreenCanvas(Math.round(box.width*sx),Math.round(box.height*sy));
        canvas.getContext('2d').drawImage(bitmap,(box.x-view.scrollX)*sx,(box.y-view.scrollY)*sy,
          box.width*sx,box.height*sy,0,0,canvas.width,canvas.height);
        const bytes=new Uint8Array(await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer());
        if(bytes.length>4*1024*1024) throw new Error('单张截图超过 4 MB，请缩小 X 页面后重试。');
        let binary='';
        for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        return btoa(binary);
      } finally { bitmap.close(); }
    }
    const originals=[];
    let size=0;
    for(const box of screenshotSlices(post.box,viewport.height)) {
      const image=await crop(box);
      size+=image.length;
      if(size>28*1024*1024) throw new Error('这个帖子的截图总量超过归档上限。');
      originals.push(image);
    }
    const {text,language,authorName,publishedAt}=post;
    const translated=[];
    let translatedText;
    if (!isChinesePost(language, text)) {
      const trigger=await run(postDocument,{id,action:'translate'}).catch(()=>({clicked:false,beforeText:text}));
      if (trigger?.clicked) {
        let ready=null;
        for (let attempt=0; attempt<20; attempt++) {
          await pause(400);
          ready=await run(postDocument,{id,action:'translated',value:trigger.beforeText ?? text}).catch(()=>null);
          if (ready?.box?.width) break;
        }
        if (ready?.box?.width) {
          const translatedView=await run(scrollPost,Math.max(0,ready.box.y-16));
          for (const box of screenshotSlices(ready.box,translatedView.height)) {
            const image=await crop(box);
            if (size+image.length>28*1024*1024) break;
            size+=image.length;
            translated.push(image);
          }
          if (ready.translatedText) translatedText=ready.translatedText;
        }
      }
    }
    return {text,language,authorName,publishedAt,originals,
      ...(translated.length ? {translated} : {}),
      ...(translatedText ? {translatedText} : {})};
  } finally {
    try {
      if(tab && Number.isInteger(restore) && restore!==tab.id) {
        const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
        if(active?.id===tab.id) await chrome.tabs.update(restore,{active:true});
      }
    } catch { /* The former tab may have closed. */ }
    if(reserved) busyTabs.delete(tab.id);
    capturing=false;
  }
}

async function captureTranslatedPost(request) {
  if(capturing) throw new Error('X 标签页正在处理另一项截图任务。');
  const url=xUrl(request.url);
  const id=url?.pathname.match(/^\/(?:[a-zA-Z0-9_]{1,15})\/status\/(\d{1,19})$/u)?.[1];
  const zhText=typeof request.translatedText==='string' ? request.translatedText.trim() : '';
  if(!id || !zhText) throw new Error('缺少有效的原帖地址或中文译文。');
  capturing=true;
  let tab;
  let reserved=false;
  let restore;
  try {
    tab=await currentTab();
    if(busyTabs.has(tab.id)) throw new Error('该 X 标签页正在搜索，请稍后重试截图。');
    busyTabs.add(tab.id);
    reserved=true;
    const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
    restore=active?.id;
    const samePost=new URL(tab.url).pathname.replace(/\/$/u,'').endsWith('/status/'+id);
    if(!samePost) {
      const target=new URL(url.pathname,new URL(tab.url).origin);
      await chrome.tabs.update(tab.id,{url:target.href,active:true});
    } else {
      await chrome.tabs.update(tab.id,{active:true});
      await pause(350);
    }
    const run=async(func,...args)=>{
      const selected=await currentTab(tab.id);
      if(selected.id!==tab.id) throw new Error('X 标签页授权已切换。');
      const [{result}={}]=await chrome.scripting.executeScript({target:{tabId:tab.id},func,args});
      return result;
    };
    let applied=null;
    for(let attempt=0;attempt<(samePost ? 10 : 30);attempt++){
      await pause(300);
      try {applied=await run(postDocument,{id,action:'apply-chinese',value:zhText});}
      catch {continue;}
      if(applied?.box?.width) break;
    }
    if(!applied?.box?.width) return {translated:[]};
    const viewport=await run(scrollPost,Math.max(0,applied.box.y-16));
    const translated=[];
    let size=0;
    for(const box of screenshotSlices(applied.box,viewport.height)) {
      await pause(Math.max(250,580-(Date.now()-lastCapture)));
      await run(scrollPost,Math.max(0,box.y-68));
      await pause(220);
      const view=await run(scrollPost,Math.max(0,box.y-68));
      let data;
      try {
        data=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});
      } catch {
        await pause(400);
        data=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});
      }
      lastCapture=Date.now();
      const bitmap=await createImageBitmap(await (await fetch(data)).blob());
      try {
        const sx=bitmap.width/view.width,sy=bitmap.height/view.height;
        const srcX=Math.max(0,Math.round((box.x-view.scrollX)*sx));
        const srcY=Math.max(0,Math.round((box.y-view.scrollY)*sy));
        const srcW=Math.min(bitmap.width-srcX,Math.round(box.width*sx));
        const srcH=Math.min(bitmap.height-srcY,Math.round(box.height*sy));
        if(srcW<=0 || srcH<=0) continue;
        const canvas=new OffscreenCanvas(srcW,srcH);
        canvas.getContext('2d').drawImage(bitmap,srcX,srcY,srcW,srcH,0,0,srcW,srcH);
        const bytes=new Uint8Array(await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer());
        if(bytes.length>4*1024*1024) break;
        let binary='';
        for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        const image=btoa(binary);
        if(size+image.length>28*1024*1024) break;
        size+=image.length;
        translated.push(image);
      } finally { bitmap.close(); }
    }
    return {translated};
  } finally {
    try {
      if(tab && Number.isInteger(restore) && restore!==tab.id) {
        const [active]=await chrome.tabs.query({active:true,windowId:tab.windowId});
        if(active?.id===tab.id) await chrome.tabs.update(restore,{active:true});
      }
    } catch {}
    if(reserved) busyTabs.delete(tab.id);
    capturing=false;
  }
}

chrome.runtime.onMessageExternal.addListener((request,sender,reply)=>{
  if(URL.parse(sender.url ?? '')?.origin!==workbench || (sender.frameId!=null && sender.frameId!==0)) return false;
  void (async()=>{
    if(request?.type==='status'){
      const result=await read(await currentTab());
      return {connected:Boolean(result?.connected),handle:result?.handle ?? null};
    }
    if(request?.type==='search-tabs') return {tabs:await availableTabs()};
    if(request?.type==='search') return runSearch(request);
    if(request?.type==='capture') return capturePost(request);
    if(request?.type==='capture-translated') return captureTranslatedPost(request);
    throw new Error('未知的扩展请求。');
  })().then(value=>reply({ok:true,value}),error=>reply({ok:false,error:error.message}));
  return true;
});
