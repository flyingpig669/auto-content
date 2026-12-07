import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import type { DashboardAgent } from '../../dashboard.js';
import { accountName, UserAction } from '../../model.js';
import type { MusicLibrary } from '../../music-library.js';
import type { HttpApp } from '../kernel.js';

export function registerMusicRoutes(
  app: HttpApp,
  deps: {
    musicLibrary: MusicLibrary;
    agent: DashboardAgent;
    automation?: AutomationEngine;
  },
) {
  const { musicLibrary, agent, automation } = deps;

  app.get('/api/music', ctx => {
    ctx.json(200, musicLibrary.status());
  });

  app.get('/api/music/enabled', ctx => {
    const st = musicLibrary.status();
    ctx.json(200, {
      enabledTitles: st.enabledTitles,
      count: st.enabledCount,
      syncedAccount: st.syncedAccount,
      lastSyncedAt: st.lastSyncedAt,
    });
  });

  app.post('/api/music/sync', async ctx => {
    const { account } = await ctx.body(z.strictObject({ account: accountName }));
    if (!agent.douyin_history_musics) throw new UserAction('历史配乐读取服务不可用。');
    const hist = await agent.douyin_history_musics({ account });
    const result = musicLibrary.syncHistory(account, hist.searchable, hist.originalSounds);
    ctx.json(200, result);
  });

  app.post('/api/music/sync-favorites', async ctx => {
    const { account } = await ctx.body(z.strictObject({ account: accountName }));
    if (!agent.douyin_favorite_musics) throw new UserAction('收藏配乐读取服务不可用。');
    const fav = await agent.douyin_favorite_musics({ account });
    const result = musicLibrary.syncFavorites(account, fav.searchable, fav.originalSounds);
    ctx.json(200, result);
  });

  app.post('/api/music/add', async ctx => {
    const { titles, tags } = await ctx.body(z.strictObject({
      titles: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
      tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
    }));
    ctx.json(200, musicLibrary.addMany(titles, tags ?? []));
  });

  app.post('/api/music/toggle', async ctx => {
    const { id, enabled } = await ctx.body(z.strictObject({
      id: z.string().min(1).max(80),
      enabled: z.boolean(),
    }));
    ctx.json(200, musicLibrary.toggle(id, enabled));
  });

  app.post('/api/music/remove', async ctx => {
    const { id } = await ctx.body(z.strictObject({ id: z.string().min(1).max(80) }));
    ctx.json(200, musicLibrary.remove(id));
  });

  app.post('/api/music/clear', async ctx => {
    await ctx.body(z.strictObject({}));
    ctx.json(200, musicLibrary.clear());
  });

  app.post('/api/music/apply-to-automation', async ctx => {
    await ctx.body(z.strictObject({}));
    if (!automation) throw new UserAction('全自动发布服务不可用。');
    const st = musicLibrary.status();
    if (!st.enabledTitles.length) {
      throw new UserAction('配乐库中暂无已启用的曲目，请先加载历史配乐或手动添加曲目。');
    }
    const current = automation.status().rule;
    const saved = automation.saveConfig({
      ...current,
      music: {
        mode: 'playlist_random',
        playlist: st.enabledTitles,
        onMissing: current.music?.onMissing ?? 'skip',
      },
    });
    ctx.json(200, {
      appliedCount: st.enabledTitles.length,
      playlist: st.enabledTitles,
      automation: saved,
    });
  });
}
