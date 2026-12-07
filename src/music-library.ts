import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { UserAction } from './model.js';

export type MusicTrack = {
  id: string;
  title: string;
  source: 'history' | 'favorite' | 'manual';
  enabled: boolean;
  tags: string[];
  addedAt: number;
};

type MusicLibraryFile = {
  tracks: MusicTrack[];
  originalSounds: string[];
  lastSyncedAt: number | null;
  syncedAccount: string | null;
};

const trackSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(80),
  source: z.enum(['history', 'favorite', 'manual']).default('manual'),
  enabled: z.boolean().default(true),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  addedAt: z.number().int().default(() => Date.now()),
});

const fileSchema = z.object({
  tracks: z.array(trackSchema).default([]),
  originalSounds: z.array(z.string()).default([]),
  lastSyncedAt: z.number().int().nullable().default(null),
  syncedAccount: z.string().nullable().default(null),
});

export class MusicLibrary {
  private readonly filePath: string;

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.filePath = join(root, 'music-library.json');
  }

  private read(): MusicLibraryFile {
    if (!existsSync(this.filePath)) {
      return { tracks: [], originalSounds: [], lastSyncedAt: null, syncedAccount: null };
    }
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.filePath, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch {
      // ignore corrupted file
    }
    return { tracks: [], originalSounds: [], lastSyncedAt: null, syncedAccount: null };
  }

  private write(data: MusicLibraryFile) {
    const tmp = join(this.root, `.music-lib-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.filePath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  status() {
    const data = this.read();
    const enabledTitles = data.tracks.filter(t => t.enabled).map(t => t.title);
    return {
      tracks: data.tracks,
      originalSounds: data.originalSounds,
      enabledCount: enabledTitles.length,
      totalCount: data.tracks.length,
      historyCount: data.tracks.filter(t => t.source === 'history' || t.tags.includes('历史作品')).length,
      favoriteCount: data.tracks.filter(t => t.source === 'favorite' || t.tags.includes('抖音收藏')).length,
      enabledTitles,
      lastSyncedAt: data.lastSyncedAt,
      syncedAccount: data.syncedAccount,
    };
  }

  syncFavorites(account: string, searchable: string[], originalSounds: string[] = []) {
    const data = this.read();
    const byKey = new Map(data.tracks.map(t => [t.title.trim().toLowerCase(), t]));
    let added = 0;
    const now = Date.now();
    for (const raw of searchable) {
      const title = raw.trim().slice(0, 80);
      if (!title) continue;
      const key = title.toLowerCase();
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.tags.includes('抖音收藏')) existing.tags.push('抖音收藏');
        continue;
      }
      const created: MusicTrack = {
        id: randomUUID(),
        title,
        source: 'favorite',
        enabled: true,
        tags: ['抖音收藏'],
        addedAt: now,
      };
      data.tracks.unshift(created);
      byKey.set(key, created);
      added++;
    }
    // 收藏曲目均可直接在「收藏」列表点击使用，将其从「已过滤原声」移出
    const favKeys = new Set(searchable.map(s => s.trim().toLowerCase()));
    data.originalSounds = data.originalSounds.filter(s => !favKeys.has(s.trim().toLowerCase()));
    if (originalSounds.length) {
      data.originalSounds = [...new Set([...data.originalSounds, ...originalSounds.map(s => s.trim()).filter(Boolean)])].slice(0, 60);
    }
    data.lastSyncedAt = now;
    data.syncedAccount = account;
    this.write(data);
    return { added, ...this.status() };
  }

  getActivePlaylist(): string[] {
    return this.status().enabledTitles;
  }

  syncHistory(account: string, searchable: string[], originalSounds: string[] = []) {
    const data = this.read();
    const existingKeys = new Set(data.tracks.map(t => t.title.trim().toLowerCase()));
    let added = 0;
    const now = Date.now();
    for (const raw of searchable) {
      const title = raw.trim().slice(0, 80);
      if (!title) continue;
      const key = title.toLowerCase();
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      data.tracks.unshift({
        id: randomUUID(),
        title,
        source: 'history',
        enabled: true,
        tags: ['历史作品'],
        addedAt: now,
      });
      added++;
    }
    data.originalSounds = [...new Set(originalSounds.map(s => s.trim()).filter(Boolean))].slice(0, 50);
    data.lastSyncedAt = now;
    data.syncedAccount = account;
    this.write(data);
    return { added, ...this.status() };
  }

  addMany(titles: string[], tags: string[] = []) {
    const data = this.read();
    const existingKeys = new Set(data.tracks.map(t => t.title.trim().toLowerCase()));
    const cleanTags = [...new Set(tags.map(t => t.trim()).filter(Boolean))].slice(0, 10);
    let added = 0;
    const now = Date.now();
    for (const raw of titles) {
      const title = raw.trim().slice(0, 80);
      if (!title) continue;
      const key = title.toLowerCase();
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      data.tracks.unshift({
        id: randomUUID(),
        title,
        source: 'manual',
        enabled: true,
        tags: cleanTags,
        addedAt: now,
      });
      added++;
    }
    if (added === 0) throw new UserAction('这些歌名已经在配乐库中或为空。');
    this.write(data);
    return { added, ...this.status() };
  }

  toggle(id: string, enabled: boolean) {
    const data = this.read();
    const target = data.tracks.find(t => t.id === id);
    if (!target) throw new UserAction('找不到该配乐条目。');
    target.enabled = enabled;
    this.write(data);
    return this.status();
  }

  remove(id: string) {
    const data = this.read();
    const before = data.tracks.length;
    data.tracks = data.tracks.filter(t => t.id !== id);
    if (data.tracks.length === before) throw new UserAction('找不到该配乐条目。');
    this.write(data);
    return this.status();
  }

  clear() {
    const data = this.read();
    const removed = data.tracks.length;
    data.tracks = [];
    this.write(data);
    return { removed, ...this.status() };
  }
}
