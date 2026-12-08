import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DouyinBrowser} from '../dist/browser.js';

const identity = '<aside data-douyin-account-id="owner1">抖音号：owner1</aside>';
const links = `<a href="/video">发布视频</a><a href="/gallery">发布图文</a><a href="/article">发布文章</a>`;
const vis = `<div role="radiogroup" aria-label="可见范围">
  <label><input type="radio" name="visibility" value="public" checked>公开</label>
  <label><input type="radio" name="visibility" value="private">仅自己可见</label>
</div>`;
const time = `<div role="radiogroup" aria-label="发布时间">
  <label><input type="radio" name="time" checked>立即发布</label>
  <label><input type="radio" name="time" onchange="document.querySelector('#time').hidden=false">定时发布</label>
  <input id="time" type="datetime-local" hidden>
</div>`;

function editor(kind) {
  const asset = kind === 'video' ? '<input type="file" accept="video/mp4" required>'
    : kind === 'gallery' ? '<input type="file" accept="image/png" multiple required>' : '';
  const fields = kind === 'article' ? '<label>摘要<textarea></textarea></label><label>正文<textarea required></textarea></label>'
    : kind === 'gallery' ? '<div class="zone-container" contenteditable="true" role="textbox" aria-label="作品描述"></div>'
    : '<label>作品描述<textarea></textarea></label>';
  const music = kind === 'gallery' ? `<button type="button" id="open-music">选择音乐</button>
    <input type="hidden" id="selected-music" value="">
    <dialog id="music-dialog" data-music-panel>
      <div role="tablist"><button type="button" role="tab" id="tab-rec">推荐</button><button type="button" role="tab" id="tab-hot">热门</button></div>
      <input type="text" placeholder="搜索音乐" id="music-search">
      <ul id="music-list">
        <li data-music-item><strong data-music-title>赛博霓虹</strong><button type="button" class="use-music">使用</button></li>
        <li data-music-item><strong data-music-title>机甲启航</strong><button type="button" class="use-music">使用</button></li>
      </ul>
      <button type="button" id="close-music">关闭</button>
    </dialog>` : '';
  return `${identity}<form>
    ${asset}<label>作品标题<input id="title" required></label>${fields}${music}${vis}${kind === 'video' ? time : ''}
    <button>发布</button>
  </form><div role="status"></div>
  <script>
    const mDialog = document.querySelector('#music-dialog');
    if (mDialog) {
      const mList = document.querySelector('#music-list');
      const renderSongs = songs => {
        mList.innerHTML = songs.map(name => '<li data-music-item><strong data-music-title>' + name + '</strong><button type="button" class="use-music">使用</button></li>').join('');
        for (const btn of mList.querySelectorAll('.use-music')) {
          btn.onclick = () => {
            document.querySelector('#selected-music').value = btn.parentElement.querySelector('[data-music-title]').textContent;
            mDialog.close();
          };
        }
      };
      renderSongs(['赛博霓虹', '机甲启航']);
      document.querySelector('#open-music').onclick = () => mDialog.showModal();
      document.querySelector('#close-music').onclick = () => mDialog.close();
      document.querySelector('#tab-hot').onclick = () => renderSongs(['热门电音A', '热门电音B']);
      document.querySelector('#music-search').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const q = e.target.value.trim();
          renderSongs(q === '不存在的歌' ? [] : [q + ' · 原声']);
        }
      });
    }
    document.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault();
      const selected = document.querySelector('input[type=file]');
      const time = document.querySelector('#time')?.value || '';
      const caption = document.querySelector('.zone-container');
      await fetch('/publish', {method:'POST', body:JSON.stringify({
        kind: ${JSON.stringify(kind)}, title: document.querySelector('#title').value,
        text: caption ? [caption.innerText.split('\\n').join('\\n*')] : [...document.querySelectorAll('textarea')].map(field => field.value),
        assets: selected?.files.length || 0, time,
        music: document.querySelector('#selected-music')?.value || '',
        visibility: document.querySelector('input[name=visibility]:checked').value
      })});
      document.querySelector('[role=status]').textContent = '发布成功';
    });
  </script>`;
}

