import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Agent } from './agent.js';
import type { AutomationEngine } from './automation.js';
import { BlogStudio } from './blog.js';
import { ContentCollection } from './collection.js';
import { DEFAULT_HOST, DEFAULT_PORT, loadConfig } from './config.js';
import { HttpApp } from './http/kernel.js';
import type { HttpMiddleware } from './http/kernel.js';
import { createStaticAssetsMiddleware, errorHandler, localOriginGuard, requestLogger, securityHeaders } from './http/middlewares.js';
import { registerArchiveRoutes } from './http/routes/archives.js';
import { registerAutomationRoutes } from './http/routes/automation.js';
import { registerBlogRoutes } from './http/routes/blog.js';
import { registerCollectionRoutes } from './http/routes/collection.js';
import { registerCommentRoutes } from './http/routes/comments.js';
import { registerDouyinRoutes } from './http/routes/douyin.js';
import { registerHealthRoutes } from './http/routes/health.js';
import { registerMusicRoutes } from './http/routes/music.js';
import { registerQueueRoutes } from './http/routes/queue.js';
import { registerTrendsRoutes } from './http/routes/trends.js';
import { registerWechatRoutes } from './http/routes/wechat.js';
import { MusicLibrary } from './music-library.js';
import { PublishQueue } from './queue.js';
import { Archives } from './trends/archive.js';
import type { Trends } from './trends/tools.js';
import type { XBrowser } from './trends/x-browser.js';
import type { WebAssets } from './web-assets.js';
import { WechatPublisher } from './wechat.js';
import { WechatBrowser } from './wechat-browser.js';

const resources = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/workspace.js', ['workspace.js', 'text/javascript; charset=utf-8']],
  ['/workspace-ui.js', ['workspace-ui.js', 'text/javascript; charset=utf-8']],
  ['/work-records.js', ['work-records.js', 'text/javascript; charset=utf-8']],
  ['/douyin-caption-text.js', ['douyin-caption-text.js', 'text/javascript; charset=utf-8']],
  ['/publishing-ui.js', ['publishing-ui.js', 'text/javascript; charset=utf-8']],
  ['/works.js', ['works.js', 'text/javascript; charset=utf-8']],
  ['/publisher.js', ['publisher.js', 'text/javascript; charset=utf-8']],
  ['/discovery.js', ['discovery.js', 'text/javascript; charset=utf-8']],
  ['/x-capture.js', ['x-capture.js', 'text/javascript; charset=utf-8']],
  ['/archive.js', ['archive.js', 'text/javascript; charset=utf-8']],
  ['/automation.js', ['automation.js', 'text/javascript; charset=utf-8']],
  ['/queue.js', ['queue.js', 'text/javascript; charset=utf-8']],
  ['/music.js', ['music.js', 'text/javascript; charset=utf-8']],
  ['/blog.js', ['blog.js', 'text/javascript; charset=utf-8']],
  ['/collection.js', ['collection.js', 'text/javascript; charset=utf-8']],
  ['/comments.js', ['comments.js', 'text/javascript; charset=utf-8']],
  ['/chrome-x.js', ['chrome-x.js', 'text/javascript; charset=utf-8']],
  ['/x-search.js', ['x-search.js', 'text/javascript; charset=utf-8']],
  ['/wechat.js', ['wechat.js', 'text/javascript; charset=utf-8']],
  ['/assets/phyai-logo.jpg', ['assets/phyai-logo.jpg', 'image/jpeg']],
] as const);

const workspaceViews = ['search', 'blog', 'music', 'collection', 'publish', 'automation', 'works', 'comments', 'settings'];

async function loadWorkspaceResource(file: string, webRoot: URL) {
  const url = new URL(file, file === 'douyin-caption-text.js' ? import.meta.url : webRoot);
  if (file !== 'index.html') return readFile(url);
  const [shell, ...views] = await Promise.all([
    readFile(url, 'utf8'),
    ...workspaceViews.map(view => readFile(new URL(`views/${view}.html`, webRoot), 'utf8')),
  ]);
  if (!shell.includes('<!-- workspace-views -->')) throw new Error('工作台模板缺少页面插入位置。');
  return Buffer.from(shell.replace('<!-- workspace-views -->', () => views.join('\n')));
}

