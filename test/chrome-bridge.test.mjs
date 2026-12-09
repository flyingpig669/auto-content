import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
import {postDocument} from '../chrome-extension/post.js';
import {collectChromeResults,xSearchForm} from '../dist/trends/x-browser.js';

test('扩展只申请活动标签页权限，并固定连接到本机工作台', async () => {
  const manifest=JSON.parse(await readFile(new URL('../chrome-extension/manifest.json',import.meta.url),'utf8'));
  const page=await readFile(new URL('../web/chrome-x.js',import.meta.url),'utf8');
  const id=[...createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest('hex').slice(0,32)]
    .map(value=>String.fromCharCode(97+parseInt(value,16))).join('');
  assert.ok(page.includes(id));
  assert.deepEqual(manifest.permissions,['activeTab','scripting','storage']);
  assert.equal(manifest.host_permissions,undefined);
  assert.deepEqual(manifest.externally_connectable.matches,['http://127.0.0.1/*']);
});

test('Chrome 桥接只搜索用户授权的 X 标签页，导航出 X 后终止授权', async t => {
  let incoming,action;
  const storage={};
  const tabs=new Map([[7,'https://x.com/home'],[8,'https://x.com/home'],[9,'https://example.com/']]);
  const seen=[];
  globalThis.chrome={
    action:{onClicked:{addListener(fn){action=fn;}},async setBadgeText(){},async setBadgeBackgroundColor(){}},
    storage:{session:{async get(){return {...storage};},async set(values){Object.assign(storage,values);}}},
    tabs:{async get(id){return {id,url:tabs.get(id),status:'complete'};},async update(id,{url}){seen.push([id,url]);tabs.set(id,url);}},
    scripting:{async executeScript({target,func}){
      assert.ok([7,8].includes(target.tabId));
      if(func.name!=='snapshot') return [];
      const current=new URL(tabs.get(target.tabId));
      return [{result:{path:current.pathname,query:current.searchParams.get('q'),connected:true,handle:'owner',
        rows:[{href:'https://x.com/owner/status/11111',date:'2026-12-06T00:00:00Z',text:'AI Agent',
          likes:'20',reposts:'2',replies:'1',quotes:null,impressions:null}]}}];
    }},
    runtime:{onMessageExternal:{addListener(fn){incoming=fn;}}},
  };
  t.after(()=>{delete globalThis.chrome;});
  await import('../chrome-extension/worker.js');
  const send=(request,url='http://127.0.0.1:43877/')=>new Promise(resolve=>{
    if(!incoming(request,{url,frameId:0},resolve)) resolve(null);
  });
  assert.equal(await send({type:'status'},'http://127.0.0.1:5000/'),null);
  assert.equal((await send({type:'status'})).ok,false);
  action({id:9,url:'https://example.com/'});
  assert.equal(storage.xTab,undefined);
  action({id:7,url:tabs.get(7)});
  assert.deepEqual((await send({type:'status'})).value,{connected:true,handle:'owner'});
  assert.equal((await send({type:'search',url:'https://example.com/search?q=x'})).ok,false);
  const found=await send({type:'search',url:'https://x.com/search?q=AI%20Agent'});
  assert.equal(found.ok,true);
  assert.equal(found.value.rows.length,1);
  assert.deepEqual(seen,[[7,'https://x.com/search?q=AI%20Agent']]);
  const input=xSearchForm.parse({keywords:['AI Agent','MCP'],hours:6,minEngagement:20});
  const asOf=Date.parse('2026-12-06T05:59:00Z');
  const batches=[{keyword:'AI Agent',rows:found.value.rows},{keyword:'MCP',rows:found.value.rows}];
  const ranked=collectChromeResults({input,asOf,batches});
  assert.deepEqual(ranked.results[0].searchKeywords,['AI Agent','MCP']);
  assert.deepEqual(ranked.results[0].matchedKeywords,['AI Agent']);
  assert.equal(ranked.results[0].engagement,23);
  assert.equal(ranked.provider,'x_chrome');
  assert.equal(ranked.sampled,1);
  assert.equal(ranked.inWindow,1);
  assert.deepEqual(collectChromeResults({input,asOf:asOf+120_000,rows:found.value.rows}).results,[]);
  assert.equal((await send({type:'search',tabId:8,url:'https://x.com/search?q=unauthorized'})).ok,false);
  action({id:8,url:tabs.get(8)});
  assert.deepEqual((await send({type:'search-tabs'})).value.tabs.map(tab=>tab.id),[8,7]);
  const parallel=await Promise.all([
    send({type:'search',tabId:7,url:'https://x.com/search?q=MCP'}),
    send({type:'search',tabId:8,url:'https://x.com/search?q=Agent'}),
  ]);
  assert.ok(parallel.every(result=>result.ok));
  assert.deepEqual(seen.slice(1),[[7,'https://x.com/search?q=MCP'],[8,'https://x.com/search?q=Agent']]);
  tabs.set(8,'https://example.com/');
  assert.deepEqual((await send({type:'search-tabs'})).value.tabs.map(tab=>tab.id),[7]);
  // 验证 capture-translated 路由已注册并走参数校验（不会返回「未知的扩展请求。」）
  const badCapture=await send({type:'capture-translated',url:'https://x.com/example/status/12345',translatedText:''});
  assert.equal(badCapture.ok,false);
  assert.match(badCapture.error,/缺少有效的原帖地址或中文译文/);
  tabs.set(7,'https://example.com/');
  assert.equal((await send({type:'status'})).ok,false);
});

