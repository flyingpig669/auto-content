import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { Agent } from '../dist/agent.js';
import { AutomationEngine } from '../dist/automation.js';
import { startDashboard } from '../dist/dashboard.js';
import { createStaticAssetsMiddleware } from '../dist/http/middlewares.js';
import { HttpApp } from '../dist/http/kernel.js';
import { RpcDispatcher } from '../dist/rpc/registry.js';
import { Store } from '../dist/store.js';
import { Archives } from '../dist/trends/archive.js';
import { TrendSettings } from '../dist/trends/settings.js';
import { Trends } from '../dist/trends/tools.js';
import { WebAssets } from '../dist/web-assets.js';

const samplePng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf0000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

test('HTTP 洋葱中间件、/api/health 与 dev 静态热加载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'arch-http-'));
  const settings = new TrendSettings(root);
  const trends = new Trends(settings);
  const trace = [];
  const customMw = async (ctx, next) => {
    trace.push(`before:${ctx.path}`);
    ctx.res.setHeader('X-Custom-Middleware', 'active');
    await next();
    trace.push(`after:${ctx.statusCode}`);
  };
  const agent = {
    douyin_accounts: () => [{ name: 'main', handle: 'demo-1' }],
    douyin_connect: () => ({}),
    douyin_browser: () => ({}),
    douyin_drafts: () => [],
    douyin_save_draft: () => ({}),
    douyin_preview: () => ({}),
    douyin_confirm: () => ({}),
    douyin_submit: () => ({}),
    douyin_works: () => ({}),
    douyin_job: () => ({}),
    douyin_schedule_change: () => ({}),
  };
  const dashboard = await startDashboard(agent, trends, 0, {
    xBrowser: {
      async open() { return { state: 'connected', handle: null }; },
      async status() { return { state: 'connected', handle: null }; },
      async search() { return { results: [] }; },
    },
    assets: new WebAssets(root),
    dev: true,
    middlewares: [customMw],
  });
  t.after(async () => {
    await new Promise(resolve => dashboard.server.close(resolve));
    trends.close();
    await rm(root, { recursive: true, force: true });
  });

  const res = await fetch(dashboard.url + '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-custom-middleware'), 'active');
  const health = await res.json();
  assert.equal(health.ok, true);
  assert.equal(health.dev, true);
  assert.equal(health.accounts, 1);
  assert.equal(health.pid, process.pid);
  assert.deepEqual(trace, ['before:/api/health', 'after:200']);

  // 验证 dev 模式静态资源中间件实时热读磁盘变化
  const staticDir = join(root, 'web-hot');
  await writeFile(join(root, 'hot.txt'), 'v1');
  const app = new HttpApp();
  const table = new Map([['/hot.txt', ['hot.txt', 'text/plain; charset=utf-8']]]);
  app.use(await createStaticAssetsMiddleware(pathToFileURL(root + '/'), table, { dev: true }));
  const readOnce = async () => {
    let body = '';
    const fakeRes = {
      writableEnded: false,
      writeHead() {},
      end(chunk) { body = Buffer.from(chunk).toString('utf8'); this.writableEnded = true; },
    };
    await app.handle({ method: 'GET', url: '/hot.txt', headers: {} }, fakeRes, '127.0.0.1:0');
    return body;
  };
  assert.equal(await readOnce(), 'v1');
  await writeFile(join(root, 'hot.txt'), 'v2');
  assert.equal(await readOnce(), 'v2');
  void staticDir;
});

test('RPC 中间件注册中心：洋葱执行顺序与统一 Zod 校验', async () => {
  const order = [];
  const rpc = new RpcDispatcher();
  rpc.use(async (ctx, next) => {
    order.push(`mw1-in:${ctx.method}`);
    await next();
    order.push(`mw1-out:${ctx.method}`);
  });
  rpc.register('echo', z.strictObject({ text: z.string().min(2) }), ({ text }) => {
    order.push('handler');
    return { echoed: text.toUpperCase() };
  });

  const out = await rpc.dispatch('echo', { text: 'mecha' });
  assert.deepEqual(out, { echoed: 'MECHA' });
  assert.deepEqual(order, ['mw1-in:echo', 'handler', 'mw1-out:echo']);

  await assert.rejects(() => rpc.dispatch('echo', { text: 'a' }), /text/);
  await assert.rejects(() => rpc.dispatch('unknown_tool', {}), /未知 MCP 操作/);
});

