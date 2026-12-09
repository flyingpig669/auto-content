import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { startDashboard } from '../dist/dashboard.js';
import { Agent } from '../dist/agent.js';
import { Store } from '../dist/store.js';
import { TrendSettings } from '../dist/trends/settings.js';
import { Trends } from '../dist/trends/tools.js';
import { openUnrepliedComments, readCommentCandidates, readCommentWorks, sendCommentOnPage } from '../dist/browser/comments.js';
import { VerificationRequired } from '../dist/model.js';

test('评论工作台默认先确认，可切换直接发送，遇到验证码暂停并恢复', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-comment-test-'));
  const modelInputs = [];
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelInputs.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'content-type':'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"reply":"谢谢你的留言！"}' } }] }));
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const settings = new TrendSettings(root);
  settings.saveTranslation({ llmApiKey: 'fake', llmBaseUrl: `http://127.0.0.1:${model.address().port}`, llmModel: 'fixture' });
  const trends = new Trends(settings);
  const works = [
    { key: 'a'.repeat(64), title: 'Chrome AI 测试作品', publishedAt: '2026年12月08日 20:00' },
    { key: 'd'.repeat(64), title: '另一条作品', publishedAt: '2026年12月07日 20:00' },
  ];
  const recent = ['1','2','3','4','5'].map(n => ({ key: n.repeat(64), title: `最新视频 ${n}`, publishedAt: `2026年12月08日 20:0${n}` }));
  const checkedWorks = [];
  let defaultLookups = 0;
  let savedWorks = null;
  let workReads = 0;
  const comments = ['b', 'c'].map(letter => ({ key: letter.repeat(64), author: '观众', postedAt: '今天', text: `作品很好看 ${letter}` }));
  const sent = [];
  let challenge = false;
  const agent = {
    douyin_accounts: () => [{ name: 'main', handle: 'demo' }],
    douyin_drafts: () => [],
    douyin_comment_works: async (account, mode) => {
      if (mode === 'refresh') {
        workReads++;
        savedWorks = { items: works, videoKeys: [], updatedAt: Date.now() };
      }
      return savedWorks;
    },
    douyin_recent_comment_videos: async (account, handle, count) => {
      assert.deepEqual([account, handle, count], ['main', 'demo', 5]);
      defaultLookups++;
      return recent;
    },
    douyin_comment_candidates: async (account, handle, work) => {
      checkedWorks.push(work.key);
      if (work.key === works[0].key) return comments.filter(item => !sent.some(entry => entry.key === item.key));
      if (work === recent[1]) return [];
      return [{ key: work.key, author: '观众', text: '新评论', postedAt: '今天' }];
    },
    douyin_comment_reply: async (account, handle, work, item, reply, ready) => {
      if (challenge) { challenge = false; throw new VerificationRequired(); }
      await ready();
      sent.push({ key: item.key, workKey: work.key, reply });
      return true;
    },
  };
  const dashboard = await startDashboard(agent, trends, 0);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(async () => {
    await browser.close();
    await Promise.all([dashboard.server, model].map(server => new Promise(resolve => server.close(resolve))));
    trends.close();
    await rm(root, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.goto(`${dashboard.url}/#comments`);
  await page.getByRole('button', { name: '读取作品' }).click();
  const picker = page.getByLabel('作品', { exact: true });
  const search = page.getByLabel('搜索作品标题');
  await search.fill('不存在的作品');
  await page.getByRole('button', { name: '抽取并生成预览' }).click();
  await page.getByText('请先选择搜到的作品，或清空搜索以使用最近发布的 5 个视频。').waitFor();
  assert.equal(defaultLookups,0);
  await search.fill('ＣＨＲＯＭＥ ai');
  await page.getByText('匹配 1 个作品').waitFor();
  assert.equal(await picker.locator('option').count(), 2);
  await search.press('Enter');
  assert.equal(await picker.evaluate(node => document.activeElement === node), true);
  await picker.selectOption(works[0].key);
  await search.fill('另一条');
  assert.equal(await picker.inputValue(), works[0].key);
  assert.equal(workReads, 1);
  const preset = page.getByLabel('回复预设');
  const prompt = page.getByLabel('回复提示词');
  await preset.selectOption('tech');
  assert.match(await prompt.inputValue(), /只回应有依据/);
  await preset.selectOption('discussion');
  assert.match(await prompt.inputValue(), /具体观点[\s\S]*开放问题/);
  await prompt.fill('自定义：像在聊浏览器设置，直接说具体建议');
  await page.getByRole('button', { name: '恢复当前预设' }).click();
  assert.match(await prompt.inputValue(), /用日常场景问一个开放问题/);
  await page.getByLabel('每个作品最多抽取几条').fill('1');
  assert.equal(await page.getByLabel('发送前确认').isChecked(), true);
  await page.getByRole('button', { name: '抽取并生成预览' }).click();
  await page.getByLabel('回复内容').waitFor();
  assert.match(modelInputs[0].messages[0].content, /用日常场景问一个开放问题/);
  assert.equal(JSON.parse(modelInputs[0].messages[1].content).title, works[0].title);
  await prompt.fill('只描述一个我能直接验证的细节');
  await page.getByRole('button', { name: '重新生成' }).click();
  await page.getByText('已重新生成。').waitFor();
  assert.match(modelInputs[1].messages[0].content, /只描述一个我能直接验证的细节/);
  await page.getByLabel('回复内容').fill('人工修改后的回复');
  assert.equal(sent.length, 0);
  await page.getByRole('button', { name: '确认发送勾选的回复' }).click();
  await page.waitForFunction(async () => (await fetch('/api/queue').then(r => r.json())).counts.completed === 1);
  assert.equal(sent[0].reply, '人工修改后的回复');

  challenge = true;
  await page.getByLabel('发送前确认').uncheck();
  await page.getByRole('button', { name: '开始自动回复' }).click();
  const paused = await page.waitForFunction(async () => {
    const { items } = await fetch('/api/queue').then(r => r.json());
    return items.find(item => item.waitingForResume)?.id;
  });
  assert.equal(sent.length, 1);
  assert.equal(await page.getByRole('heading', { name: '回复预览' }).isVisible(), false);
  dashboard.queue.setPaused(false, await paused.jsonValue());
  await page.waitForFunction(async () => (await fetch('/api/queue').then(r => r.json())).counts.completed === 2);
  assert.equal(sent[1].reply, '谢谢你的留言！');
  assert.notEqual(sent[0].key, sent[1].key);
  assert.equal(defaultLookups, 0);
  await page.reload();
  await page.getByRole('button', { name: '刷新作品' }).waitFor();
  assert.equal(await picker.locator('option').count(), 3);
  assert.equal(await page.getByLabel('作品', { exact: true }).inputValue(), '');
  await page.getByLabel('每个作品最多抽取几条').fill('1');
  await page.getByRole('button', { name: '抽取并生成预览' }).click();
  await page.getByText('已检查 5 个作品，抽取 4 条评论。').waitFor();
  assert.equal(defaultLookups, 1);
  assert.deepEqual(checkedWorks.slice(-5), recent.map(work => work.key));
  assert.equal(await page.getByText('最新视频 2', { exact: true }).count(), 0);
  assert.equal(sent.length, 2);
  await page.getByRole('button', { name: '确认发送勾选的回复' }).click();
  await page.waitForFunction(async () => (await fetch('/api/queue').then(r => r.json())).counts.completed === 3);
  assert.deepEqual(sent.slice(2).map(item => item.workKey), recent.filter((_, i) => i !== 1).map(work => work.key));
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
});

test('作品下拉读到末页，最近五个视频跨页选取，末页作品可打开评论', { timeout: 20_000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const item = (n, format) => ({
    item_link: `https://www.douyin.com/${format}/12345${n}`,
    title: `作品 ${n}`, create_time: `发布于2026年12月08日 20:${n}`,
  });
  const listings = [
    [item(59,'note'), item(58,'note'), item(57,'note')],
    [item(55,'video'), item(56,'video'), item(54,'note')],
    [
      item(53,'video'),
      { ...item(52,'video'), item_link: undefined, media_type: 4 },
      { ...item(51,'video'), item_link: 'https://www.iesdouyin.com/share/video/1234551/' },
      item(50,'note'),
    ],
  ];
  await page.route('https://creator.douyin.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/item/list')) {
      const index = Number(url.searchParams.get('cursor') ?? 0);
      return route.fulfill({ json: {
        status_code: 0, item_info_list: listings[index], has_more: index < listings.length - 1, cursor: String(index + 1),
      } });
    }
    if (url.pathname.includes('/comment/list/select')) return route.fulfill({ json: { status_code: 0 } });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <button id="open">选择作品</button><div hidden role="dialog" id="picker">
      <div class="scroll-fixture" id="scroller" style="height: 80px;overflow:auto"></div></div>
      <div role="tabpanel" hidden id="panel"><button id="filter">全部评论</button>
      <div role="option" hidden id="unreplied">未回复</div><p>暂无符合条件的评论</p></div>
      <script>
        filter.onclick = () => { unreplied.hidden = false; };
        unreplied.onclick = () => { filter.textContent = '未回复'; unreplied.hidden = true; void fetch('/comment/list/select/'); };
        const load = async cursor => {
          const data = await fetch('/aweme/v1/creator/item/list/?cursor=' + cursor).then(response => response.json());
          for (const item of data.item_info_list) {
            const row = document.createElement('div');
            row.className = 'creator-unified-work';
            row.dataset.workVariant = 'picker';
            row.style.height = '40px';
            const heading = document.createElement('strong');
            heading.className = 'creator-unified-work-heading';
            heading.textContent = item.title;
            const meta = document.createElement('span');
            meta.className = 'creator-unified-work-meta';
            meta.textContent = item.create_time;
            row.append(heading, meta);
            row.onclick = () => { panel.dataset.work = item.title; picker.hidden = true; panel.hidden = false; };
            scroller.append(row);
          }
          if (data.has_more) scroller.onscroll = () => { scroller.onscroll = null; void load(data.cursor); };
        };
        document.getElementById('open').onclick = () => { picker.hidden = false; void load('0'); };
      </script>` });
  });
  const url = 'https://creator.douyin.com/creator-micro/interactive/comment';
  await page.goto(url);
  const { items: all, videoKeys } = await readCommentWorks(page);
  assert.deepEqual(all.map(work => work.title), listings.flat().map(item => item.title));
  const works = videoKeys.slice(0, 5).map(key => all.find(work => work.key === key));
  assert.deepEqual(works.map(work => work.title), [56,55,53,52,51].map(n => `作品 ${n}`));
  await page.goto(url);
  const panel = await openUnrepliedComments(page, all.at(-1));
  assert.equal(await panel.getAttribute('data-work'), '作品 50');
});

test('创作者中心行内回复只能命中所选作品和评论，避开全局发送框', { timeout: 20_000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <button onclick="picker.hidden=false">选择作品</button>
    <div role="dialog" id="picker" hidden>
      <div class="creator-unified-work" data-work-variant="picker" onclick="picker.hidden=true;panel.hidden=false">
        <div class="creator-unified-work-heading">测试作品</div><div class="creator-unified-work-meta">发布于 2026年12月08日 20:00</div>
      </div>
    </div>
    <div role="tabpanel" id="panel" hidden>
      <div contenteditable="true"></div><button onclick="globalThis.sentTo='global'">发送</button>
      <button onclick="options.hidden=false" id="filter">全部评论</button>
      <div id="options" hidden><div role="option" onclick="filter.innerText=this.innerText;options.hidden=true">未回复</div></div>
      <div><div>
        <div class="username-user">观众</div><div class="time-ago">今天</div><div class="comment-content-text-main">测试评论</div>
        <div class="operations-row"><button onclick="replyBox.hidden=false">回复</button></div>
        <div class="reply-content-inline" id="replyBox" hidden>
          <div contenteditable="true" id="draft"></div>
          <button onclick="globalThis.sentTo=draft.textContent;notice.hidden=false">发送</button>
        </div>
      </div></div>
      <div id="notice" hidden>回复成功</div>
    </div>`);
  const { items: [work] } = await readCommentWorks(page);
  await page.locator('#picker').evaluate(node => { node.hidden = true; });
  const panel = await openUnrepliedComments(page, work);
  const [item] = await readCommentCandidates(panel, work);
  const noop = async () => {};
  assert.equal(await sendCommentOnPage(panel, work, { ...item, key: 'unknown' }, '草稿', noop, noop, () => assert.fail()), false);
  let claimed = false;
  assert.equal(await sendCommentOnPage(panel, work, item, '感谢支持！', noop, noop, () => { claimed = true; return true; }), true);
  assert.equal(claimed, true);
  assert.equal(await page.evaluate(() => globalThis.sentTo), '感谢支持！');
});

