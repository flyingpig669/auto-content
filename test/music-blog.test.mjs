import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlogStudio, extractBlogMetaLocal, parseMarkdownBlocks } from '../dist/blog.js';
import { MusicLibrary } from '../dist/music-library.js';

test('配乐库：同步历史配乐、去重、启停开关、手动添加与 600 权限持久化', async t => {
  const root = await mkdtemp(join(tmpdir(), 'music-lib-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lib = new MusicLibrary(root);
  const synced = lib.syncHistory('main', ['bliss soul', '忘川彼岸DJ', 'bliss soul'], ['@xxx创作的原声']);
  assert.equal(synced.added, 2);
  assert.equal(synced.enabledCount, 2);
  assert.deepEqual(synced.originalSounds, ['@xxx创作的原声']);
  assert.equal((await stat(join(root, 'music-library.json'))).mode & 0o777, 0o600);

  const added = lib.addMany(['混搭半点心'], ['自定义']);
  assert.equal(added.totalCount, 3);

  const firstId = added.tracks[0].id;
  const toggled = lib.toggle(firstId, false);
  assert.equal(toggled.enabledCount, 2);

  const removed = lib.remove(firstId);
  assert.equal(removed.totalCount, 2);

  const fav = lib.syncFavorites('main', ['bliss soul', '星际穿越BGM']);
  assert.equal(fav.added, 1);
  assert.equal(fav.favoriteCount, 2);
});

test('原创 Blog 科技风渲染：Markdown 解析、手动分页与 1080×1440 PhyAI 卡片生成', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'blog-studio-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const md = '## 核心结论\n\n这是 **PhyAI** 原创测试。\n\n- 要点一\n- 要点二\n\n---page---\n\n```ts\nconst x = 42;\n```';
  const blocks = parseMarkdownBlocks(md);
  assert.ok(blocks.some(b => b.type === 'pagebreak'));
  assert.ok(blocks.some(b => b.type === 'code'));

  const studio = new BlogStudio(root);
  const post = await studio.render({
    title: 'PhyAI 科技图文测试',
    subtitle: '量子物理与 AI 工程',
    authorName: 'PhyAI',
    theme: 'quantum',
    aspectRatio: '3:4',
    scale: 1,
    fontSize: 'standard',
    markdown: md,
    topics: ['AI', 'PhyAI'],
  });
  assert.equal(post.slides.length, 2);
  const png1 = await studio.readSlide(post.id, 'slide-01.png');
  assert.ok(png1 && png1.length > 5000);
  // 校验 1x 3:4 PNG IHDR 宽高严格为 1080 × 1440
  assert.equal(png1.readUInt32BE(16), 1080);
  assert.equal(png1.readUInt32BE(20), 1440);

  const listed = await studio.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, post.id);

  // 验证极简纯黑白字风格默认 9:16 2x 超清 (2160×3840) + 大号字 + 留空标题/话题自动提取
  const autoMeta = extractBlogMetaLocal({
    markdown: '反重力到现在就没彻底用完过周限额！\n\n天天重置😂',
    theme: 'pure_black',
    authorName: 'PhyAI',
  });
  assert.equal(autoMeta.title, '反重力到现在就没彻底用完过周限额！');
  assert.equal(autoMeta.subtitle, '');
  assert.ok(autoMeta.topics.includes('反重力'));
  assert.ok(autoMeta.topics.includes('AI工具'));

  const blackPost = await studio.render({
    title: '',
    authorName: 'PhyAI',
    theme: 'pure_black',
    aspectRatio: '9:16',
    scale: 2,
    fontSize: 'large',
    markdown: '偶尔和不是工程师的朋友聊天，会发现他们对 AI 的了解大概落后一年左右。\n\n现在还有不少人在说 Claude Code 真厉害。',
    topics: [],
  });
  assert.ok(blackPost.title.length > 0 && blackPost.title.length <= 20);
  assert.ok(blackPost.topics.length > 0);
  assert.equal(blackPost.slides.length, 1);
  assert.equal(blackPost.pixelWidth, 2160);
  assert.equal(blackPost.pixelHeight, 3840);
  const blackPng = await studio.readSlide(blackPost.id, 'slide-01.png');
  assert.equal(blackPng.readUInt32BE(16), 2160);
  assert.equal(blackPng.readUInt32BE(20), 3840);
});