test('Chrome 模拟创作者中心，真实执行三套上传、预览、提交和作品回查', {timeout:60000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'douyin-browser-'));
  const releases = [];
  let verification = false;
  const userAgents = [];
  const server = createServer(async (req, res) => {
    userAgents.push(req.headers['user-agent'] ?? '');
    if (req.url === '/publish' && req.method === 'POST') {
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      releases.push(JSON.parse(Buffer.concat(buffers)));
      res.end('ok');
      return;
    }
    if (req.url === '/schedule' && req.method === 'POST') {
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      const {index, time} = JSON.parse(Buffer.concat(buffers));
      releases[index].time = time;
      res.end('ok');
      return;
    }
    res.setHeader('content-type','text/html; charset=utf-8');
    if (req.url === '/') {res.end(identity + links); return;}
    if (req.url === '/creator-micro/content/manage') {
      const cards = releases.length === 0 ? '<p>暂无作品</p>' : releases.map((item, index) =>
        `<article data-work-id="${80001+index}"><h2 data-work-title>${item.title}</h2>
         <span data-work-status>${item.time ? '定时发布' : '审核中'}</span>
         ${item.time ? `<time>发布时间 ${item.time.replace('T',' ')}</time>
         <button onclick="edit(${index},'${item.time}')">修改定时</button>
         <button onclick="cancelSchedule(${index})">取消定时发布</button>` : ''}
         <a href="https://www.douyin.com/video/${80001+index}">作品链接</a></article>`).join('');
      res.end(cards + `<dialog><section id="controls"></section></dialog><output role="status"></output>
      <script>
        const dialog = document.querySelector('dialog');
        const panel = dialog.querySelector('section');
        const display = document.querySelector('output');
        async function save(index, time) {
          await fetch('/schedule', {method:'POST', body:JSON.stringify({index,time})});
          dialog.close();
          display.textContent = time ? '修改成功' : '取消成功';
        }
        function edit(index,time) {
          panel.innerHTML = '<input type="datetime-local"><button>保存</button>';
          panel.querySelector('input').value = time;
          panel.querySelector('button').onclick = () => save(index, panel.querySelector('input').value);
          dialog.showModal();
        }
        function cancelSchedule(index) {
          panel.innerHTML = '<p>取消定时发布</p><button>确认取消</button>';
          panel.querySelector('button').onclick = () => save(index, '');
          dialog.showModal();
        }
      </script>`);
      return;
    }
    res.end(verification ? '<label>短信验证码 <input autocomplete="one-time-code"></label>' : editor(req.url.slice(1)));
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const browser = new DouyinBrowser(root, {base:`http://127.0.0.1:${server.address().port}/`});
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const assets = ['a.png','b.png','clip.mp4'].map(name => join(root,name));
  await Promise.all(assets.map(asset => writeFile(asset, 'fixture media')));
  const cases = [
    {content:{kind:'article',title:'测试文章',body:'第一段\n第二段',summary:'摘要样例',images:[],topics:[],visibility:'public'},time:null},
    {content:{kind:'gallery',title:'测试图文',description:'图文正文\n\n图文第二段\n*图文第三段 2*3',images:assets.slice(0,2),topics:[],visibility:'private',music:{mode:'recommended',onMissing:'fail'}},time:null},
    {content:{kind:'video',title:'测试视频',description:'视频正文',video:assets[2],topics:[],visibility:'public'},time:Date.parse('2026-12-06T22:30+08:00')},
  ];
  assert.equal(await browser.identity('main'),'owner1');
  assert.deepEqual(await browser.works('main','owner1'),[]);
  for (const {content,time} of cases) {
    const beforeCount = releases.length;
    const prepared = await browser.prepare('main','owner1',content,time);
    assert.equal(releases.length, beforeCount);
    assert.equal(prepared.supported,true);
    const result = await browser.submit('main','owner1',content,time,prepared.visibilityLabel,() => {
      assert.equal(releases.length, beforeCount);
    });
    assert.equal(result,'发布成功');
    assert.equal(releases.length, beforeCount + 1);
  }
  assert.deepEqual(releases.map(result => result.assets), [0,2,1]);
  assert.deepEqual(releases[0].text,['摘要样例','第一段\n第二段']);
  assert.deepEqual(releases[1].text,['图文正文　图文第二段　图文第三段 2*3']);
  assert.equal(releases[1].music, '赛博霓虹');
  const searchedMusic = await browser.prepare('main', 'owner1', {
    kind: 'gallery', title: '搜歌图文', description: '正文', images: assets.slice(0, 1), topics: [], visibility: 'private',
    music: { mode: 'search', keyword: '星际穿越', onMissing: 'fail' },
  }, null);
  assert.match(searchedMusic.musicLabel ?? '', /星际穿越/);
  const skippedMusic = await browser.prepare('main', 'owner1', {
    kind: 'gallery', title: '降级图文', description: '正文', images: assets.slice(0, 1), topics: [], visibility: 'private',
    music: { mode: 'search', keyword: '不存在的歌', onMissing: 'skip' },
  }, null);
  assert.match(skippedMusic.musicLabel ?? '', /已跳过/);
  await assert.rejects(browser.prepare('main', 'owner1', {
    kind: 'gallery', title: '报错图文', description: '正文', images: assets.slice(0, 1), topics: [], visibility: 'private',
    music: { mode: 'search', keyword: '不存在的歌', onMissing: 'fail' },
  }, null), /未搜到/);
  assert.deepEqual(releases.map(result => result.visibility), ['public','private','public']);
  assert.deepEqual(releases[0].text,['摘要样例','第一段\n第二段']);
  const works = await browser.works('main','owner1');
  assert.deepEqual(works.map(work => work.id),['80001','80002','80003']);
  assert.equal(works[2].scheduledAt,cases[2].time);
  assert.equal(works[2].status,'scheduled');
  assert.equal(await browser.change('main','owner1',works[2],
    {type:'reschedule', scheduledAt:'2026-12-06T23:00+08:00'}, () => {
      assert.equal(releases[2].time,'2026-12-06T22:30');
    }), '修改成功');
  const changed = (await browser.works('main','owner1'))[2];
  assert.equal(changed.scheduledAt, Date.parse('2026-12-06T23:00+08:00'));
  assert.equal(await browser.change('main','owner1',changed,{type:'cancel'}, () => {
    assert.equal(releases[2].time,'2026-12-06T23:00');
  }), '取消成功');
  assert.equal((await browser.works('main','owner1'))[2].scheduledAt,null);
  await assert.rejects(browser.works('main','other-account'), /不符/);
  verification = true;
  await assert.rejects(browser.prepare('main', 'owner1', cases[0].content, null), /人工验证/);
  assert.equal(await browser.verificationRequired('main'), true);
  assert.equal(releases.length, 3);
  assert.ok(userAgents.length > 0 && userAgents.every(agent => agent.includes('HeadlessChrome')));
});
