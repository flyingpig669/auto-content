import { createPublishDiagnosis } from './publish-diagnosis.js';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { Agent } from './agent.js';
import { AutomationEngine } from './automation.js';
import { DouyinBrowser } from './browser.js';
import { ensureRoot, loadConfig } from './config.js';
import type { AppConfig } from './config.js';
import { startDashboard } from './dashboard.js';
import type { HttpMiddleware } from './http/kernel.js';
import { tools, UserAction } from './model.js';
import type { Input, Tool } from './model.js';
import { MusicLibrary } from './music-library.js';
import type { PublishMiddleware } from './pipeline/pipeline.js';
import { readJson } from './rpc.js';
import { rpcAuditLogger, RpcDispatcher } from './rpc/registry.js';
import type { RpcMiddleware } from './rpc/registry.js';
import { Store } from './store.js';
import { Archives } from './trends/archive.js';
import { TrendSettings } from './trends/settings.js';
import { looksChinese, translateToChinese } from './trends/translator.js';
import { Trends, trendTools } from './trends/tools.js';
import type { TrendInput, TrendTool } from './trends/tools.js';
import { XBrowser } from './trends/x-browser.js';
import { WebAssets } from './web-assets.js';

async function removeStaleSocket(socket: string) {
  let initial;
  try { initial = lstatSync(socket); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!initial.isSocket() || initial.uid !== process.getuid?.()) throw new Error('本机服务地址被其他文件占用。');
  const stale = await new Promise<boolean>((resolve, reject) => {
    const client = connect(socket);
    client.setTimeout(1500, () => client.destroy(new Error('本机服务连接超时。')));
    client.once('connect', () => { client.end(); resolve(false); });
    client.once('error', (error: NodeJS.ErrnoException) => {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '')) resolve(true);
      else reject(error);
    });
  });
  if (!stale) throw new Error('本机抖音服务已在运行。');
  let current;
  try { current = lstatSync(socket); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (current.ino !== initial.ino) throw new Error('本机服务正在启动。');
  unlinkSync(socket);
}

export class Scheduler {
  private readonly tasks: { name: string; run: () => Promise<void> }[] = [];
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  add(name: string, run: () => Promise<void>) {
    this.tasks.push({ name, run });
    return this;
  }

