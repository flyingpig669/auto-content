import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startDashboard} from '../dist/dashboard.js';
import {TrendSettings} from '../dist/trends/settings.js';
import {Trends} from '../dist/trends/tools.js';

test('配置中心连接账号并在浏览器保存与停用凭据', {timeout:25000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'content-hub-test-'));
  const settings = new TrendSettings(root);
  const trends = new Trends(settings);
  const accounts = [{name:'main',handle:'demo-123'}];
  const calls = [];
  const agent = {
    douyin_accounts:()=>accounts,
    douyin_drafts:()=>[],
    douyin_works:async()=>({jobs:[],works:[]}),
    douyin_connect(input) {
      calls.push(input);
      if (input.expectedHandle) {
        accounts.push({name:input.account,handle:input.expectedHandle});
        return {...input,state:'connected'};
      }
      return {...input,state:'browser_open',message:'请在 Chrome 中扫码。'};
    },
    douyin_browser(input) {calls.push(input);return {...input,state:'browser_open'};},
  };
  const dashboard = await startDashboard(agent,trends,0);
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(async () => {
    await browser.close();
    await new Promise(resolve=>dashboard.server.close(resolve));
    trends.close();
    await rm(root,{recursive:true,force:true});
  });
  const request = body=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const blocked = await fetch(dashboard.url+'/api/trends/credentials',request({xToken:'abc'}));
  assert.equal(blocked.status,403);

  const page = await browser.newPage({viewport:{width:1280,height:900}});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(dashboard.url+'/#settings');
  await page.getByText('已绑定 · demo-123').waitFor();
  await page.getByRole('button',{name:'打开窗口',exact:true}).click();
  await page.getByText('已打开 main 的抖音 Chrome 窗口',{exact:false}).waitFor();
  await page.getByLabel('账号别名').fill('editor-2');
  await page.getByRole('button',{name:'打开扫码窗口'}).click();
  await page.getByText('请在 Chrome 中扫码。').waitFor();
  await page.getByLabel('抖音号').fill('demo-567');
  await page.getByRole('button',{name:'核验并绑定'}).click();
  await page.getByText('已绑定 · demo-567').waitFor();
  assert.equal(calls[2].expectedHandle,'demo-567');

  const x = page.locator('[data-provider=x]');
  assert.equal(await x.isVisible(),false);
  await page.getByLabel('搜索模式').selectOption('api');
  await page.getByRole('button',{name:'保存模式'}).click();
  await x.getByLabel('Bearer Token').fill('fake-local-secret');
  await x.getByRole('button',{name:'保存',exact:true}).click();
  await x.getByText('已保存，下次搜索时生效。').waitFor();
  assert.equal(await x.getByLabel('Bearer Token').inputValue(),'');
  assert.equal(settings.getCredentials().xToken,'fake-local-secret');
  assert.equal((await stat(join(root,'providers.json'))).mode & 0o777,0o600);
  const statusBody = await (await fetch(dashboard.url+'/api/status')).text();
  assert.doesNotMatch(statusBody,/fake-local-secret/);
  assert.equal(JSON.parse(statusBody).providers.xApi,true);

  await page.getByLabel('搜索模式').selectOption('free');
  await page.getByRole('button',{name:'保存模式'}).click();
  await page.getByText('免费模式已开启。').waitFor();
  assert.equal(await x.isVisible(),false);
  assert.equal(settings.getCredentials().xToken,undefined);
  assert.equal((await trends.trend_search({keyword:'AI Agent',days:7,limit:1,sampleSize:10})).status,'host_search_needed');
  const attempt = request({provider:'x'});
  attempt.headers.origin = dashboard.url;
  const refused = await fetch(dashboard.url+'/api/trends/test',attempt);
  assert.equal(refused.status,400);
  assert.match((await refused.json()).error,/免费模式/);

  await page.getByLabel('搜索模式').selectOption('api');
  await page.getByRole('button',{name:'保存模式'}).click();
  await x.getByText('已配置',{exact:true}).waitFor();
  assert.equal(settings.getCredentials().xToken,'fake-local-secret');
  page.once('dialog',dialog=>dialog.accept());
  await x.getByRole('button',{name:'停用凭据'}).click();
  await x.getByText('未配置',{exact:true}).waitFor();
  assert.equal(settings.getCredentials().xToken,undefined);
  await x.getByRole('button',{name:'测试连接'}).click();
  await x.getByText('请先保存所选来源的凭据。').waitFor();

  // 测试前端翻译引擎与大模型配置表单
  const translation = page.locator('#translation-form');
  await translation.getByLabel('快捷预设').selectOption('deepseek');
  assert.equal(await translation.getByLabel('接口地址（Base URL）').inputValue(), 'https://api.deepseek.com/v1');
  assert.equal(await translation.getByLabel('模型名称').inputValue(), 'deepseek-chat');
  await translation.getByLabel('大模型 API Key').fill('sk-local-demo-key-9876');
  await translation.getByRole('button', { name: '保存翻译配置' }).click();
  await translation.getByText('翻译配置已保存并立即生效。').waitFor();
  assert.equal(await translation.getByLabel('大模型 API Key').inputValue(), '');
  assert.equal(settings.getTranslationConfig().llmApiKey, 'sk-local-demo-key-9876');
  assert.equal(settings.getTranslationConfig().llmBaseUrl, 'https://api.deepseek.com/v1');
  assert.equal(settings.getTranslationConfig().llmModel, 'deepseek-chat');
  const statusAfterLlm = await (await fetch(dashboard.url + '/api/status')).text();
  assert.doesNotMatch(statusAfterLlm, /sk-local-demo-key-9876/);
  assert.equal(JSON.parse(statusAfterLlm).translation.llmConfigured, true);
  assert.equal(JSON.parse(statusAfterLlm).translation.llmKeyHint, 'sk-l…9876');
  assert.equal((await stat(join(root, 'providers.json'))).mode & 0o777, 0o600);
  page.once('dialog', dialog => dialog.accept());
  await translation.getByRole('button', { name: '清除 API Key' }).click();
  await translation.getByText('已清除大模型 API Key。').waitFor();
  assert.equal(settings.getTranslationConfig().llmApiKey, undefined);

  await page.setViewportSize({width:375,height:800});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  assert.deepEqual(errors,[]);
});