test('已保存的作品目录跨重启按账号复用，自动过期，刷新失败仍保留旧目录', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-comment-cache-'));
  const database = join(root, 'agent.sqlite');
  let now = 1_000_000;
  let reads = 0;
  let fail = false;
  const browser = {
    commentWorks: async () => {
      reads++;
      if (fail) throw new Error('平台不可用');
      const work = { key: String(reads), title: '测试作品', publishedAt: '2026年12月08日 20:00' };
      return { items: [work], videoKeys: [work.key] };
    },
  };
  let store = new Store(database, () => now);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.addAccount('main');
  store.bind('main', 'demo');
  store.addAccount('other');
  store.bind('other', 'other-demo');
  let agent = new Agent(store, browser, root, () => now);
  assert.equal(await agent.douyin_comment_works('main', 'stored'), null);
  const original = await agent.douyin_comment_works('main', 'refresh');
  store.close();
  store = new Store(database, () => now);
  agent = new Agent(store, browser, root, () => now);
  assert.deepEqual(await agent.douyin_comment_works('main', 'stored'), original);
  assert.equal(await agent.douyin_comment_works('other', 'stored'), null);
  assert.deepEqual(await agent.douyin_recent_comment_videos('main', 'demo', 5), original.items);
  assert.equal(reads, 1);
  fail = true;
  await assert.rejects(agent.douyin_comment_works('main', 'refresh'), /平台不可用/);
  assert.deepEqual(await agent.douyin_comment_works('main', 'stored'), original);
  fail = false;
  now += 10 * 60_000;
  const newest = await agent.douyin_comment_works('main');
  assert.equal(newest.updatedAt, now);
  assert.notDeepEqual(newest.items, original.items);
  assert.equal(reads, 3);
});
