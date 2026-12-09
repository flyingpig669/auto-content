import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { HttpApp } from '../dist/http/kernel.js';
import { registerBlogRoutes } from '../dist/http/routes/blog.js';
import { collectChromeResults } from '../dist/trends/x-browser.js';

test('Blog 出题使用最近 24 小时的 X 互动样本，缺少帖子时不请求模型', async t => {
  const app = new HttpApp();
  const llmRequests = [];
  const generatedMarkdown = [];
  const searches = [];
  const now = Date.now();
  const row = (id, hoursAgo, likes) => ({
    href: `https://x.com/test/status/${id}`,
    date: new Date(now - hoursAgo * 3600_000).toISOString(),
    text: `AI Agent 测试帖 ${id}`,
    likes,
    reposts: null,
    replies: null,
    quotes: null,
    impressions: null,
  });
  const hot = row(123, 3, '100');
  const cold = row(124, 1, '7');
  const stale = row(125, 25, '9999');
  const unknown = row(126, 1, null);
  const sample = (input, rows) => ({
    input, asOf: now, batches: [{ keyword: input.keywords[0], rows }],
  });
  const server = createServer(async (req, res) => {
    if (req.url === '/llm/chat/completions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      llmRequests.push(JSON.parse(Buffer.concat(chunks)));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        title: '测试选题', subtitle: '', topics: ['AI'], markdown: generatedMarkdown.shift() ?? '测试正文。',
      }) } }] }));
      return;
    }
    await app.handle(req, res, req.headers.host).catch(error => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  registerBlogRoutes(app, {
    automation: { getSearchProfile: () => ({ keywords: ['AI Agent'], hours: 6 }) },
    trends: { settings: { getTranslationConfig: () => ({
      llmApiKey: 'fixture-key', llmBaseUrl: `${base}/llm`, llmModel: 'fixture',
    }) } },
    xBrowser: { async search(input) {
      searches.push(input);
      return collectChromeResults(sample(input, [cold, stale, hot, unknown]));
    } },
  });
  const generate = body => fetch(`${base}/api/blogs/generate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const query = await fetch(`${base}/api/blogs/trend-query`).then(res => res.json());
  assert.deepEqual(query.keywords, ['AI Agent']);
  assert.equal(query.hours, 24);
  assert.equal(query.sort, 'hot');

  const normal = { fromTrends: true, browserMode: 'normal' };
  const empty = await generate({ ...normal, trendSample: sample(query, [stale, unknown]) });
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).error, /没有找到带正文和可读取互动量的帖子/);
  const disconnected = await generate(normal);
  assert.equal(disconnected.status, 400);
  assert.match((await disconnected.json()).error, /授权/);
  assert.equal(llmRequests.length, 0);

  const chrome = await generate({ ...normal, trendSample: sample(query, [cold, stale, hot, hot, unknown]) });
  assert.equal(chrome.status, 200);
  assert.deepEqual((await chrome.json()).trendContext.posts.map(post => post.url), [hot.href, cold.href]);
  assert.equal(searches.length, 0);
  const prompt = llmRequests[0].messages.find(message => message.role === 'user').content;
  assert.ok(prompt.includes(hot.href) && prompt.includes(hot.date) && prompt.includes('"likes":100'));
  assert.ok(!prompt.includes(stale.href) && !prompt.includes(unknown.href));

  const dedicated = await generate({ fromTrends: true, browserMode: 'dedicated' });
  assert.equal(dedicated.status, 200);
  assert.deepEqual((await dedicated.json()).trendContext.posts.map(post => post.url), [hot.href, cold.href]);
  assert.deepEqual(searches, [query]);

  const plain = await generate({ prompt: '测试普通生成' });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).trendContext, undefined);
  assert.deepEqual(searches, [query]);

  const polish = { style: 'collection_edit', existingMarkdown: '保留原有事实' };
  const invalid = await generate({ ...polish, bodyLength: { min: 3, max: 1001 } });
  assert.equal(invalid.status, 400);
  const before = llmRequests.length;
  generatedMarkdown.push('过短');
  const unfitted = await generate({ ...polish, bodyLength: { min: 5, max: 5 } });
  assert.equal(unfitted.status, 200);
  const unfittedDraft = await unfitted.json();
  assert.equal(unfittedDraft.markdown, '过短');
  assert.deepEqual(unfittedDraft.bodyLength, { min: 5, max: 5 });
  assert.equal(llmRequests.length, before + 1);
  assert.match(llmRequests[before].messages[0].content, /5 到 5 字/u);

  const longMarkdown = '字'.repeat(1001);
  generatedMarkdown.push(longMarkdown);
  const overPlatformLimit = await generate({ ...polish, bodyLength: { min: 10, max: 15 } });
  assert.equal(overPlatformLimit.status, 200);
  assert.equal((await overPlatformLimit.json()).markdown, longMarkdown);

  const shorten = { ...polish, bodyEdit: 'shorten', existingMarkdown: '字'.repeat(10) };
  const narrow = await generate({ ...shorten, bodyLength: { min: 10, max: 20 } });
  assert.equal(narrow.status, 200);
  assert.deepEqual((await narrow.json()).bodyLength, { min: 10, max: 20 });
  const shortened = await generate(shorten);
  assert.equal(shortened.status, 200);
  assert.match(llmRequests.at(-1).messages[0].content, /1 到 7 字/u);
  assert.equal((await shortened.json()).markdown.length, 5);

  const rewritten = await generate({ ...polish, bodyEdit: 'rewrite' });
  assert.equal(rewritten.status, 200);
  assert.match(llmRequests.at(-1).messages[0].content, /重新组织开头、段落结构和表述/u);
});