export type DashboardAgent = Pick<Agent,
  'douyin_accounts' | 'douyin_connect' | 'douyin_browser' | 'douyin_drafts' | 'douyin_save_draft' |
  'douyin_preview' | 'douyin_confirm' | 'douyin_submit' | 'douyin_works' | 'douyin_job' | 'douyin_schedule_change'> &
  Partial<Pick<Agent, 'douyin_jobs_lookup' | 'douyin_record_manual_result' | 'douyin_auto_publish' | 'douyin_delete_draft' | 'douyin_history_musics' | 'douyin_favorite_musics' |
  'douyin_pending_comment_replies' | 'douyin_review_comment_reply' | 'douyin_comment_works' | 'douyin_recent_comment_videos' | 'douyin_comment_candidates' | 'douyin_comment_reply' | 'douyin_hide_job_records'>>;

export type DashboardWorkspace = {
  xBrowser: Pick<XBrowser, 'open' | 'search' | 'status'> & Partial<Pick<XBrowser, 'capture'>>;
  assets: WebAssets;
  archives?: Archives;
  automation?: AutomationEngine;
  musicLibrary?: MusicLibrary;
  dev?: boolean;
  middlewares?: HttpMiddleware[];
};

export async function startDashboard(
  agent: DashboardAgent,
  trends: Trends,
  port = DEFAULT_PORT,
  workspace?: DashboardWorkspace,
) {
  const host = DEFAULT_HOST;
  const startedAt = Date.now();
  const dev = workspace?.dev ?? (process.env.CONTENT_HUB_DEV === '1');
  const archives = workspace?.archives ?? new Archives(trends.settings.root);
  const automation = workspace?.automation;
  const dataRoot = trends.settings.root || loadConfig().root;
  const queue = new PublishQueue({ root: dataRoot });
  const musicLibrary = workspace?.musicLibrary ?? new MusicLibrary(dataRoot);
  const blogs = new BlogStudio(dataRoot);
  const collection = new ContentCollection(dataRoot);
  const cfgRoot = loadConfig().root;

  const app = new HttpApp();
  app.use(securityHeaders());
  app.use(requestLogger({ verbose: dev }));
  app.use(errorHandler());
  app.use(localOriginGuard());
  for (const custom of workspace?.middlewares ?? []) app.use(custom);
  app.use(await createStaticAssetsMiddleware(new URL('../web/', import.meta.url), resources, { dev, load: loadWorkspaceResource }));

  let boundPort = port;
  registerHealthRoutes(app, { agent, trends, archives, automation, queue, musicLibrary, blogs, collection, startedAt, dev, getPort: () => boundPort });
  registerArchiveRoutes(app, { agent, archives, trends, automation, queue, xBrowser: workspace?.xBrowser });
  registerAutomationRoutes(app, { automation, queue });
  const recordScheduledResult = registerDouyinRoutes(app, { agent, assets: workspace?.assets, queue, collection });
  registerCommentRoutes(app, { agent, queue, settings: trends.settings });
  registerMusicRoutes(app, { musicLibrary, agent, automation });
  registerBlogRoutes(app, { blogs, agent, musicLibrary, automation, queue, trends, xBrowser: workspace?.xBrowser });
  registerCollectionRoutes(app, {
    collection,
    archives,
    archivesRoot: trends.settings.root,
    blogs,
    musicLibrary,
    agent,
    automation,
    queue,
    allowedImageRoots: [trends.settings.root, dataRoot, cfgRoot],
  });
  registerQueueRoutes(app, { queue, agent, archives, automation, assets: workspace?.assets });
  registerTrendsRoutes(app, { trends, xBrowser: workspace?.xBrowser });
  const wechatBrowser = new WechatBrowser(dataRoot);
  registerWechatRoutes(app, {
    publisher: new WechatPublisher(dataRoot), browser: wechatBrowser, blogs, collection, queue, imageRoots: [dataRoot, cfgRoot],
  });

  for (const task of queue.snapshot().items) {
    if (!task.submissionId || !['direct_publish','archive_publish','automation_run'].includes(task.kind) ||
        !['queued','scheduled','reviewing','unknown'].includes(task.publication?.state ?? '')) continue;
    try {
      const job = await agent.douyin_job({ submissionId:task.submissionId, refresh:false });
      recordScheduledResult(job);
    } catch {
      console.error('[queue] 无法读取已登记排期的本机记录。');
    }
  }

  const server = createServer((request, response) => {
    const address = server.address();
    const authority = typeof address === 'object' && address ? `${host}:${address.port}` : '';
    void app.handle(request, response, authority);
  });

  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('配置中心地址不可用。');
  boundPort = address.port;
  return { server, app, queue, wechatBrowser, recordScheduledResult, url: `http://${host}:${address.port}` };
}