test('原帖截图兼容旧版、新版和语义文章布局，且不会截取引用帖或回复', async t => {
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({timezoneId:'UTC'});
  const id='2129911426915655747';
  const url=`https://x.com/author/status/${id}`;
  const legacy=`<article data-testid="tweet">
    <div data-testid="User-Name"><a href="/author">旧版作者</a></div>
    <a href="${url}"><time datetime="2026-12-07T20:10:00Z">Dec 7</time></a>
    <div data-testid="tweetText" lang="en">Legacy post</div>
  </article>`;
  const modern=`<article class="flex flex-col gap-1">
    <a href="/author"><span>新版作者</span></a><a href="/author">@author</a>
    <div dir="auto" lang="en">Modern post</div>
    <a href="${url}/photo/1"><img loading="lazy" alt="原帖图"></a>
    <a href="${url}" aria-current="page">8:10 PM · Dec 7, 2026</a>
    <article><div dir="auto" lang="en">Quoted post</div></article>
    <button aria-label="16 Replies. Reply">Reply</button>
  </article>`;
  const reply=`<article>
    <a href="${url}">Quoted URL</a>
    <a href="/reply/status/999"><time datetime="2026-12-07T21:10:00Z">Later</time></a>
    <div dir="auto" lang="en">Unrelated reply</div>
  </article>`;
  const compact=`<section role="article">
    <a href="/author">手机布局作者</a>
    <a href="${url}" aria-current="page">12月7日</a>
    <a href="${url}/photo/1"><img alt="纯图片帖"></a>
  </section>`;
  let content='';
  await page.route(url,route=>route.fulfill({
    contentType:'text/html; charset=utf-8',
    body:`<style>article, [role=article] {width:500px;min-height:220px} button {display:block}</style>${reply}${content}`,
  }));
  for(const [html,text,author] of [
    [legacy,'Legacy post','旧版作者'],
    [modern,'Modern post','新版作者'],
    [compact,'','手机布局作者'],
  ]) {
    content=html;
    await page.goto(url);
    const result=await page.evaluate(postDocument,{id,action:'prepare'});
    assert.equal(result.text,text);
    assert.equal(result.authorName,author);
    assert.ok(Number.isFinite(Date.parse(result.publishedAt)));
    if (text) {
      assert.equal(result.publishedAt,'2026-12-07T20:10:00.000Z');
      assert.ok(await page.evaluate(postDocument,{id,action:'apply-chinese',value:'中文正文'}));
      assert.equal(await page.evaluate(()=>document.querySelector('article [dir=auto]').textContent),'Unrelated reply');
      assert.equal((await page.evaluate(postDocument,{id,action:'prepare'})).text,'中文正文');
    }
  }
  content=`<article>
    <a href="/author">编辑帖作者</a>
    <div dir="auto" lang="zh">修改后的正文</div>
    <a href="${url}/photo/1"><img alt="编辑帖配图"></a>
    <a href="${url}/history">Last edited 11:07 PM · Dec 7, 2026<span>Opens edit history</span></a>
    <a href="${url}/analytics">6,309 Views</a>
  </article>`;
  await page.goto(url);
  const edited=await page.evaluate(postDocument,{id,action:'prepare'});
  assert.equal(edited.text,'修改后的正文');
  assert.equal(edited.authorName,'编辑帖作者');
  assert.equal(edited.publishedAt,new Date(Number((BigInt(id)>>22n)+1288834974657n)).toISOString());
  content='';
  await page.goto(url);
  assert.equal(await page.evaluate(postDocument,{id,action:'prepare'}),null);
});