  start(intervalMs = 5000) {
    const tick = () => {
      if (this.stopped || this.running) return;
      this.running = (async () => {
        for (const task of this.tasks) {
          if (this.stopped) break;
          try {
            await task.run();
          } catch {
            console.error(`[scheduler] 任务 ${task.name} 轮询失败，将在下个周期重试。`);
          }
        }
      })().finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(tick, intervalMs);
    tick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }
}

export function createRpcDispatcher(deps: {
  agent: Agent;
  trends: Trends;
  archives: Archives;
  automation: AutomationEngine;
  musicLibrary?: MusicLibrary;
  dev?: boolean;
  middlewares?: RpcMiddleware[];
}) {
  const { agent, trends, archives, automation, musicLibrary, dev, middlewares = [] } = deps;
  const rpc = new RpcDispatcher();
  rpc.use(rpcAuditLogger({ verbose: dev }));
  for (const mw of middlewares) rpc.use(mw);

  for (const key of Object.keys(trendTools) as TrendTool[]) {
    rpc.register<unknown>(
      key,
      trendTools[key].schema,
      input => (trends[key] as (v: unknown) => unknown)(input),
      issues => issues.map(issue => issue.message).join('，'),
    );
  }

  rpc.register('trend_archives', tools.trend_archives.schema, async ({ onlyUntranslated, limit }) => {
    const listed = await archives.list(false);
    const full = (await Promise.all(listed.slice(0, limit * 2).map(item => archives.get(item.id))))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const filtered = onlyUntranslated
      ? full.filter(item => !item.translation?.text && !item.language.toLowerCase().startsWith('zh'))
      : full;
    return filtered.slice(0, limit).map(item => ({
      id: item.id, url: item.url, author: item.author, authorName: item.authorName,
      language: item.language, text: item.text, translation: item.translation?.text ?? null,
      originalsCount: item.originals.length, translatedCount: item.translated?.length ?? 0,
      tags: item.tags, matchedKeywords: item.matchedKeywords ?? [],
    }));
  });

  rpc.register('trend_archive_translate', tools.trend_archive_translate.schema, async ({ id, text }) => {
    const updated = await archives.translate(id, { kind: 'machine', text });
    return { id: updated.id, translation: updated.translation?.text ?? null };
  });

  rpc.register('douyin_auto_publish', tools.douyin_auto_publish.schema, ({ archiveId, ...options }) =>
    automation.autoPublishArchive(archiveId, options),
  );

  rpc.register('automation_run', tools.automation_run.schema, ({ skipSearch }) =>
    automation.run('manual', { skipSearch }),
  );

  rpc.register('music_library_list', tools.music_library_list.schema, ({ onlyEnabled }) => {
    if (!musicLibrary) throw new UserAction('配乐库服务不可用。');
    const st = musicLibrary.status();
    return onlyEnabled ? { ...st, tracks: st.tracks.filter(t => t.enabled) } : st;
  });

  rpc.register('music_library_sync', tools.music_library_sync.schema, async ({ account, source }) => {
    if (!musicLibrary) throw new UserAction('配乐库服务不可用。');
    let added = 0;
    if (source === 'history' || source === 'both') {
      const h = await agent.douyin_history_musics({ account });
      added += musicLibrary.syncHistory(account, h.searchable, h.originalSounds).added;
    }
    if (source === 'favorite' || source === 'both') {
      const f = await agent.douyin_favorite_musics({ account });
      added += musicLibrary.syncFavorites(account, f.searchable, f.originalSounds).added;
    }
    return { added, ...musicLibrary.status() };
  });

  rpc.register('music_library_add', tools.music_library_add.schema, ({ titles, tags }) => {
    if (!musicLibrary) throw new UserAction('配乐库服务不可用。');
    return musicLibrary.addMany(titles, tags);
  });

  const customTools = new Set([
    'trend_archives', 'trend_archive_translate', 'douyin_auto_publish', 'automation_run',
    'music_library_list', 'music_library_sync', 'music_library_add',
  ]);
  for (const key of Object.keys(tools) as Tool[]) {
    if (customTools.has(key)) continue;
    rpc.register<unknown>(
      key,
      tools[key].schema,
      input => (agent[key as keyof Agent] as (v: unknown) => unknown).call(agent, input),
    );
  }

  return rpc;
}

export type ServiceAppOptions = {
  config?: AppConfig;
  httpMiddlewares?: HttpMiddleware[];
  rpcMiddlewares?: RpcMiddleware[];
  publishMiddlewares?: PublishMiddleware[];
};

export async function startServiceApp(options: ServiceAppOptions = {}) {
  const cfg = options.config ?? loadConfig();
  process.umask(0o077);
  ensureRoot(cfg.root);
  await removeStaleSocket(cfg.socket);

  const store = new Store(join(cfg.root, 'agent.sqlite'));
  const browser = new DouyinBrowser(cfg.root);
  store.recover();
  const trends = new Trends(new TrendSettings());
  const agent = new Agent(store, browser, cfg.root, Date.now,
    createPublishDiagnosis(() => trends.settings.getTranslationConfig()));
  const xBrowser = new XBrowser(join(trends.settings.root, 'browser-profile'), {
    getTranslationConfig: () => trends.settings.getTranslationConfig(),
  });
  const archives = new Archives(trends.settings.root);
  const musicLibrary = new MusicLibrary(trends.settings.root);
  const automation = new AutomationEngine(store, agent, archives, xBrowser, Date.now, () => musicLibrary.getActivePlaylist());
  // 内置自动翻译中间件：发布前若外文帖尚无中文译文，自动翻译并持久化到素材库
  automation.use(async (ctx, next) => {
    if (!ctx.archive.translation?.text && !looksChinese(ctx.archive.language || '', ctx.archive.text || '') && ctx.archive.text.trim()) {
      try {
        const res = await translateToChinese(ctx.archive.text, ctx.archive.language || '', trends.settings.getTranslationConfig());
        if (res.text) {
          ctx.archive = await archives.translate(ctx.archive.id, { kind: 'machine', text: res.text });
        }
      } catch {
        // 翻译网络异常时交由后续资格校验中间件决定跳过
      }
    }
    await next();
  });
  for (const mw of options.publishMiddlewares ?? []) automation.use(mw);

  const rpc = createRpcDispatcher({
    agent, trends, archives, automation, musicLibrary, dev: cfg.dev, middlewares: options.rpcMiddlewares,
  });

  let stopping = false;
  const rpcServer = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    try {
      if (request.method !== 'POST' || request.url !== '/rpc') {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: '未知接口。' }));
        return;
      }
      if (stopping) throw new UserAction('本机服务正在退出。');
      const call = await readJson(request) as { method?: unknown; params?: unknown } | null;
      if (!call) throw new UserAction('请求格式错误。');
      response.end(JSON.stringify({ result: await rpc.dispatch(call.method, call.params) }));
    } catch (error) {
      response.statusCode = error instanceof UserAction ? 400 : 500;
      response.end(JSON.stringify({ error: error instanceof UserAction ? error.message : '本机服务处理失败。' }));
      if (!(error instanceof UserAction)) console.error('RPC error:', error instanceof Error ? error.name : 'unknown');
    }
  });

  rpcServer.listen(cfg.socket);
  await once(rpcServer, 'listening');
  chmodSync(cfg.socket, 0o600);

  const dashboard = await startDashboard(agent, trends, cfg.port, {
    xBrowser,
    assets: new WebAssets(cfg.root),
    archives,
    automation,
    musicLibrary,
    dev: cfg.dev,
    middlewares: options.httpMiddlewares,
  }).catch(error => {
    console.error('配置中心启动失败:', error instanceof Error ? error.message : '未知错误');
    return undefined;
  });
  if (dashboard) console.error(`配置中心 ${dashboard.url}${cfg.dev ? '（DEV 热加载模式）' : ''}`);

  const scheduler = new Scheduler()
    .add('douyin-schedule', () => agent.tick(dashboard?.recordScheduledResult))
    .add('automation-pipeline', () => automation.tick());
  scheduler.start(5000);
  console.error('内容助手本机服务已启动。');

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    rpcServer.close();
    dashboard?.queue.stop();
    dashboard?.server.close();
    await Promise.all([browser.close(), xBrowser.close(), dashboard?.wechatBrowser.close()]);
    await scheduler.stop();
    await agent.drain();
    store.close();
    trends.close();
  };

  return { config: cfg, dashboard, rpc, automation, scheduler, stop };
}
