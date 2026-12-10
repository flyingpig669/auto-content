import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,readFile,readdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {PNG} from 'pngjs';
import {Agent} from '../dist/agent.js';
import {Store} from '../dist/store.js';
import {startDashboard} from '../dist/dashboard.js';
import {XBrowser, xQuery, xSearchAddress, xSearchForm, xSearchPlan, parseCounter} from '../dist/trends/x-browser.js';
import {TrendSettings} from '../dist/trends/settings.js';
import {Trends} from '../dist/trends/tools.js';
import {WebAssets} from '../dist/web-assets.js';

test('X 逐个发送关键词，复用高级筛选与所选小时范围',()=>{
  const base={keywords:['AI Agent','MCP" -from:user','AI Agent'],language:'en',
    excludeKeywords:['空投','广告帖'],minLikes:50,minReposts:10,minReplies:5,fromAccount:'@example',
    media:'images',excludeReplies:true,excludeReposts:true,excludeLinks:true};
  const now=Date.parse('2026-12-02T01:20:00Z');
  for(const hours of [6,12,24]) {
    const input=xSearchForm.parse({...base,hours});
    const {query,start,end}=xQuery(input,input.keywords[0],now);
    assert.equal(end-start,hours*3600_000);
    assert.equal(query,'"AI Agent" -"空投" -"广告帖" since:2026-12-01 until:2026-12-03 lang:en min_faves:50 min_retweets:10 min_replies:5 from:example filter:images -filter:replies -filter:retweets -filter:links');
    assert.equal(new URL(xSearchAddress(input,input.keywords[0],undefined,now)).searchParams.get('f'),'live');
    const plan=xSearchPlan(input,undefined,now);
    assert.equal(plan.asOf,now);
    assert.deepEqual(plan.queries.map(item=>item.keyword),['AI Agent','MCP" -from:user']);
    assert.match(new URL(plan.queries[1].url).searchParams.get('q'),/^"MCP -from:user" -/);
    assert.doesNotMatch(new URL(plan.queries[0].retryUrl).searchParams.get('q'),/since:|until:/);
  }
  assert.equal(xSearchForm.parse(base).hours,24);
  assert.equal(xSearchForm.safeParse({...base,hours:48}).success,false);
  assert.equal(xSearchForm.safeParse({...base,toAccount:'@someone'}).success,false);
  assert.equal(parseCounter('1.2K'),1200);
  assert.equal(parseCounter('1.2万'),12000);
  assert.equal(parseCounter(null),null);
});

test('外部 Chrome 持有登录目录时，工作台返回可操作的状态', async t=>{
  const root=await mkdtemp(join(tmpdir(),'x-profile-lock-'));
  const xBrowser=new XBrowser(root,{headless:true});
  t.after(async()=>{await xBrowser.close();await rm(root,{recursive:true,force:true});});
  await symlink(`fixture-host-${process.pid}`,join(root,'SingletonLock'));
  assert.equal((await xBrowser.status()).state,'browser_busy');
  assert.match((await xBrowser.status(true)).message,/⌘Q/);
  await assert.rejects(xBrowser.open(),/专用 Chrome 仍在运行/);
});

