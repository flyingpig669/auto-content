import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isChinesePost, screenshotSlices } from '../chrome-extension/post.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../dist/agent.js';
import { AutomationEngine, composeGalleryContent, truncateUtf16 } from '../dist/automation.js';
import { startDashboard } from '../dist/dashboard.js';
import { Store } from '../dist/store.js';
import { Archives, selectBilingualImages } from '../dist/trends/archive.js';
import { TrendSettings } from '../dist/trends/settings.js';
import { Trends } from '../dist/trends/tools.js';
import { WebAssets } from '../dist/web-assets.js';

// 1x1 valid PNG
const samplePng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf0000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

test('截图切片：防尾部碎图，最后一张小于 200px 直接舍弃', () => {
  // 宽 598，视口高 1050，帖子总高 990：合并为单张而不是多切一张碎图
  const single = screenshotSlices({ x: 100, y: 100, width: 598, height: 990 }, 1080);
  assert.equal(single.length, 1);
  assert.equal(single[0].height, 990);

  // 即使第一张已满视口上限（950 - 72 = 878），剩余 150px < 200px 直接舍弃不生成第二张
  const droppedTail = screenshotSlices({ x: 100, y: 100, width: 598, height: 878 + 150 }, 950);
  assert.equal(droppedTail.length, 1);
  assert.equal(droppedTail[0].height, 878);

  // 真正很长的帖子（2200px）仍正常分多张
  const multi = screenshotSlices({ x: 100, y: 100, width: 598, height: 2200 }, 950);
  assert.ok(multi.length >= 2);
});

test('语言识别与表情标题截断：日文不误判中文，含国旗 emoji 标题严格 <= 20 UTF-16 码元', () => {
  // 日文含大量汉字（速報、米大学、研究者、量子耐性、取引、成功），不能误判为中文
  assert.equal(
    isChinesePost('ja', '【速報】🇺🇸 米大学の研究者ら、量子耐性を持つビットコイン取引に成功'),
    false,
  );
  assert.equal(
    isChinesePost('', '【速報】米大学の研究者ら、量子耐性を持つビットコイン取引に成功'),
    false,
  );
  assert.equal(isChinesePost('en', 'BREAKING: Bitcoin quantum resistance upgrade'), false);
  assert.equal(isChinesePost('zh', '比特币开发者正在升级抗量子签名算法'), true);

  // 含国旗 emoji（🇺🇸 占 4 个 UTF-16 码元）时，总 .length 严格 <= 20 且不截断代理对
  const emojiTitle = truncateUtf16('【突发新闻】🇺🇸美国大学研究人员成功创建抗量子比特币交易', 20);
  assert.ok(emojiTitle.length <= 20, `title.length=${emojiTitle.length} 超过 20`);
  assert.equal(emojiTitle, '【突发新闻】🇺🇸美国大学研究人员成功');
  assert.equal(emojiTitle.isWellFormed(), true);
});

test('双语图集编排：中文在前英文在后，图多时默认仅保留中文', () => {
  const shortPost = {
    originals: ['原版-01.png', '原版-02.png'],
    translated: ['中文-01.png', '中文-02.png'],
  };
  assert.deepEqual(selectBilingualImages(shortPost, { imageMode: 'auto', maxTotalImages: 9 }), [
    '中文-01.png', '中文-02.png', '原版-01.png', '原版-02.png',
  ]);

  const longPost = {
    originals: ['原版-01.png', '原版-02.png', '原版-03.png', '原版-04.png', '原版-05.png'],
    translated: ['中文-01.png', '中文-02.png', '中文-03.png', '中文-04.png', '中文-05.png'],
  };
  // 5 + 5 = 10 > 9 => 默认只保留中文
  assert.deepEqual(selectBilingualImages(longPost, { imageMode: 'auto', maxTotalImages: 9 }), [
    '中文-01.png', '中文-02.png', '中文-03.png', '中文-04.png', '中文-05.png',
  ]);
  // 强制中英文都发时中文在前英文在后
  assert.deepEqual(selectBilingualImages(longPost, { imageMode: 'both', maxTotalImages: 9 }).slice(0, 6), [
    '中文-01.png', '中文-02.png', '中文-03.png', '中文-04.png', '中文-05.png', '原版-01.png',
  ]);
  // 纯中文或无翻译截图时回退原版
  assert.deepEqual(selectBilingualImages({ originals: ['原版-01.png'], translated: [] }), ['原版-01.png']);
});