test('自动化发布管线中间件：支持无侵入注入 AI 自动翻译与拦截中间件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'arch-pipe-'));
  const now = Date.parse('2026-12-07T00:00:00+08:00');
  const store = new Store(join(root, 'agent.sqlite'), () => now);
  const archives = new Archives(root);
  const publishedTitles = [];

  const browser = {
    async open() {},
    async identity() { return 'owner-mw'; },
    async prepare(_account, _identity, content) {
      return { supported: true, visibilityLabel: '公开', musicLabel: '已配乐 · 测试曲', formSummary: content.title };
    },
    async submit(_account, _identity, content, _at, _vis, beforeClick) {
      beforeClick();
      publishedTitles.push(content.title);
      return '发布成功';
    },
    async works() {
      return publishedTitles.map((title, i) => ({
        id: String(70001 + i), link: `https://www.douyin.com/video/${70001 + i}`, title,
        status: 'reviewing', platformStatus: '审核中', scheduledAt: null, rawSchedule: null, kind: 'gallery',
      }));
    },
    async change() { return '修改成功'; },
  };

  store.addAccount('main');
  store.bind('main', 'owner-mw');
  const agent = new Agent(store, browser, root, () => now);
  const engine = new AutomationEngine(store, agent, archives, undefined, () => now);

  // 注入自定义 AI 翻译中间件：自动把未翻译英文帖动态翻成中文
  engine.use(async (ctx, next) => {
    if (!ctx.archive.translation?.text && ctx.archive.language === 'en') {
      ctx.archive = { ...ctx.archive, translation: { kind: 'machine', text: '中间件自动翻译：量子安全升级' } };
    }
    await next();
  });
  // 注入自定义敏感词拦截中间件
  engine.use(async (ctx, next) => {
    if (ctx.archive.text.includes('SPAM')) {
      ctx.skipReason = '命中自定义敏感词拦截中间件';
      return;
    }
    await next();
  });

  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  await archives.capture('https://x.com/u1/status/3000000000000000001', async () => ({
    text: 'Quantum security update',
    language: 'en',
    authorName: 'U1',
    publishedAt: '2026-12-06T23:00:00+08:00',
    originals: [samplePng],
  }));
  await archives.capture('https://x.com/u2/status/3000000000000000002', async () => ({
    text: 'SPAM giveaway link',
    language: 'en',
    authorName: 'U2',
    publishedAt: '2026-12-06T23:05:00+08:00',
    originals: [samplePng],
  }));

  engine.saveConfig({
    account: 'main',
    enabled: false,
    intervalMinutes: 60,
    source: 'archives',
    xBrowser: 'normal',
    searchTerms: [],
    searchHours: 24,
    minEngagement: 0,
    tagFilter: '',
    bilingual: { imageMode: 'auto', maxTotalImages: 9 },
    template: { titlePrefix: '', titleSuffix: '', bodyTemplate: '{{text}}', autoTopics: false, extraTopics: [] },
    music: { mode: 'none', onMissing: 'skip' },
    visibility: 'platform_default',
    dispatchMode: 'now',
    staggerMinutes: 1,
    maxPerRun: 5,
  });

  const run = await engine.run('manual');
  assert.equal(run.status, 'completed');
  assert.equal(publishedTitles.length, 1);
  assert.equal(publishedTitles[0], '中间件自动翻译：量子安全升级');
  assert.ok(run.items.some(item => item.status === 'skipped' && /敏感词/.test(item.message ?? '')));
});
