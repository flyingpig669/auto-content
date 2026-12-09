import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WechatBrowser } from '../dist/wechat-browser.js';
import { loadWechatImages } from '../dist/wechat-content.js';

test('微信浏览器在已核对账号的编辑器保存草稿，发表等待人工验证', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-browser-'));
  const imagePath = join(root, 'slide.png');
  await writeFile(imagePath, 'fixture');
  const actual = [];
  let committed = 0;
  let savedPicture;
  let savedArticle;
  let draftBoxOpened = false;
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      const chunks = [];
      for await (const data of req) chunks.push(data);
      const content = JSON.parse(Buffer.concat(chunks));
      actual.push(content);
      if (content.format === 'newspic' && content.mode === 'draft') savedPicture = content;
      if (!content.format && content.mode === 'draft') savedArticle = content;
      res.end('ok');
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/') {
      res.end('<strong class="weui-desktop__name">测试公众号</strong><a href="/article">文章</a><button id="new">新的创作</button><a href="/picture" id="picture" hidden>贴图</a><a href="/drafts">草稿箱</a><script>document.getElementById("new").onclick=()=>document.getElementById("picture").hidden=false;</script>');
      return;
    }
    if (req.url === '/drafts') {
      draftBoxOpened = true;
      res.end(`<div class="weui-desktop-card__bd">
        <a href="#preview">公众号贴图</a>
        <span class="weui-desktop-tooltip__wrp weui-desktop-link">
          <a class="weui-desktop-icon-btn" href="/picture?appmsgid=12345">✎</a><span hidden>编辑</span>
        </span>
      </div>
        ${savedArticle ? '<a href="/article?appmsgid=12346">图文测试标题</a>' : ''}`);
      return;
    }
    if (req.url.startsWith('/picture')) {
      const existing = req.url.includes('appmsgid=') ? savedPicture : undefined;
      res.end(`<input aria-label="编辑标题" placeholder="请输入标题" value="${existing?.title ?? ''}">
        <div contenteditable="true" data-placeholder="请输入内容">${existing?.body ?? ''}</div>
        <div class="image-selector__bottom-list">${existing?.images.map(name => `<span class="image-selector__bottom-list-item"><img src="/fixture.png" alt="${name}"></span>`).join('') ?? ''}</div>
        <button id="add">添加贴图</button><button id="upload" hidden>本地上传</button>
        <input id="file" type="file" hidden multiple>
        <button id="save">保存为草稿</button><button id="publish">发表</button>
        <button id="verified" hidden>已扫码</button><p id="result"></p>
        <script>
        const field = id => document.getElementById(id);
        field('add').onclick = () => { field('upload').hidden = false; };
        field('upload').onclick = () => field('file').click();
        field('file').onchange = e => {
          for (const file of e.target.files) {
            const image = document.createElement('img');
            image.alt = file.name;
            image.src = '/fixture.png';
            const thumbnail = document.createElement('span');
            thumbnail.className = 'image-selector__bottom-list-item';
            thumbnail.append(image);
            document.querySelector('.image-selector__bottom-list').append(thumbnail);
          }
        };
        const send = async mode => {
          await fetch('/cgi-bin/operate_appmsg', { method:'POST', body:JSON.stringify({
            format:'newspic', mode, title:document.querySelector('input[placeholder]').value,
            body:document.querySelector('[contenteditable]').innerText,
            images:[...document.querySelectorAll('.image-selector__bottom-list img')].map(img => img.alt),
          }) });
          if (mode === 'draft') history.replaceState(null, '', '/picture?appmsgid=12345');
          field('result').textContent = mode === 'draft' ? '草稿保存成功' : '发表成功';
        };
        field('save').onclick = () => send('draft');
        field('publish').onclick = () => { field('verified').hidden = false; };
        field('verified').onclick = () => send('publish');
        </script>`);
      return;
    }
    const existing = req.url.includes('appmsgid=') ? savedArticle : undefined;
    res.end(`<textarea id="title" placeholder="标题">${existing?.title ?? ''}</textarea>
      <input id="author" placeholder="作者"><textarea id="digest" placeholder="摘要"></textarea>
      <div id="js_ueditor"><div class="ProseMirror" contenteditable="true">${existing?.body ?? ''}</div></div>
      <div id="js_insertimg"><input type="file" multiple></div><div id="js_cover_area"><img alt="封面"></div>
      <button id="save">保存为草稿</button><button id="publish">发表</button><button id="verified" hidden>已扫码</button>
      <p id="result"></p><script>
      const field = id => document.getElementById(id);
      const editor = document.querySelector('.ProseMirror');
      editor.addEventListener('paste', e => { e.preventDefault(); editor.innerHTML = e.clipboardData.getData('text/html'); });
      document.querySelector('input[type=file]').addEventListener('change', e => {
        for (const file of e.target.files) {
          const image = document.createElement('img');
          image.alt = file.name;
          editor.append(image);
        }
      });
      const send = async mode => {
        await fetch('/cgi-bin/operate_appmsg', { method:'POST', body:JSON.stringify({
          mode, title:field('title').value, author:field('author').value, digest:field('digest').value,
          body:editor.innerHTML,
        }) });
        if (mode === 'draft') history.replaceState(null, '', '/article?appmsgid=12346');
        field('result').textContent = mode === 'draft' ? '草稿保存成功' : '发表成功';
      };
      field('save').onclick = () => send('draft');
      field('publish').onclick = () => { field('verified').hidden = false; };
      field('verified').onclick = () => send('publish');
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = new WechatBrowser(root, { origin, headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(await browser.bind(), '测试公众号');
  const images = await loadWechatImages([{ path: imagePath, url: '/image', name: 'slide.png' }], [root]);
  const draft = {
    name: '测试公众号', format: 'news', content: { images },
    fields: { title: '图文测试标题', author: '作者', body: '## 图文正文', digest: '测试摘要', cover: 0 },
  };
  const notifications = [];
  const ctx = {
    setStage() {},
    async checkpoint(message) {
      if (!message) return;
      notifications.push(message);
      assert.match(message, /扫码或验证码/u);
      // The fixture represents the user finishing verification in the dedicated window.
      await browser.page.getByRole('button', { name: '已扫码' }).click();
    },
  };
  assert.match((await browser.run(draft, 'draft', ctx, () => committed++)).message, /草稿箱重新打开/u);
  assert.match((await browser.run(draft, 'publish', ctx, () => committed++)).message, /已发表/u);
  assert.equal(notifications.length, 1);
  assert.equal(committed, 2);
  assert.deepEqual(actual.map(entry => entry.mode), ['draft', 'publish']);
  for (const result of actual) {
    assert.equal(result.title, draft.fields.title);
    assert.equal(result.author, draft.fields.author);
    assert.equal(result.digest, draft.fields.digest);
    assert.match(result.body, /<h2[^>]*>.*图文正文<\/h2>/u);
    assert.match(result.body, /<img alt="slide\.png">/u);
  }
  const secondImagePath = join(root, 'extra.png');
  await writeFile(secondImagePath, 'fixture-2');
  const picture = {
    ...draft, format: 'newspic', content: { images: await loadWechatImages([
      { path: imagePath, url: '/one', name: 'slide.png' }, { path: secondImagePath, url: '/two', name: 'extra.png' },
    ], [root]) },
    fields: { ...draft.fields, title: '公众号贴图', body: '这是贴图的说明。' },
  };
  const saved = await browser.run(picture, 'draft', ctx, () => committed++);
  assert.equal(saved.submissionId, '12345');
  await Promise.all(browser.page.context().pages().filter(page => page.url().includes('appmsgid=12345')).map(page => page.close()));
  draftBoxOpened = false;
  const fromDraft = await browser.run({ ...picture, alreadySaved: true, savedDraftId: saved.submissionId }, 'publish', ctx, () => committed++);
  assert.match(fromDraft.message, /已发表/u);
  assert.equal(draftBoxOpened, true);
  assert.deepEqual(actual.slice(2).map(({ mode, images }) => [mode, images]), [
    ['draft', ['slide.png', 'extra.png']], ['publish', ['slide.png', 'extra.png']],
  ]);
  assert.equal(notifications.length, 2);
  assert.equal(committed, 4);
  const changedGallery = { ...picture, alreadySaved: true, savedDraftId: saved.submissionId,
    content: { images: picture.content.images.slice(0, 1) } };
  await assert.rejects(browser.run(changedGallery, 'publish', ctx, () => committed++), /图片数量与预览不一致/u);
  assert.equal(committed, 4);
  assert.equal(actual.length, 4);
});