test('全自动流水线：双语归档、规则模板生成、自动配乐提交与去重防重发', async t => {
  const root = await mkdtemp(join(tmpdir(), 'douyin-auto-'));
  const now = Date.parse('2026-12-06T12:00:00+08:00');
  const store = new Store(join(root, 'agent.sqlite'), () => now);
  const settings = new TrendSettings(root);
  const trends = new Trends(settings);
  const archives = new Archives(root);
  const submitted = [];

  const browser = {
    async open() {},
    async identity() { return 'auto-owner'; },
    async prepare(_account, _identity, content, scheduledAt) {
      return {
        supported: true,
        visibilityLabel: content.visibility === 'public' ? '公开' : '仅自己可见',
        musicLabel: content.kind === 'gallery' && content.music?.mode !== 'none'
          ? `已配乐 · ${content.music?.keyword || '推荐神曲'}`
          : undefined,
        formSummary: content.title,
        ...(scheduledAt ? {} : {}),
      };
    },
    async submit(_account, _identity, content, scheduledAt, _visibility, beforeClick) {
      beforeClick();
      submitted.push({ content, scheduledAt });
      return '发布成功';
    },
    async works() {
      return submitted.map((entry, idx) => ({
        id: String(90001 + idx),
        link: `https://www.douyin.com/video/${90001 + idx}`,
        title: entry.content.title,
        status: entry.scheduledAt ? 'scheduled' : 'reviewing',
        platformStatus: entry.scheduledAt ? '定时发布' : '审核中',
        scheduledAt: entry.scheduledAt,
        rawSchedule: null,
        kind: entry.content.kind,
      }));
    },
    async change() { return '修改成功'; },
  };

  store.addAccount('main');
  store.bind('main', 'auto-owner');
  const agent = new Agent(store, browser, root, () => now);
  const engine = new AutomationEngine(store, agent, archives, undefined, () => now);
  const dashboard = await startDashboard(agent, trends, 0, {
    xBrowser: {
      async open() { return { state: 'connected', handle: 'mock' }; },
      async status() { return { state: 'connected', handle: 'mock' }; },
      async search() { return { results: [], searched: 0, total: 0, failures: [], concurrency: 1, provider: 'x_browser', sampled: 0, inWindow: 0 }; },
    },
    assets: new WebAssets(root),
    archives,
    automation: engine,
  });

  t.after(async () => {
    await new Promise(resolve => dashboard.server.close(resolve));
    store.close();
    trends.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. 写入双语归档（短帖：2 张中文 + 2 张英文）
  const shortArchived = await archives.capture('https://x.com/alice/status/2000000000000000001', async () => ({
    text: 'AI Agents are transforming workflows!',
    language: 'en',
    authorName: 'Alice',
    publishedAt: '2026-12-06T10:00:00+08:00',
    originals: [samplePng, samplePng],
    translated: [samplePng, samplePng],
    translatedText: 'AI 智能体正在改变工作流！',
  }));
  const taggedArchived = await archives.tags(shortArchived.id, ['AI', '效率']);
  assert.equal(taggedArchived.translated?.length, 2);
  assert.equal(taggedArchived.translation?.text, 'AI 智能体正在改变工作流！');

  // 验证模板生成
  const generated = composeGalleryContent(taggedArchived, ['a.png'], {
    template: {
      titlePrefix: '【精选】',
      titleSuffix: '',
      bodyTemplate: '{{text}}\n来源：{{author}} {{url}}',
      autoTopics: true,
      extraTopics: ['科技'],
    },
    music: { mode: 'recommended', onMissing: 'skip' },
    visibility: 'private',
  });
  assert.equal(generated.title, '【精选】AI 智能体正在改变工作流！');
  assert.match(generated.description ?? '', /Alice/);
  assert.deepEqual(generated.topics, ['AI', '效率', '科技']);

  // 2. 通过 HTTP API 保存全自动配置并立即运行
  const post = (path, body) => fetch(dashboard.url + path, {
    method: 'POST',
    headers: { origin: dashboard.url, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const cfgRes = await post('/api/automation/config', {
    account: 'main',
    enabled: false,
    intervalMinutes: 60,
    source: 'archives',
    searchTerms: [],
    searchHours: 24,
    minEngagement: 0,
    tagFilter: '',
    bilingual: { imageMode: 'auto', maxTotalImages: 9 },
    template: {
      titlePrefix: '【AI】',
      titleSuffix: '',
      bodyTemplate: '{{text}}\n\n原帖 {{url}}',
      autoTopics: true,
      extraTopics: ['自动化'],
    },
    music: { mode: 'search', keyword: '赛博电音', onMissing: 'skip' },
    visibility: 'private',
    dispatchMode: 'now',
    staggerMinutes: 1,
    maxPerRun: 3,
  });
  assert.equal(cfgRes.status, 200);

  const runRes = await post('/api/automation/run', {});
  assert.equal(runRes.status, 200);
  const runBody = await runRes.json();
  assert.equal(runBody.run.status, 'completed');
  assert.equal(runBody.run.items.length, 1);
  assert.equal(runBody.run.items[0].imageCount, 4); // 2 中文 + 2 英文
  assert.match(runBody.run.items[0].musicLabel, /赛博电音/);
  assert.equal(runBody.run.items[0].workUrl, 'https://www.douyin.com/video/90001');
  // 验证顺序：前两张是中文，后两张是原版
  const uploadedNames = submitted[0].content.images.map(p => p.split('/').pop());
  assert.match(uploadedNames[0], /中文-01\.png$/);
  assert.match(uploadedNames[1], /中文-02\.png$/);
  assert.match(uploadedNames[2], /原版-01\.png$/);
  assert.match(uploadedNames[3], /原版-02\.png$/);

  // 3. 再次运行：同一素材已去重，不再重复发布
  const secondRes = await post('/api/automation/run', {});
  const secondBody = await secondRes.json();
  assert.equal(secondBody.run.items.length, 0);
  assert.equal(submitted.length, 1);

  // 4. 长帖（6 张中文 + 6 张英文 = 12 > 9）单条一键直发 => 自动仅保留 6 张中文截图
  const longArchived = await archives.capture('https://x.com/bob/status/2000000000000000002', async () => ({
    text: 'Long thread about robotics',
    language: 'en',
    authorName: 'Bob',
    publishedAt: '2026-12-06T11:00:00+08:00',
    originals: Array.from({ length: 6 }, () => samplePng),
    translated: Array.from({ length: 6 }, () => samplePng),
    translatedText: '关于机器人的长文线程',
  }));
  const directRes = await post(`/api/trends/archives/${longArchived.id}/auto-publish`, { account: 'main' });
  assert.equal(directRes.status, 200);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].content.images.length, 6);
  assert.ok(submitted[1].content.images.every(p => /中文-\d+\.png$/.test(p)));

  // 5. 验证统一搜索方案 /api/trends/search-profile 与全自动配置单一数据源联动
  const spRes = await post('/api/trends/search-profile', {
    browserMode: 'normal',
    keywords: ['AI', 'Satoshi Nakamoto', 'BTC', 'cryptography'],
    hours: 12,
    sort: 'top',
    minEngagement: 20,
    language: 'en',
    concurrency: 3,
    limit: 50,
    excludeKeywords: ['airdrop'],
    fromAccount: '',
    toAccount: '',
    media: 'images',
    excludeReplies: true,
    excludeReposts: false,
    excludeLinks: false,
  });
  assert.equal(spRes.status, 200);
  const autoStatus = await (await fetch(dashboard.url + '/api/automation/status')).json();
  assert.deepEqual(autoStatus.searchProfile.keywords, ['AI', 'Satoshi Nakamoto', 'BTC', 'cryptography']);
  assert.equal(autoStatus.searchProfile.sort, 'top');
  assert.equal(autoStatus.searchProfile.excludeReplies, true);
  assert.equal(autoStatus.searchProfile.concurrency, 3);

  // 6. 验证已存在但缺中文图的非中文归档，重新 capture 时原地补齐中文图与中文译文
  const origOnly = await archives.capture('https://x.com/carol/status/2000000000000000003', async () => ({
    text: 'Quantum resistant cryptography matters',
    language: 'en',
    authorName: 'Carol',
    publishedAt: '2026-12-06T12:00:00+08:00',
    originals: [samplePng],
  }));
  assert.equal(origOnly.translated, undefined);
  const patched = await archives.capture('https://x.com/carol/status/2000000000000000003', async () => ({
    text: 'Quantum resistant cryptography matters',
    language: 'en',
    authorName: 'Carol',
    publishedAt: '2026-12-06T12:00:00+08:00',
    originals: [samplePng],
    translated: [samplePng],
    translatedText: '抗量子密码学至关重要',
  }));
  assert.deepEqual(patched.translated, ['中文-01.png']);
  assert.equal(patched.translation?.text, '抗量子密码学至关重要');
});
