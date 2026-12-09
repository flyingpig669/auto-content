import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContentCollection, resolveMusicConfig } from '../dist/collection.js';

test('ContentCollection 统一管理 Blog/X 收藏、自定义文案与图片顺序、推送发布管理与批量错峰排期', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dy-col-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const imgA = join(root, 'a.png');
  const imgB = join(root, 'b.png');
  const imgC = join(root, 'c.png');
  await writeFile(imgA, Buffer.from('img-a'));
  await writeFile(imgB, Buffer.from('img-b'));
  await writeFile(imgC, Buffer.from('img-c'));

  const dataDir = join(root, 'col-data');
  const filePath = join(dataDir, 'collection.json');
  const col = new ContentCollection(dataDir);
  const t0 = Date.now() - 5000;

  // 1. 从原创 Blog 收录
  const blogPost = {
    id: 'blog_001',
    title: 'PhyAI 量子计算前沿',
    subtitle: 'AI 驱动物理仿真',
    authorName: 'PhyAI',
    theme: 'quantum',
    markdown: '# 标题\n正文内容',
    topics: ['PhyAI', 'AI科技'],
    slides: ['slide-01.png', 'slide-02.png', 'slide-03.png'],
    createdAt: t0,
    updatedAt: t0,
  };
  const blogItem = col.upsertFromBlog(blogPost, [imgA, imgB, imgC], 'main');

  assert.equal(blogItem.id, 'col-blog-blog_001');
  assert.equal(blogItem.stage, 'collected');
  assert.equal(blogItem.images.length, 3);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);

  // 2. 编辑文案 + 调整图片顺序（C 移到第一位）+ 禁用 B
  const updated = col.update(blogItem.id, {
    title: 'PhyAI 量子计算精修版',
    body: '精修后的正文内容',
    topics: ['PhyAI', '硬核科技'],
    tags: ['原创', '精选'],
    images: [
      { path: imgC, name: 'slide-03.png', source: 'blog', enabled: true },
      { path: imgA, name: 'slide-01.png', source: 'blog', enabled: true },
      { path: imgB, name: 'slide-02.png', source: 'blog', enabled: false },
    ],
  });
  assert.equal(updated.title, 'PhyAI 量子计算精修版');
  assert.equal(updated.images[0].path, imgC);
  assert.equal(updated.images[2].enabled, false);
  assert.deepEqual(col.previewFromBlog(blogPost,[imgA,imgB,imgC]),updated);
  assert.deepEqual(col.upsertFromBlog(blogPost,[imgA,imgB,imgC],'main',true),updated);


  // 3. 推送至发布管理 + 单独指定配乐库单曲与发布时间
  const staged = col.setStage(blogItem.id, 'staging', 'main');
  assert.equal(staged.stage, 'staging');
  const planned = col.updatePlan(blogItem.id, {
    account: 'main',
    visibility: 'public',
    music: { mode: 'library_single', trackTitle: '@江忘川创作的原声', onMissing: 'skip' },
    dispatchMode: 'auto',
    scheduledAt: '2030-05-01T12:00+08:00',
  });
  assert.equal(planned.publishPlan.music.mode, 'library_single');
  assert.equal(planned.publishPlan.music.trackTitle, '@江忘川创作的原声');

  // 4. 配乐解析验证
  assert.deepEqual(resolveMusicConfig(planned.publishPlan.music, ['BGM1', 'BGM2']), {
    mode: 'playlist_random',
    playlist: ['@江忘川创作的原声'],
    onMissing: 'skip',
  });
  assert.deepEqual(resolveMusicConfig({ mode: 'library_random', onMissing: 'skip' }, ['BGM1', 'BGM2']), {
    mode: 'playlist_random',
    playlist: ['BGM1', 'BGM2'],
    onMissing: 'skip',
  });
  assert.deepEqual(resolveMusicConfig({ mode: 'none', onMissing: 'skip' }, ['BGM1']), {
    mode: 'none',
    onMissing: 'skip',
  });

  // 5. 批量错峰排期 + 持久化重载
  const blog2 = col.upsertFromBlog({
    id: 'blog_002',
    title: 'PhyAI 极简黑底文案',
    subtitle: '',
    authorName: 'PhyAI',
    theme: 'pure_black',
    markdown: '纯黑白字内容',
    topics: [],
    slides: ['slide-01.png'],
    createdAt: t0,
    updatedAt: t0,
  }, [imgA], 'main');
  col.setStage(blog2.id, 'staging', 'main');

  const batched = col.batchPlan({
    ids: [blogItem.id, blog2.id],
    account: 'main',
    dispatchMode: 'auto',
    staggerStartAt: '2030-05-01T10:00+08:00',
    staggerMinutes: 45,
  });
  assert.equal(batched.length, 2);
  assert.equal(batched[0].publishPlan.scheduledAt, '2030-05-01T10:00+08:00');
  assert.equal(batched[1].publishPlan.scheduledAt, '2030-05-01T10:45+08:00');

  // 重新实例化读取磁盘状态
  const reloaded = new ContentCollection(dataDir);
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.get(blogItem.id)?.images[0].path, imgC);

  // 6. 同步来源：旧 Blog 不覆盖自定义排序，同时自动收录 X archive（中文图排在前面）
  const xDir = join(root, 'trends-data', 'archives', '99999');
  await mkdir(xDir, { recursive: true });
  await writeFile(join(xDir, '中文-01.png'), Buffer.from('zh'));
  await writeFile(join(xDir, '原版-01.png'), Buffer.from('orig'));
  const xRecord = {
    id: '99999',
    url: 'https://x.com/phyai/status/99999',
    author: 'phyai',
    authorName: 'PhyAI Official',
    language: 'en',
    publishedAt: '2030-01-01T00:00:00.000Z',
    text: 'Hello quantum world',
    translation: { text: '你好，量子世界' },
    originals: ['原版-01.png'],
    translated: ['中文-01.png'],
    tags: ['AI'],
    matchedKeywords: ['Quantum'],
    createdAt: t0,
  };
  const fakeArchives = {
    list: async () => [{ id: '99999' }],
    get: async id => (id === '99999' ? xRecord : null),
  };
  const fakeBlogs = {
    list: async () => [blogPost],
    slidePaths: () => [imgA, imgB, imgC],
  };
  const all = await reloaded.syncSources({
    archives: fakeArchives,
    archivesRoot: join(root, 'trends-data'),
    blogs: fakeBlogs,
    defaultAccount: 'main',
  });
  // blogPost 的自定义文案与排序应被保留
  const keptBlog = all.find(i => i.id === blogItem.id);
  assert.equal(keptBlog?.title, 'PhyAI 量子计算精修版');
  assert.equal(keptBlog?.images[0].path, imgC);
  assert.equal(keptBlog?.images[2].enabled, false);
  // X archive 已自动收录且中文图排在第一张
  const xItem = all.find(i => i.id === 'col-x-99999');
  assert.ok(xItem);
  assert.equal(xItem.images[0].source, 'zh');
  assert.equal(xItem.images[1].source, 'orig');

  // 7. 标记已发布并删除
  reloaded.markPublished(blogItem.id, 'https://www.douyin.com/video/123');
  assert.equal(reloaded.get(blogItem.id)?.stage, 'published');
  assert.equal(reloaded.get(blogItem.id)?.workUrl, 'https://www.douyin.com/video/123');
  assert.equal(reloaded.remove(xItem.id).removed, true);
  assert.equal(reloaded.get(xItem.id), null);
});
