import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AutomationEngine } from '../../automation.js';
import type { BlogStudio } from '../../blog.js';
import type { ContentCollection } from '../../collection.js';
import { APP_VERSION, loadConfig } from '../../config.js';
import { UserAction } from '../../model.js';
import type { MusicLibrary } from '../../music-library.js';
import type { PublishQueue } from '../../queue.js';
import type { Archives } from '../../trends/archive.js';
import type { Trends } from '../../trends/tools.js';
import type { DashboardAgent } from '../../dashboard.js';
import type { HttpApp } from '../kernel.js';

export function registerHealthRoutes(
  app: HttpApp,
  deps: {
    agent: DashboardAgent;
    trends: Trends;
    archives?: Archives;
    automation?: AutomationEngine;
    queue?: PublishQueue;
    musicLibrary?: MusicLibrary;
    blogs?: BlogStudio;
    collection?: ContentCollection;
    startedAt: number;
    dev: boolean;
    getPort: () => number;
  },
) {
  app.get('/api/health', async ctx => {
    const accounts = await deps.agent.douyin_accounts();
    ctx.json(200, {
      ok: true,
      pid: process.pid,
      cwd: process.cwd(),
      version: APP_VERSION,
      port: deps.getPort(),
      dev: deps.dev,
      startedAt: deps.startedAt,
      uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1000),
      accounts: accounts.length,
    });
  });

  app.get('/api/logs', async ctx => {
    const cfg = loadConfig();
    const logPath = join(cfg.root, 'service.log');
    const query = new URL(ctx.req.url ?? '/', 'http://127.0.0.1').searchParams;
    const limit = Math.max(10, Math.min(300, Number(query.get('limit')) || 120));
    try {
      const [raw, info] = await Promise.all([readFile(logPath, 'utf8'), stat(logPath)]);
      const allLines = raw.split(/\r?\n/u).filter(line => line.trim().length > 0);
      ctx.json(200, {
        path: logPath,
        updatedAt: info.mtime.toISOString(),
        total: allLines.length,
        lines: allLines.slice(-limit),
      });
    } catch {
      ctx.json(200, { path: logPath, updatedAt: null, total: 0, lines: [] });
    }
  });

  app.get('/api/status', async ctx => {
    const accountList = await deps.agent.douyin_accounts();
    let providers = null;
    let translation = null;
    let providerError = null;
    try {
      providers = deps.trends.trend_sources();
      translation = deps.trends.settings.translationStatus();
    } catch (error) {
      providerError = error instanceof UserAction ? error.message : '读取趋势配置失败。';
    }
    const autoState = deps.automation?.status();
    const publishedSet = new Set(autoState?.publishedIds ?? []);
    const archiveList = deps.archives ? await deps.archives.list(false).catch(() => []) : [];
    const libraryCount = (() => {
      try { return deps.trends.trend_library({ limit: 50, offset: 0 }).items.length; }
      catch { return 0; }
    })();
    const queueCounts = deps.queue?.snapshot().counts ?? { total: 0, active: 0, queued: 0, running: 0, completed: 0, failed: 0 };
    const musicStats = deps.musicLibrary?.status();
    const blogList = deps.blogs ? await deps.blogs.list().catch(() => []) : [];
    const colList = deps.collection ? deps.collection.list() : [];
    const summary = {
      archivesTotal: archiveList.length,
      archivesPending: archiveList.filter(item => !publishedSet.has(item.id)).length,
      libraryTotal: libraryCount,
      publishedTotal: autoState?.totalPublishedCount ?? 0,
      autoEnabled: Boolean(autoState?.rule.enabled),
      autoRunning: Boolean(autoState?.running),
      publishedIds: [...publishedSet],
      queueActive: queueCounts.active,
      queueRunning: queueCounts.running,
      queueQueued: queueCounts.queued,
      musicEnabled: musicStats?.enabledCount ?? 0,
      musicTotal: musicStats?.totalCount ?? 0,
      blogsTotal: blogList.length,
      collectionTotal: colList.length,
      stagingCount: colList.filter(i => i.stage === 'staging').length,
    };
    const runtime = {
      pid: process.pid,
      cwd: process.cwd(),
      version: APP_VERSION,
      port: deps.getPort(),
      dev: deps.dev,
      uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1000),
    };
    ctx.json(200, { accounts: accountList, providers, translation, summary, runtime, providerError });
  });
}
