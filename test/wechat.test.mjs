import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HttpApp } from '../dist/http/kernel.js';
import { errorHandler, localOriginGuard } from '../dist/http/middlewares.js';
import { registerWechatRoutes } from '../dist/http/routes/wechat.js';
import { PublishQueue } from '../dist/queue.js';
import { WechatApi } from '../dist/wechat-api.js';
import { WechatPublisher } from '../dist/wechat.js';

test('微信公众号共用预览和队列，草稿可更新，发表状态可回查', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-flow-'));
  const path = join(root, 'slide-01.png');
  const secondPath = join(root, 'slide-02.png');
  await Promise.all([writeFile(path, 'fixture image 1'), writeFile(secondPath, 'fixture image 2')]);
  const calls = [];
  const drafts = new Map();
  let publicationStatus = 1;
  let allowPublish = false;
  let dropPublish = false;
  let loseBrowserDraftResponse = false;
  let nextMedia = 0;
  const browserCalls = [];
  const provider = new WechatApi(async (url, options) => {
    assert.equal(url.origin, 'https://api.weixin.qq.com');
    const body = options.body instanceof FormData ? options.body : JSON.parse(options.body);
    const route = url.pathname;
    calls.push({ route, body });
    if (route === '/cgi-bin/stable_token') return Response.json({ access_token: 'fixture-token', expires_in: 7200 });
    assert.equal(url.searchParams.get('access_token'), 'fixture-token');
    switch (route) {
      case '/cgi-bin/draft/count': return Response.json({ total_count: drafts.size });
      case '/cgi-bin/freepublish/batchget': return Response.json(allowPublish ? { total_count: 0 } : { errcode: 48001 });
      case '/cgi-bin/media/uploadimg': return Response.json({ url: `https://mmbiz.qpic.cn/fixture/${++nextMedia}` });
      case '/cgi-bin/material/add_material': return Response.json({ media_id: `image-${++nextMedia}` });
      case '/cgi-bin/draft/add': {
        const id = `draft-${drafts.size + 1}`;
        drafts.set(id, body.articles[0]);
        return Response.json({ media_id: id });
      }
      case '/cgi-bin/draft/get': return Response.json({ news_item: [drafts.get(body.media_id)] });
      case '/cgi-bin/draft/update': {
        assert.equal(body.index, 0);
        assert.ok(drafts.has(body.media_id));
        drafts.set(body.media_id, body.articles);
        return Response.json({ errcode: 0 });
      }
      case '/cgi-bin/freepublish/submit': {
        if (dropPublish) throw new TypeError('simulated loss of response');
        return Response.json({ publish_id: 'publish-1' });
      }
      case '/cgi-bin/freepublish/get':
        return Response.json({ publish_status: publicationStatus, article_detail: {
          item: [{ article_url: 'https://mp.weixin.qq.com/s/fixture' }],
        } });
      default: throw new Error(`Unexpected path ${route}`);
    }
  });
  const publisher = new WechatPublisher(root, provider);
  const queue = new PublishQueue();
  const app = new HttpApp().use(errorHandler()).use(localOriginGuard());
  const post = { id: 'test-blog', title: '测试原文', subtitle: '摘要示例', markdown: '## 测试正文\n\n<script>alert(1)</script>',
    authorName: '测试作者', slides: ['slide-01.png', 'slide-02.png'], updatedAt: 10 };
  const item = { id: 'col-test', sourceType: 'manual', title: '收藏材料', body: '图片说明', updatedAt: 2, images: [
    { path: secondPath, name: '第一张', enabled: true }, { path, name: '第二张', enabled: true },
  ] };
  registerWechatRoutes(app, {
    publisher, queue, imageRoots: [root],
    browser: {
      async open() { browserCalls.push('open'); },
      async bind() { return '浏览器公众号'; },
      async run(prepared, mode, ctx, beforeSubmit) {
        await ctx.checkpoint();
        beforeSubmit();
        browserCalls.push({ mode, savedDraftId: prepared.savedDraftId, format: prepared.format });
        if (mode === 'draft' && loseBrowserDraftResponse) {
          return { failed: true, requiresReview: true, submissionId: '54321', message: '保存结果待核对' };
        }
        return mode === 'draft' ? { message: '已保存', submissionId: '12345' }
          : { message: '已发表', workUrl: 'https://mp.weixin.qq.com/s/browser-test' };
      },
      async recheckDraft(prepared, repairMissingImages) {
        browserCalls.push({ recheck: prepared.savedDraftId, repairMissingImages });
        return repairMissingImages ? { id: prepared.savedDraftId } : undefined;
      },
    },
    blogs: { get: async () => post, slidePaths: () => [path, secondPath] },
    collection: { get: () => item },
  });
  const server = createServer((req, res) => void app.handle(req, res, `127.0.0.1:${server.address().port}`));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    queue.stop();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (route, body, status = 200) => {
    const response = await fetch(base + '/api/wechat/' + route, body === undefined ? {} : {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const settled = async task => {
    for (let i = 0; i < 100; i++) {
      const current = queue.snapshot().items.find(item => item.id === task.id);
      if (current && current.finishedAt) return current;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('queue task did not finish');
  };
  const source = { type: 'blog', id: post.id };
  const count = route => calls.filter(call => call.route === route).length;
  const stage = (previewId, mode, status) => request('submit', { previewId, mode }, status);
  const preview = (source, fields, format) => request('preview', { source, fields, format });

  assert.equal((await request('preview', { source }, 400)).error, '请先到系统设置连接微信公众号。');
  await request('browser/open', {});
  assert.equal((await request('browser/bind', {})).browserAccount.name, '浏览器公众号');
  const browserEditor = await request('preview', { source, channel: 'browser', format: 'newspic' });
  const browserDraft = await request('preview', { source, channel: 'browser', format: 'newspic', fields: browserEditor.fields });
  await settled((await stage(browserDraft.previewId, 'draft')).task);
  const browserSaved = await request('preview', { source, channel: 'browser', format: 'newspic', fields: browserEditor.fields });
  assert.equal(browserSaved.readyToPublish, true);
  const browserPublished = await settled((await stage(browserSaved.previewId, 'publish')).task);
  assert.equal(browserPublished.workUrl, 'https://mp.weixin.qq.com/s/browser-test');
  assert.deepEqual(browserCalls, [
    'open', { mode: 'draft', savedDraftId: undefined, format: 'newspic' },
    { mode: 'publish', savedDraftId: '12345', format: 'newspic' },
  ]);
  assert.equal(calls.length, 0);
  const recoverySource = { type: 'collection', id: item.id };
  const recoverEditor = await request('preview', { source: recoverySource, channel: 'browser' });
  const recoverInput = { source: recoverySource, channel: 'browser', format: 'newspic', fields: recoverEditor.fields };
  const recoverPreview = await request('preview', recoverInput);
  loseBrowserDraftResponse = true;
  const uncertain = await settled((await stage(recoverPreview.previewId, 'draft')).task);
  assert.equal(uncertain.requiresReview, true);
  const pendingBrowser = await request('preview', recoverInput);
  assert.equal(pendingBrowser.draftId, '54321');
  assert.equal(pendingBrowser.canRecheckDraft, true);
  assert.equal(pendingBrowser.readyToPublish, false);
  await stage(pendingBrowser.previewId, 'draft', 400);
  await request('browser/recheck', { ...recoverInput, fields: { ...recoverInput.fields, body: '另一个版本' } }, 400);
  await request('browser/recheck', recoverInput, 400);
  const recovered = await request('browser/recheck', { ...recoverInput, repairMissingImages: true });
  assert.deepEqual(recovered, { draftId: '54321', images: 2, verified: true });
  assert.equal((await request('preview', recoverInput)).readyToPublish, true);
  assert.deepEqual(browserCalls.slice(3), [
    { mode: 'draft', savedDraftId: undefined, format: 'newspic' },
    { recheck: '54321', repairMissingImages: false },
    { recheck: '54321', repairMissingImages: true },
  ]);
  const config = { name: '测试公众号', appId: 'wx1234567890abcdef', appSecret: 'fixture-secret', allowPublish: true };
  const configured = await request('settings', config);
  assert.equal(configured.account.appSecret, undefined);
  assert.equal((await request('check', {})).account.canPublish, false);
  assert.equal((await stat(join(root, 'wechat-state.json'))).mode & 0o777, 0o600);

  const editor = await preview(source);
  assert.equal(editor.format, 'news');
  const approved = await preview(source, { ...editor.fields, cover: 1 });
  assert.ok(approved.html.includes('&lt;script&gt;') && !approved.html.includes('<script>'));
  const before = await stage(approved.previewId, 'publish', 400);
  assert.match(before.error, /先检查发表权限/u);

  queue.setPaused(true);
  const draftTask = (await stage(approved.previewId, 'draft')).task;
  assert.equal(count('/cgi-bin/draft/add'), 0);
  queue.setPaused(true, draftTask.id);
  queue.setPaused(false);
  assert.equal(draftTask.kind, 'wechat_draft');
  queue.setPaused(false, draftTask.id);
  assert.equal((await settled(draftTask)).status, 'completed');
  assert.equal(drafts.get('draft-1').thumb_media_id, 'image-3');
  assert.match(drafts.get('draft-1').content, /mmbiz\.qpic\.cn\/fixture\/1/u);

  const same = await preview(source, approved.fields);
  assert.equal(same.readyToPublish, true);
  await settled((await stage(same.previewId, 'draft')).task);
  assert.equal(count('/cgi-bin/draft/add'), 1);
  const changed = await preview(source, { ...same.fields, title: '更新后的微信标题' });
  await settled((await stage(changed.previewId, 'draft')).task);
  assert.equal(drafts.get('draft-1').title, '更新后的微信标题');
  assert.equal(count('/cgi-bin/material/add_material'), 1);

  allowPublish = true;
  assert.equal((await request('check', {})).account.canPublish, true);
  const confirmed = await preview(source, changed.fields);
  const sent = await settled((await stage(confirmed.previewId, 'publish')).task);
  assert.equal(sent.submissionId, 'publish-1');
  assert.match(sent.message, /正在处理/u);
  publicationStatus = 0;
  assert.match((await request('publication', { publishId: sent.submissionId })).workUrl, /\/s\/fixture$/u);
  await stage(confirmed.previewId, 'publish', 400);
  assert.equal(count('/cgi-bin/freepublish/submit'), 1);

  const collected = { type: 'collection', id: item.id };
  const images = await preview(collected);
  assert.equal(images.format, 'newspic');
  const imageDraft = await preview(collected, images.fields);
  await settled((await stage(imageDraft.previewId, 'draft')).task);
  assert.deepEqual(drafts.get('draft-2').image_info.image_list, [
    { image_media_id: 'image-4' }, { image_media_id: 'image-5' },
  ]);
  assert.equal(drafts.get('draft-2').content, item.body);
  dropPublish = true;
  const pending = await preview(collected, images.fields);
  assert.equal((await settled((await stage(pending.previewId, 'publish')).task)).requiresReview, true);
  const blocked = await preview(collected, images.fields);
  assert.match(blocked.problem, /避免重复提交/u);
  await stage(blocked.previewId, 'publish', 400);
  assert.equal(count('/cgi-bin/freepublish/submit'), 2);
  const disk = JSON.parse(await readFile(join(root, 'wechat-state.json'), 'utf8'));
  assert.ok(Object.values(disk.receipts).some(receipt => receipt.pending === 'publish'));
});


test('公众号网页发表待核实支持人工恢复并持久保存结果', async t => {
  const root=await mkdtemp(join(tmpdir(),'hub-wechat-manual-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let publisher=new WechatPublisher(root);
  publisher.bindBrowser('测试号');
  const source={key:'audit',title:'测试',author:'测试',body:'正文',caption:'正文',version:'1',images:[{path:'/fixture.png',version:'1',url:'/fixture.png'}]};
  const fields={title:'测试',author:'测试',body:'正文',digest:'',cover:0};
  const interrupt={async run(_prepared,_mode,_ctx,mark){mark();return {failed:true,requiresReview:true};}};
  let draft=publisher.prepareBrowser(source,'newspic',fields);
  await publisher.runBrowser(interrupt,draft,'publish',{});
  publisher=new WechatPublisher(root);
  draft=publisher.prepareBrowser(source,'newspic',fields);
  assert.equal(publisher.browserStatus(draft.key).canReviewPublication,true);
  publisher.recordManualPublication(draft,{result:'not_published'});
  assert.equal(publisher.browserStatus(draft.key).problem,undefined);
  await publisher.runBrowser(interrupt,draft,'publish',{});
  publisher.recordManualPublication(draft,{result:'published',workUrl:'https://mp.weixin.qq.com/s/example',note:'后台核实'});
  const actual=new WechatPublisher(root).browserStatus(draft.key);
  assert.equal(actual.published,true);
  assert.equal(actual.manualReview.note,'后台核实');
  assert.equal(actual.canReviewPublication,false);
});