test('已有 .env 和收藏沿用，停用覆盖旧凭据', async t => {
  const root = await mkdtemp(join(tmpdir(),'trend-migration-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'.env'),'X_BEARER_TOKEN=legacy-test-value\n',{mode:0o600});
  const settings = new TrendSettings(root);
  const before = new Trends(settings);
  before.trend_save({url:'https://x.com/example/status/1987654321123456789',tags:['AI']});
  before.close();
  const after = new Trends(settings);
  assert.equal(after.trend_library({limit:10,offset:0}).items[0].tags[0],'ai');
  assert.equal(settings.mode(),'free');
  assert.equal(settings.getCredentials().xToken,undefined);
  settings.setMode('api');
  assert.equal(settings.getCredentials().xToken,process.env.X_BEARER_TOKEN?.trim() || 'legacy-test-value');
  settings.save({xToken:null});
  assert.equal(settings.getCredentials().xToken,undefined);
  after.close();
});

test('九个页面共用固定工作区，窄屏不横向溢出，编辑弹窗的底部操作可达', {timeout:25_000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'workspace-layout-'));
  const trends = new Trends(new TrendSettings(root));
  const dashboard = await startDashboard({douyin_accounts:()=>[],douyin_drafts:()=>[]},trends,0);
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(async()=>{
    await browser.close();
    await new Promise(resolve=>dashboard.server.close(resolve));
    trends.close();
    await rm(root,{recursive:true,force:true});
  });

  const page = await browser.newPage();
  await page.goto(dashboard.url);
  const routes = ['search','blog','music','collection','publish','automation','works','comments','settings'];
  for (const viewport of [{width:1440,height:900},{width:1024,height:768},{width:390,height:844}]) {
    await page.setViewportSize(viewport);
    let desktopBounds;
    for (const route of routes) {
      await page.evaluate(hash=>{location.hash=hash;},route);
      await page.locator(`[data-screen="${route}"]`).waitFor();
      const geometry=await page.locator('#workspace').evaluate(node=>({
        bounds:{width:node.offsetWidth,height:node.offsetHeight},
        overflow:Math.max(document.documentElement.scrollWidth-innerWidth, node.scrollWidth-node.clientWidth),
        scroll:getComputedStyle(node).overflowY,
      }));
      assert.ok(geometry.overflow <= 1,`${route} at ${viewport.width}: ${JSON.stringify(geometry)}`);
      if(viewport.width>=1024) {
        desktopBounds ??= geometry.bounds;
        assert.deepEqual(geometry.bounds,desktopBounds,route);
        assert.equal(geometry.bounds.height,viewport.height);
        assert.equal(geometry.scroll,'auto');
      }
    }
  }

  const layout=await page.evaluate(async()=>{
    const ui=await import('/workspace-ui.js');
    const {dialog,body}=ui.openModal('长表单',{size:'editor'});
    const form=document.createElement('form');
    const disabled=ui.button('不可用',()=>{});
    disabled.disabled=true;
    const save=ui.button('保存',()=>{});
    for(let i=0;i<35;i++) form.append(ui.el('p',`正文段落 ${i}`));
    form.append(ui.modalActions(disabled,save));
    body.append(form);
    await ui.action(form,ui.feedback(),async()=>({message:'验证'}));
    const frame=dialog.getBoundingClientRect();
    const button=save.getBoundingClientRect();
    return {excluded:disabled.disabled, enabled:!save.disabled, bottom:button.bottom, limit:frame.bottom};
  });
  assert.equal(layout.excluded,true);
  assert.equal(layout.enabled,true);
  assert.ok(layout.bottom<=layout.limit+1,JSON.stringify(layout));
});