test('网页工作台无需 AI 即可搜索、收藏、预览提交和管理排期', {timeout:45000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'workspace-'));
  const now=Date.now();
  const originalText=['這是需要收藏的帖子，使用 MCP 與 AI Agent。',
    ...Array.from({length:24},(_,index)=>`第 ${index+1} 段測試文字，讓系統使用完整段落排版，再將原帖與中文素材分頁保存。`)].join('\n\n');
  const posted=age=>new Date(now-age*3600_000).toISOString();
  const attempted=[];
  let originalRequests=0;
  let activeSearches=0;
  let peakSearches=0;
  const fixture=createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    res.setHeader('Content-Type','text/html; charset=utf-8');
    const connected = /(?:^|; )test_signed_in=yes(?:;|$)/.test(req.headers.cookie ?? '');
    const nav = '<a href="/mock_user" data-testid="AppTabBar_Profile_Link">Profile</a>';
    if(url.pathname==='/i/flow/login'){
      if(connected) {res.writeHead(302,{location:'/home'}).end();return;}
      res.end('<form action="/fixture/session" method="post"><button>Mock sign in</button></form>');return;
    }
    if(url.pathname==='/fixture/session' && req.method==='POST'){
      res.writeHead(302,{location:'/home','set-cookie':'test_signed_in=yes; Path=/; HttpOnly; Max-Age=86400'}).end();return;
    }
    if(!connected){res.writeHead(302,{location:'/i/flow/login'}).end();return;}
    if(url.pathname==='/home'){res.end(nav+'<h1>X 测试账号</h1>');return;}
    if(url.pathname==='/example/status/12346') {
      originalRequests++;
      res.end(nav+`<style>body{margin:0}article{width:580px;padding:16px;font:20px/1.5 sans-serif}
      [data-testid="tweetText"]{white-space:pre-wrap}</style>
      <article data-testid="tweet"><div data-testid="User-Name"><a href="/example">Example</a></div>
      <a href="/example/status/12346"><time datetime="${posted(2)}">日期</time></a>
      <div lang="zh" data-testid="tweetText">已翻译的文字</div>
      <button onclick="document.querySelector('[data-testid=tweetText]').textContent=${JSON.stringify(originalText).replaceAll('"','&quot;')}; this.remove()">Show original</button></article>`);
      return;
    }
    if(url.pathname!=='/search'){res.writeHead(404).end();return;}
    const query=url.searchParams.get('q');
    attempted.push(query);
    assert.doesNotMatch(query,/ OR /);
    if(query.includes('"probe one"')) {
      res.end(nav+'<p>No results for probe one</p>');return;
    }
    const fallback=query.startsWith('"probe two"');
    if(fallback) {
      assert.match(query,/lang:en/);
    } else {
      assert.match(query,/^"(AI Agent|MCP)" -"空投" .*min_faves:15 .*filter:images -filter:replies/);
    }
    const sample=fallback ? [
      ['12348',posted(1),'English result from probe two',1,1,1],
      ['12349',posted(7),'Expired result from probe two',30,1,1],
    ] : [
      ['12345',posted(1),'较低互动的帖子',3,2,2],
      ['12346',posted(2),'需要收藏的帖子 · AI Agent',18,4,2],
      ['12347',posted(7),'超过六小时的帖子',120,4,2],
    ];
    activeSearches++;
    peakSearches=Math.max(peakSearches,activeSearches);
    setTimeout(()=>{
      activeSearches--;
      res.end(nav+sample.map(([id,published,text,likes,reposts,replies])=>
      `<article data-testid="tweet"><a href="https://x.com/example/status/${id}"><time datetime="${published}">日期</time></a>
      <div data-testid="tweetText">${text}</div><button data-testid="like" aria-label="${likes} Likes">${likes}</button>
      <button data-testid="retweet">${reposts}</button><button data-testid="reply">${replies}</button></article>`).join(''));
    },250);
  });
  fixture.listen(0,'127.0.0.1');
  await once(fixture,'listening');
  const xProfile=join(root,'x-profile');
  const xOptions={origin:`http://127.0.0.1:${fixture.address().port}`,headless:true};
  const xBrowser=new XBrowser(xProfile,xOptions);
  const store=new Store(join(root,'douyin.sqlite'));
  const trends=new Trends(new TrendSettings(join(root,'trends')));
  const releases=[];
  const fakeDouyin={
    async open(){},
    async identity(){return 'owner1';},
    async prepare(account,identity,content,at) {
      return {supported:true,visibilityLabel:'仅自己可见',formSummary:content.title};
    },
    async works(account,identity,page) {return page===1 ? releases : [];},
    async submit(account,identity,content,at,visibility,beforeClick) {
      beforeClick();
      releases.unshift({id:String(80000+releases.length),link:'https://www.douyin.com/video/80000',
        title:content.title,status:'reviewing',platformStatus:'审核中',scheduledAt:null,rawSchedule:null});
      return '提交成功';
    },
  };
  const agent=new Agent(store,fakeDouyin,root);
  await agent.douyin_connect({account:'main',expectedHandle:'owner1'});
  const dashboard=await startDashboard(agent,trends,0,{xBrowser,assets:new WebAssets(root)});
  const chrome=await chromium.launch({channel:'chrome',headless:true});
  t.after(async()=>{
    await chrome.close();
    await xBrowser.close();
    await new Promise(resolve=>dashboard.server.close(resolve));
    await new Promise(resolve=>fixture.close(resolve));
    trends.close(); store.close();
    await rm(root,{recursive:true,force:true});
  });
  const page=await chrome.newPage({viewport:{width:1360,height:950}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(dashboard.url);
  await page.getByRole('button',{name:'打开 X 登录窗口'}).click();
  await page.getByText('等待登录',{exact:true}).waitFor();
  await assert.rejects(xBrowser.search({keywords:['try'],hours:6,sort:'latest',match:'all',limit:1,minEngagement:0}),/请先完成 X 登录/);
  await xBrowser.context.pages()[0].getByRole('button',{name:'Mock sign in'}).click();
  await page.getByRole('button',{name:'检查登录状态'}).click();
  await page.getByText('已登录 @mock_user，可以搜索。').waitFor();
  const retried=await xBrowser.search(xSearchForm.parse({keywords:['probe one','probe two'],hours:6,language:'en'}));
  assert.equal(retried.searched,2);
  assert.equal(attempted.filter(query=>query.startsWith('"probe one"')).length,2);
  assert.deepEqual(retried.results[0].searchKeywords,['probe two']);
  assert.equal(retried.sampled,2);
  assert.equal(retried.inWindow,1);
  assert.equal(retried.results[0].snippet,'English result from probe two');
  await page.getByRole('textbox',{name:'关键词',exact:true}).fill('AI Agent\nMCP');
  assert.equal(await page.getByRole('radio',{name:'最近 24 小时'}).isChecked(),true);
  await page.getByText('最近 6 小时',{exact:true}).click();
  await page.getByLabel('最低互动数').fill('10');
  await page.getByText('高级筛选',{exact:true}).click();
  await page.getByLabel('排除词（每行一个）').fill('空投');
  await page.getByLabel('最低点赞数').fill('15');
  await page.getByLabel('媒体类型').selectOption('images');
  await page.getByLabel('排除回复',{exact:true}).check();
  const startSearch=attempted.length;
  await page.getByRole('button',{name:'搜索 X',exact:true}).click();
  await page.getByText('找到 1 条符合条件的帖子，展示 1 条。').waitFor();
  assert.deepEqual(attempted.slice(startSearch).map(query=>query.split('"')[1]).sort(),['AI Agent','MCP']);
  assert.equal(peakSearches,2);
  await page.getByText('通过关键词搜到 · AI Agent · MCP',{exact:true}).waitFor();
  assert.equal(await page.getByText('较低互动的帖子',{exact:true}).count(),0);
  assert.equal(await page.getByText('超过六小时的帖子',{exact:true}).count(),0);
  await page.getByText('命中关键词 · AI Agent',{exact:true}).waitFor();
  await page.getByText('命中关键词 · AI Agent · MCP',{exact:true}).waitFor();
  await page.getByText(/已保存 [2-9] 张原版截图和文案 TXT/).waitFor();
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  await page.getByRole('button',{name:'编辑文案与图片顺序'}).click();
  await page.getByRole('dialog').getByLabel('内部管理标签（逗号分隔）').fill('待发布，AI');
  await page.getByRole('button',{name:'保存文案与图片顺序'}).click();
  await page.getByText('文案与图片顺序已保存。').waitFor();
  await page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click();
  // An already-open tab from before the original-only release reads this field.
  const base=dashboard.url+'/api/trends/archives';
  const list=await (await fetch(base)).json();
  const {item}=await (await fetch(base+'/12346')).json();
  const reused=await (await fetch(base+'/capture',{
    method:'POST',
    headers:{origin:dashboard.url,'content-type':'application/json'},
    body:JSON.stringify({url:item.url}),
  })).json();
  for(const result of [list[0],item,reused]) {
    assert.equal(result.localized.length,0);
    assert.ok(result.originals.length>1);
  }
  const archive=join(root,'trends','archives','12346');
  const txt=await readFile(join(archive,'文案.txt'),'utf8');
  assert.match(txt,/命中关键词  AI Agent，MCP/);
  assert.match(txt,/搜索来源词  AI Agent，MCP/);
  assert.match(txt,/這是需要收藏的帖子/);
  assert.match(txt,/这是需要收藏的帖子/);
  assert.match(txt,/第 24 段测试文字/);
  assert.doesNotMatch(txt,/已翻译的文字/);
  assert.ok((await readdir(archive)).includes('原版-02.png'));
  assert.ok((await readdir(archive)).every(name=>!name.startsWith('简体-')));
  const png=await readFile(join(archive,'原版-01.png'));
  const screenshot=PNG.sync.read(png);
  assert.equal(screenshot.width,686);
  const pixel=x=>[...screenshot.data.subarray(x*4,x*4+4)];
  assert.deepEqual(pixel(36),[0,0,0,255]);
  assert.deepEqual(pixel(649),[0,0,0,255]);
  const image=page.locator('#collection-results img').first();
  assert.equal(await image.evaluate(async node=>{await node.decode();return node.naturalWidth;}),686);
  const rawPng = new PNG({width:100,height:2});
  rawPng.data.fill(Buffer.from([64,110,200,255]));
  const encoded = PNG.sync.write(rawPng).toString('base64');
  const imported = await fetch(base+'/import',{
    method:'POST',
    headers:{origin:dashboard.url,'content-type':'application/json'},
    body:JSON.stringify({url:'https://x.com/example/status/9999',text:'常用浏览器原帖',language:'zh',
      authorName:'示例',publishedAt:new Date().toISOString(),originals:[encoded],translated:[encoded]}),
  });
  assert.equal(imported.status,200);
  for(const name of ['原版-01.png','中文-01.png']) {
    const padded=PNG.sync.read(await readFile(join(root,'trends','archives','9999',name)));
    assert.equal(padded.width,112);
    assert.deepEqual([...padded.data.subarray(20,28)],[0,0,0,255,64,110,200,255]);
    assert.deepEqual([...padded.data.subarray(424,428)],[0,0,0,255]);
  }
  const collectionApi=(path,body)=>fetch(dashboard.url+'/api/collection'+path,{
    method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},body:JSON.stringify(body),
  });
  assert.equal((await collectionApi('/col-x-9999/stage',{stage:'staging'})).status,200);
  await page.getByRole('link',{name:'X 内容搜索',exact:true}).click();
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  const statusFilter=page.getByLabel('流转状态');
  const collectionCards=page.locator('#collection-results .collection-card');
  await collectionCards.first().waitFor();
  assert.equal(await statusFilter.inputValue(),'collected');
  assert.equal(await collectionCards.count(),1);
  let aiDraft = '字'.repeat(501);
  await page.route('**/api/blogs/generate', route => route.fulfill({
    json:{ markdown:aiDraft, bodyLength:{ min:1, max:500 } },
  }));
  await collectionCards.first().getByRole('button',{name:'编辑文案与图片顺序'}).click();
  const editor=page.getByRole('dialog',{name:/精修作品/});
  const caption=editor.locator('#col-edit-body');
  const captionCount=editor.locator('#col-edit-body-count');
  await caption.fill('原有正文');
  await editor.locator('#col-edit-topics').fill('话题');
  assert.match(await captionCount.innerText(), /正文 4 字 · 含话题 8 \/ 1000/u);
  await editor.getByLabel('AI 正文最多字数（可选）').fill('500');
  const rewrite=editor.getByRole('button',{name:'AI 改写正文'});
  const accept=editor.getByRole('button',{name:'接受 AI 建议'});
  await rewrite.click();
  await editor.getByText('AI 正文 501 字 · 目标 1–500 字 · 未达到目标范围',{exact:true}).waitFor();
  assert.equal(await caption.inputValue(),'原有正文');
  await accept.click();
  assert.equal((await caption.inputValue()).length,501);

  aiDraft='字'.repeat(998);
  await rewrite.click();
  await accept.click();
  await editor.getByText(/当前 1002 字/u).waitFor();
  assert.equal((await caption.inputValue()).length,501);
  await editor.getByLabel('作品正文',{exact:true}).fill('字'.repeat(996));
  await accept.click();
  assert.equal((await caption.inputValue()).length,996);
  assert.match(await captionCount.innerText(), /含话题 1000 \/ 1000/u);
  await editor.getByRole('button',{name:'关闭',exact:true}).click();
  await page.unroute('**/api/blogs/generate');

  await statusFilter.selectOption('staging');
  await page.locator('#collection-results').getByText('已推送发布管理',{exact:true}).waitFor();
  assert.equal(await page.locator('#collection-results').getByRole('button',{name:'移回收藏'}).count(),0);
  await statusFilter.selectOption('all');
  const cardSizes=await collectionCards.evaluateAll(cards=>cards.map(card=>[card.offsetWidth,card.offsetHeight]));
  assert.equal(cardSizes.length,2);
  assert.ok(cardSizes[0].every((size,index)=>Math.abs(size-cardSizes[1][index])<=1));
  await page.getByLabel('全选当前筛选').check();
  await page.getByText('已选 2 / 2',{exact:true}).waitFor();
  await statusFilter.selectOption('collected');
  await page.getByText('已选 1 / 1',{exact:true}).waitFor();
  await page.getByLabel('全选当前筛选').uncheck();
  await page.getByRole('link',{name:'发布管理',exact:true}).click();
  const staging=page.locator('#staging-list');
  await staging.getByRole('button',{name:'返回收藏',exact:true}).click();
  await staging.getByText(/待发配置台为空/).waitFor();
  assert.ok((await fetch(dashboard.url+'/api/collection').then(r=>r.json())).items
    .some(item=>item.id==='col-x-9999' && item.stage==='collected'));
  const beforeLengthCheck=dashboard.queue.snapshot().counts.total;
  const overLimit=await fetch(dashboard.url+'/api/queue/enqueue',{
    method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},
    body:JSON.stringify({kind:'direct_publish',account:'main',content:{
      kind:'gallery', title:'超长文案', description:'字'.repeat(1000), topics:['话题'],
      images:['/unused.png'], visibility:'private',
    }}),
  });
  assert.equal(overLimit.status,400);
  assert.match((await overLimit.json()).error,/当前 1004 字/u);
  assert.equal(dashboard.queue.snapshot().counts.total,beforeLengthCheck);
  dashboard.queue.enqueue({kind:'direct_publish',collectionId:'col-x-9999',account:'main',title:'队列失败测试'},async()=>{
    throw new Error('页面未完整保留填写内容（写入 1731 字，页面保留 1001 字）');
  });
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  await page.getByRole('link',{name:'发布管理',exact:true}).click();
  const failedTask=page.locator('#queue-list .result-card').filter({hasText:'队列失败测试'});
  await failedTask.getByText(/抖音文案超过编辑器限制/).waitFor();
  assert.equal(await failedTask.getByRole('button',{name:'重试任务'}).count(),0);
  await failedTask.getByRole('button',{name:'退回待发配置'}).click();
  await staging.getByRole('button',{name:'编辑文案',exact:true}).waitFor();
  page.once('dialog',dialog=>dialog.accept());
  await failedTask.getByRole('button',{name:'删除任务记录'}).click();
  await failedTask.waitFor({state:'detached'});
  page.once('dialog',dialog=>dialog.accept());
  await staging.getByRole('button',{name:'删除素材'}).click();
  await staging.getByText(/待发配置台为空/).waitFor();
  assert.ok(!(await fetch(dashboard.url+'/api/collection').then(r=>r.json())).items.some(item=>item.id==='col-x-9999'));
  await fetch(base+'/9999/purge',{method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},body:'{}'});
  for(const id of ['9997','9998']){
    const added=await fetch(base+'/import',{
      method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},
      body:JSON.stringify({url:`https://x.com/example/status/${id}`,text:`批量删除测试${id}`,language:'zh',
        authorName:'测试',publishedAt:new Date().toISOString(),originals:[encoded],translated:[encoded]}),
    });
    assert.equal(added.status,200);
  }
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  const collectionSearch=page.locator('#col-search');
  await collectionSearch.fill('批量删除测试');
  await page.getByText('已选 0 / 2',{exact:true}).waitFor();
  await page.getByLabel('全选当前筛选').check();
  page.once('dialog',dialog=>{assert.match(dialog.message(),/选中的 2 条/);return dialog.accept();});
  await page.getByRole('button',{name:'删除选中',exact:true}).click();
  await page.getByText('已删除 2 条。',{exact:true}).waitFor();
  await collectionSearch.clear();
  for(const id of ['9997','9998']) {
    const state=await fetch(base+'/'+id).then(r=>r.json());
    assert.equal(state.deleted,'trashed');
    await fetch(base+'/'+id+'/purge',{method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},body:'{}'});
  }
  // 推送至发布管理（统一单向漏斗）
  await page.getByRole('button',{name:'推送至发布管理',exact:true}).click();
  await page.getByText(/已推送至「3\.1 发布管理」/).waitFor();
  await page.getByRole('link',{name:'发布管理',exact:true}).click();
  await page.locator('#staging-list .result-card').first().waitFor();
  await page.locator('#staging-list').getByRole('button',{name:'一键入队发布'}).first().click();
  await page.getByRole('dialog',{name:'核对发布任务'}).waitFor();
  assert.equal(dashboard.queue.snapshot().items.length,0);
  await page.getByRole('dialog').getByRole('button',{name:'关闭'}).click();
  assert.equal(dashboard.queue.snapshot().items.length,0);
  dashboard.queue.setPaused(true);
  await staging.getByRole('button',{name:'一键入队发布'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'确认无误，加入发布队列'}).click();
  await staging.getByText(/待发配置台为空/).waitFor();
  const [queued]=dashboard.queue.snapshot().items;
  assert.equal(queued.collectionId,'col-x-12346');
  assert.equal(queued.status,'queued');
  assert.equal((await collectionApi('/dispatch',{ids:['col-x-12346']})).status,400);
  assert.equal((await collectionApi('/col-x-12346/delete',{})).status,400);
  for(const path of ['/12346/delete','/clear']){
    const blocked=await fetch(base+path,{
      method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},body:'{}',
    });
    assert.equal(blocked.status,400);
  }
  assert.ok((await fetch(dashboard.url+'/api/collection').then(r=>r.json())).items
    .some(item=>item.id==='col-x-12346' && item.stage==='dispatched'));
  dashboard.queue.deletePaused(queued.id);
  dashboard.queue.setPaused(false);
  await page.getByRole('button',{name:'返回收藏管理',exact:true}).click();
  await page.locator('#collection-results').getByText(/当前筛选下没有作品/).waitFor();
  await statusFilter.selectOption('dispatched');
  await page.locator('#collection-results').getByText('已入队记录',{exact:true}).waitFor();
  await statusFilter.selectOption('all');
  // 同时验证通过草稿 API 创建本地草稿后图片被独立拷贝保存
  const draftResp=await fetch(base+'/12346/draft',{
    method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},
    body:JSON.stringify({account:'main'}),
  });
  assert.equal(draftResp.status,200);
  assert.equal(releases.length,0);
  await page.getByRole('link',{name:'X 内容搜索'}).click();
  await page.getByRole('button',{name:'收藏',exact:true}).click();
  await page.getByLabel('标签（逗号分隔）').fill('agent, 热门');
  await page.getByRole('button',{name:'保存收藏'}).click();
  await page.getByText('已保存到收藏库。').waitFor();
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  await page.getByRole('button',{name:'链接备忘（待抓取）'}).click();
  await page.locator('#library-results').getByText('需要收藏的帖子 · AI Agent',{exact:true}).waitFor();

  const legacyResponse=await fetch(dashboard.url+'/api/trends/chrome-query',{
    method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},
    body:JSON.stringify({keywords:['AI Agent','MCP']}),
  });
  assert.equal(legacyResponse.status,400);
  assert.match((await legacyResponse.json()).error,/请刷新工作台/);

  // Exercise the real workbench script and Chrome message client on its allowed origin.
  const normal=await chrome.newPage();
  const consoleErrors=[];
  normal.on('pageerror',error=>consoleErrors.push(error.message));
  await normal.route('http://127.0.0.1:43877/**',async route=>{
    const request=route.request();
    const path=new URL(request.url());
    const response=await normal.request.fetch(dashboard.url+path.pathname+path.search,{
      method:request.method(),headers:{...request.headers(),origin:dashboard.url},
      data:request.postDataBuffer() ?? undefined,
    });
    await route.fulfill({response});
  });
  await normal.addInitScript(({date})=>{
    localStorage.setItem('x-browser-mode','normal');
    window.testChromeQueries=[];
    window.testChromeActive=0;
    window.testChromePeak=0;
    window.chrome.runtime={sendMessage(_id,request,reply) {
      if(request.type==='status') {
        reply({ok:true,value:{connected:true,handle:'example'}});
      } else if(request.type==='search-tabs') {
        reply({ok:true,value:{tabs:[{id:7},{id:8}]}});
      } else if(request.type==='search') {
        const query=new URL(request.url).searchParams.get('q');
        window.testChromeQueries.push({query,tabId:request.tabId});
        window.testChromePeak=Math.max(window.testChromePeak,++window.testChromeActive);
        const row={href:'https://x.com/example/status/12346',date,text:'AI Agent and MCP',
          likes:'100',reposts:'0',replies:'0',quotes:null,impressions:null};
        const rows=query.startsWith('"AI Agent"') ? [row] :
          [row,{...row,href:'https://x.com/example/status/12349',likes:'20',text:'MCP update'}];
        setTimeout(()=>{
          window.testChromeActive--;
          reply({ok:true,value:{rows}});
        },120);
      } else reply({ok:false,error:'Unexpected capture'});
    }};
  },{date:posted(2)});
  await normal.goto('http://127.0.0.1:43877/');
  await normal.getByRole('textbox',{name:'关键词',exact:true}).fill('AI Agent、MCP');
  await normal.getByText('识别到 2 个关键词 · AI Agent / MCP',{exact:true}).waitFor();
  await normal.locator('#search-limit').evaluate(select=>{select.add(new Option('1','1'));select.value='1';});
  await normal.getByRole('button',{name:'搜索 X',exact:true}).click();
  await normal.getByText('已逐个查询 2/2 个关键词，结果已去重。',{exact:true}).waitFor();
  await normal.getByText('「AI Agent」· 1 条符合条件的帖子',{exact:true}).waitFor();
  await normal.getByText('「MCP」· 2 条符合条件的帖子',{exact:true}).waitFor();
  await normal.getByText('找到 2 条符合条件的帖子，展示 1 条。',{exact:true}).waitFor();
  const normalQueries=await normal.evaluate(()=>window.testChromeQueries);
  assert.deepEqual(normalQueries.map(item=>item.query.split('"')[1]),['AI Agent','MCP']);
  assert.ok(normalQueries.every(item=>!item.query.includes(' OR ')));
  assert.deepEqual(normalQueries.map(item=>item.tabId),[7,8]);
  assert.equal(await normal.evaluate(()=>window.testChromePeak),2);
  await normal.getByRole('button',{name:'搜索 X',exact:true}).waitFor();
  await normal.getByLabel('并发标签页').selectOption('1');
  await normal.evaluate(()=>{
    window.testChromeQueries.length=0;
    window.testChromePeak=0;
  });
  await normal.getByRole('button',{name:'搜索 X',exact:true}).click();
  await normal.getByText('已逐个查询 2/2 个关键词，结果已去重。',{exact:true}).waitFor();
  assert.equal(await normal.evaluate(()=>window.testChromePeak),1);
  assert.equal(await normal.evaluate(()=>window.testChromeQueries.length),2);
  assert.deepEqual(consoleErrors,[]);
  await normal.close();

  const requestArchive=async (path,data)=>fetch(base+path,data===undefined ? {} : {
    method:'POST',headers:{origin:dashboard.url,'content-type':'application/json'},body:JSON.stringify(data),
  });
  const draftImages=agent.douyin_drafts({account:'main'})[0].content.images;
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  await page.getByRole('button',{name:'作品收藏（可编辑发布）'}).click();
  // 先测试取消删除
  page.once('dialog', d => d.dismiss());
  await page.locator('#collection-results').getByRole('button',{name:'删除',exact:true}).click();
  assert.equal(await page.locator('#collection-results .result-card').count(), 1);
  // 再确认删除（将 X 素材移入回收站）
  page.once('dialog', d => d.accept());
  await page.locator('#collection-results').getByRole('button',{name:'删除',exact:true}).click();
  await page.locator('#collection-results').getByText(/当前筛选下没有作品/).waitFor();
  assert.deepEqual(await (await requestArchive('/12346')).json(),{item:null,deleted:'trashed'});
  assert.equal((await requestArchive('/12346/file/'+encodeURIComponent('原版-01.png'))).status,404);
  assert.equal((await readFile(draftImages[0])).compare(png),0);

  await page.getByRole('button',{name:'X 素材回收站'}).click();
  await page.locator('#col-trash-results .result-card').first().waitFor();
  const capturesBeforeRestore=originalRequests;
  await page.getByRole('link',{name:'X 内容搜索'}).click();
  await page.getByRole('button',{name:'搜索 X',exact:true}).click();
  await page.getByText(/已保存 [2-9] 张原版截图。/).waitFor();
  assert.equal(originalRequests,capturesBeforeRestore);
  await page.getByRole('link',{name:'收藏管理',exact:true}).click();
  await page.getByRole('button',{name:'X 素材回收站'}).click();
  await page.locator('#col-trash-results').getByText('回收站为空。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'作品收藏（可编辑发布）'}).click();
  await page.locator('#collection-results .result-card').first().waitFor();
  assert.deepEqual(await readFile(join(archive,'原版-01.png')),png);

  page.once('dialog', d => d.accept());
  await page.locator('#collection-results').getByRole('button',{name:'删除',exact:true}).click();
  await page.locator('#collection-results').getByText(/当前筛选下没有作品/).waitFor();
  await page.getByRole('button',{name:'X 素材回收站'}).click();
  page.once('dialog', d => d.accept());
  await page.locator('#col-trash-results').getByRole('button',{name:'永久删除',exact:true}).click();
  await page.locator('#col-trash-results').getByText('回收站为空。',{exact:true}).waitFor();
  assert.deepEqual(await (await requestArchive('/12346')).json(),{item:null,deleted:null});
  assert.equal((await readFile(draftImages[0])).compare(png),0);

  await page.getByRole('link',{name:'X 内容搜索'}).click();
  await page.getByRole('button',{name:'搜索 X',exact:true}).click();
  await page.getByText(/已保存 [2-9] 张原版截图和文案 TXT/).waitFor();
  assert.equal(originalRequests,capturesBeforeRestore+1);
  const recaptured=await (await requestArchive('')).json();
  assert.equal(recaptured.filter(entry=>entry.id==='12346').length,1);
  await page.getByRole('button',{name:'搜索 X',exact:true}).click();
  await page.getByText(/已保存 [2-9] 张原版截图。/).waitFor();
  assert.equal(originalRequests,capturesBeforeRestore+1);
  assert.equal((await (await requestArchive('')).json()).filter(entry=>entry.id==='12346').length,1);

  await page.getByRole('link',{name:'发布管理',exact:true}).click();
  await page.locator('#manual-publish-drawer summary').click();
  await page.getByLabel('本地草稿').selectOption('');
  await page.getByLabel('作品类型').selectOption('gallery');
  await page.getByLabel('可见范围').selectOption('private');
  await page.getByLabel('标题',{exact:true}).fill('浏览器图文测试');
  await page.getByLabel('图片',{exact:true}).setInputFiles({name:'demo.png',mimeType:'image/png',buffer:Buffer.from('fixture')});
  await page.getByRole('button',{name:'准备发布预览'}).click();
  await page.getByRole('heading',{name:'核对发布预览'}).waitFor();
  assert.equal(releases.length,0);
  await page.getByRole('button',{name:'确认执行'}).click();
  await page.locator('#workspace-modal').getByText('审核中',{exact:true}).waitFor();
  assert.equal(releases.length,1);
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await page.getByLabel('本地草稿').selectOption('');
  await page.getByLabel('标题',{exact:true}).fill('等待本机排期');
  await page.getByLabel('正文',{exact:true}).fill('这条草稿等待执行。');
  await page.getByLabel('发布方式').selectOption('local');
  await page.getByLabel('发布时间（北京时间）').fill('2031-12-01T12:00');
  await page.getByRole('button',{name:'准备发布预览'}).click();
  await page.getByRole('heading',{name:'核对发布预览'}).waitFor();
  await page.getByRole('button',{name:'确认执行'}).click();
  await page.locator('#workspace-modal').getByText('排期中 · 2031-12-01 12:00（北京时间）',{exact:true}).waitFor();
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await page.getByRole('link',{name:'作品与排期'}).click();
  await page.getByText(/已加载 .* 条本机任务/).waitFor();
  const scheduledCard=page.locator('#works-results .result-card').filter({has:page.getByRole('button',{name:'取消排期',exact:true})});
  await scheduledCard.locator('[data-outcome=scheduled]').getByText('排期中',{exact:true}).waitFor();
  await scheduledCard.getByText('计划发布 · 2031-12-01 12:00（北京时间）',{exact:true}).waitFor();
  await page.getByRole('button',{name:'取消排期',exact:true}).click();
  await page.getByRole('heading',{name:'核对取消排期'}).waitFor();
  await page.getByRole('button',{name:'确认执行'}).click();
  await page.locator('#workspace-modal').getByText('已取消',{exact:true}).waitFor();
  assert.equal(releases.length,1);
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  const localJobs=[
    {state:'submitted',title:'只收到提交回执'},
    {state:'unknown',title:'提交结果不明',message:'浏览器操作超时。',submissionId:'manual-review',canManuallyReview:true},
    {state:'submitted',title:'收到成功回执但作品暂未匹配',submissionId:'success-receipt',
      message:'平台回查暂无唯一匹配的作品。',receipt:'发布成功'},
    {state:'published',title:'已确认发布'},
  ];
  await page.route('**/api/douyin/works',route=>route.fulfill({json:{account:'main',jobs:localJobs,works:null}}));
  await page.getByRole('button',{name:'刷新本机排期'}).click();
  const currentJobs=page.locator('#works-results');
  await currentJobs.locator('[data-outcome=published]').getByText('发布成功',{exact:true}).waitFor();
  await currentJobs.locator('[data-outcome=submitted]').getByText('已提交',{exact:true}).waitFor();
  const unresolved=currentJobs.locator('.result-card').filter({hasText:'提交结果不明'});
  await unresolved.locator('[data-outcome=unknown]').getByText('结果待核实',{exact:true}).waitFor();
  assert.equal(await unresolved.locator('[data-outcome=published]').count(),0);
  const receiptPending=currentJobs.locator('.result-card').filter({hasText:'收到成功回执但作品暂未匹配'});
  await receiptPending.locator('[data-outcome=receipt_pending]').getByText('发布成功回执 · 待核实',{exact:true}).waitFor();
  await page.getByLabel('筛选状态').selectOption('unknown');
  assert.equal(await currentJobs.locator('.result-card').count(),1);
  assert.equal(await receiptPending.count(),0);
  await page.getByLabel('筛选状态').selectOption('receipt_pending');
  assert.equal(await currentJobs.locator('.result-card').count(),1);
  assert.equal(await unresolved.count(),0);
  let releaseLookup;
  const permissionToRespond=new Promise(resolve=>{releaseLookup=resolve;});
  await page.route('**/api/douyin/job',async route=>{
    await permissionToRespond;
    await route.fulfill({json:{...localJobs[2],state:'published',message:null,
      work:{id:'123',link:'https://www.douyin.com/video/123'}}});
  });
  await receiptPending.getByRole('button',{name:'回查状态'}).click();
  const checking=receiptPending.getByRole('button',{name:'正在回查抖音…'});
  await checking.waitFor();
  assert.equal(await checking.isDisabled(),true);
  releaseLookup();
  await page.locator('#works-local-feedback[data-lookup=published]').getByText(/已从抖音作品列表核实发布成功/).waitFor();
  await page.getByLabel('筛选状态').selectOption('published');
  await receiptPending.locator('[data-outcome=published]').getByText('发布成功',{exact:true}).waitFor();
  await receiptPending.getByRole('link',{name:'打开作品'}).waitFor();
  await page.route('**/api/douyin/job/manual-result',route=>{
    assert.deepEqual(route.request().postDataJSON(),{
      submissionId:'manual-review',result:'not_published',note:'后台未找到作品',
    });
    return route.fulfill({json:{job:{
      ...localJobs[1],state:'failed',message:null,canManuallyReview:false,
      manualReview:{result:'not_published',note:'后台未找到作品',reviewedAt:Date.now()},
    }}});
  });
  await page.getByLabel('筛选状态').selectOption('unknown');
  await unresolved.getByRole('button',{name:'人工核实'}).click();
  const manualDialog=page.getByRole('dialog',{name:'回填人工核实结果'});
  await manualDialog.getByLabel('核实结果').selectOption('not_published');
  await manualDialog.getByLabel('核实备注（可选）').fill('后台未找到作品');
  await manualDialog.getByRole('button',{name:'保存人工结果'}).click();
  await page.locator('#works-local-feedback').getByText('人工确认未发布',{exact:true}).waitFor();
  await page.getByLabel('筛选状态').selectOption('manual');
  await unresolved.locator('[data-outcome=manual_not_published]').waitFor();
  await unresolved.getByText(/后台未找到作品/u).waitFor();

  const batchJobs=[
    {state:'unknown',title:'批量核实成功',submissionId:'batch-published',canManuallyReview:true},
    {state:'submitted',title:'批量核实失败',submissionId:'batch-error',receipt:'发布成功',canManuallyReview:true},
    {state:'published',title:'已发布不用核实',submissionId:'batch-skip'},
  ];
  await page.unroute('**/api/douyin/works');
  await page.route('**/api/douyin/works',route=>route.fulfill({json:{account:'main',jobs:batchJobs,works:null}}));
  let batchCalls=0;
  const batchResponse={results:[
    {submissionId:'batch-published',job:{...batchJobs[0],state:'published',canManuallyReview:false}},
    {submissionId:'batch-error',job:{...batchJobs[1],refreshError:'测试网络超时'}},
  ]};
  await page.route('**/api/douyin/jobs/lookup',route=>{
    batchCalls++;
    assert.deepEqual(new Set(route.request().postDataJSON().submissionIds),new Set(['batch-published','batch-error']));
    return route.fulfill({json:batchResponse});
  });
  await page.getByLabel('筛选状态').selectOption('all');
  await page.getByRole('button',{name:'刷新本机排期'}).click();
  const verifyBatch=page.getByRole('button',{name:'一键核实',exact:true});
  await page.getByRole('checkbox',{name:'全选可核实任务'}).check();
  await verifyBatch.click();
  await page.getByText('核实完成 · 已发布 1 · 仍待核实 0 · 其他状态 0 · 回查失败 1',{exact:true}).waitFor();
  await currentJobs.getByText('回查失败 · 测试网络超时',{exact:true}).waitFor();
  assert.equal(batchCalls,1);
  assert.equal(await page.getByRole('checkbox',{name:'选中核实 批量核实失败'}).isChecked(),true);
  assert.equal(await page.getByRole('checkbox',{name:'选中核实 批量核实成功'}).count(),0);

  batchJobs[0]=batchResponse.results[0].job;
  batchJobs.push({state:'unknown',title:'另一个人工核实任务',submissionId:'batch-manual',canManuallyReview:true});
  await page.getByRole('button',{name:'刷新本机排期'}).click();
  await page.getByRole('checkbox',{name:'选中核实 另一个人工核实任务'}).waitFor();
  await page.route('**/api/douyin/jobs/manual-result',route=>{
    const payload=route.request().postDataJSON();
    assert.deepEqual(new Set(payload.submissionIds),new Set(['batch-error','batch-manual']));
    assert.equal(payload.result,'not_published');
    return route.fulfill({json:{results:[
      {submissionId:'batch-manual',job:{...batchJobs[3],state:'failed',
        manualReview:{result:'not_published',reviewedAt:Date.now()}}},
      {submissionId:'batch-error',error:'记录已发生变化'},
    ]}});
  });
  await page.getByRole('checkbox',{name:'全选可核实任务'}).check();
  await page.getByRole('button',{name:'一键人工核实'}).click();
  const batchManual=page.getByRole('dialog',{name:'回填人工核实结果'});
  await batchManual.getByLabel('核实结果').selectOption('not_published');
  await batchManual.getByRole('button',{name:'保存人工结果'}).click();
  await page.getByText('人工核实已保存 1 条 · 失败 1 条',{exact:true}).waitFor();
  await currentJobs.getByText('人工确认未发布',{exact:true}).waitFor();
  assert.equal(await page.getByRole('checkbox',{name:'选中核实 批量核实失败'}).isChecked(),true);



  assert.deepEqual(errors,[]);
  await xBrowser.close();
  const reopened=new XBrowser(xProfile,xOptions);
  try {
    assert.equal((await reopened.status()).state,'not_checked');
    const verified=await reopened.status(true);
    assert.equal(verified.state,'connected');
    assert.equal(verified.handle,'mock_user');
  } finally {await reopened.close();}
});
