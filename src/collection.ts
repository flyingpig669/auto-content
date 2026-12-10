import { blogCaptionBody, cleanDouyinTopics as cleanTopics } from './douyin-caption-text.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { truncateUtf16 } from './automation.js';
import type { BlogPost, BlogStudio } from './blog.js';
import { accountName, limitDouyinTopics, MAX_DOUYIN_TOPICS, musicConfig, topicLimitMessage, UserAction } from './model.js';
import type { MusicConfig } from './model.js';
import type { Archive, Archives } from './trends/archive.js';
import { selectBilingualImages } from './trends/archive.js';

export const collectionImageSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  name: z.string().min(1).max(160),
  source: z.enum(['zh', 'orig', 'blog', 'upload']).default('orig'),
  enabled: z.boolean().default(true),
});
export type CollectionImage = z.infer<typeof collectionImageSchema>;

export const publishPlanSchema = z.strictObject({
  account: z.string().max(40).default(''),
  visibility: z.enum(['public', 'friends', 'private', 'platform_default']).default('platform_default'),
  music: musicConfig.default({ mode: 'playlist_random', playlist: ['_library_'], onMissing: 'skip' }).or(z.strictObject({
    mode: z.enum(['none', 'library_random', 'library_single', 'history_random', 'playlist_random', 'hot_random', 'favorite_random', 'recommended', 'search']).default('library_random'),
    trackTitle: z.string().trim().max(80).optional(),
    keyword: z.string().trim().max(80).optional(),
    playlist: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
    onMissing: z.enum(['skip', 'fail']).default('skip'),
  })),
  dispatchMode: z.enum(['now', 'auto', 'local']).default('now'),
  scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).optional(),
});

export type CollectionMusicPlan = {
  mode: 'none' | 'library_random' | 'library_single' | 'history_random' | 'hot_random' | 'favorite_random' | 'recommended' | 'search';
  trackTitle?: string;
  keyword?: string;
  onMissing: 'skip' | 'fail';
};

export type CollectionPublishPlan = {
  account: string;
  visibility: 'public' | 'friends' | 'private' | 'platform_default';
  music: CollectionMusicPlan;
  dispatchMode: 'now' | 'auto' | 'local';
  scheduledAt?: string;
};

export type CollectionStage = 'collected' | 'staging' | 'dispatched' | 'published';
export type CollectionSourceType = 'x_archive' | 'blog' | 'manual';

export type CollectionItem = {
  id: string;
  sourceType: CollectionSourceType;
  sourceId: string;
  sourceUrl?: string;
  author?: string;
  authorName?: string;
  language?: string;
  title: string;
  body: string;
  topics: string[];
  tags: string[];
  images: CollectionImage[];
  stage: CollectionStage;
  publishPlan: CollectionPublishPlan;
  createdAt: number;
  updatedAt: number;
  publishedAt?: number | null;
  workUrl?: string | null;
};

export const collectionMusicPlanSchema = z.strictObject({
  mode: z.enum(['none', 'library_random', 'library_single', 'history_random', 'hot_random', 'favorite_random', 'recommended', 'search']).default('library_random'),
  trackTitle: z.string().trim().max(80).optional(),
  keyword: z.string().trim().max(80).optional(),
  onMissing: z.enum(['skip', 'fail']).default('skip'),
});

export const collectionPublishPlanSchema = z.strictObject({
  account: z.union([accountName, z.literal('')]).default(''),
  visibility: z.enum(['public', 'friends', 'private', 'platform_default']).default('platform_default'),
  music: collectionMusicPlanSchema.default({ mode: 'library_random', onMissing: 'skip' }),
  dispatchMode: z.enum(['now', 'auto', 'local']).default('now'),
  scheduledAt: z.iso.datetime({ offset: true, precision: -1 }).nullable().optional(),
});

export const collectionUpdateSchema = z.strictObject({
  title: z.string().trim().min(1, '标题不能为空。').max(120).optional(),
  body: z.string().max(20_000).optional(),
  topics: z.array(z.string().trim().min(1).max(40)).max(MAX_DOUYIN_TOPICS, topicLimitMessage).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  images: z.array(collectionImageSchema).min(1, '至少保留一张图片。').max(30).optional(),
});

const storedItemSchema = z.object({
  id: z.string().min(1),
  sourceType: z.enum(['x_archive', 'blog', 'manual']),
  sourceId: z.string().min(1),
  sourceUrl: z.string().optional(),
  author: z.string().optional(),
  authorName: z.string().optional(),
  language: z.string().optional(),
  title: z.string(),
  body: z.string(),
  topics: z.array(z.string()).default([]).transform(limitDouyinTopics),
  tags: z.array(z.string()).default([]),
  images: z.array(collectionImageSchema).default([]),
  stage: z.enum(['collected', 'staging', 'dispatched', 'published']).default('collected'),
  publishPlan: collectionPublishPlanSchema.default({
    account: '',
    visibility: 'platform_default',
    music: { mode: 'library_random', onMissing: 'skip' },
    dispatchMode: 'now',
  }),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  publishedAt: z.number().int().nullable().optional(),
  workUrl: z.string().nullable().optional(),
});

const fileSchema = z.object({
  items: z.array(storedItemSchema).default([]),
});

function defaultPlan(account = ''): CollectionPublishPlan {
  return {
    account,
    visibility: 'platform_default',
    music: { mode: 'library_random', onMissing: 'skip' },
    dispatchMode: 'now',
  };
}

export function blogPublicationFields(post: BlogPost) {
  const authorName = post.authorName || 'PhyAI';
  return {
    authorName,
    title: truncateUtf16(post.title, 20) || 'PhyAI 原创图文',
    body: blogCaptionBody(post.markdown, post.subtitle, post.title),
    topics: cleanTopics([authorName, ...(post.topics ?? [])]),
  };
}

function blogImagesFor(slides: string[]): CollectionImage[] {
  return slides.map(path => ({ path, name: basename(path), source: 'blog', enabled: true }));
}

export function resolveMusicConfig(plan: CollectionMusicPlan, libraryEnabledTitles: string[]): MusicConfig {
  if (plan.mode === 'library_single') {
    const title = plan.trackTitle?.trim();
    if (!title) {
      if (plan.onMissing === 'fail') throw new UserAction('请先从配乐库中选择一首指定歌曲。');
      return { mode: 'none', onMissing: 'skip' };
    }
    return { mode: 'playlist_random', playlist: [title], onMissing: plan.onMissing };
  }
  if (plan.mode === 'library_random') {
    if (libraryEnabledTitles.length) {
      return { mode: 'playlist_random', playlist: libraryEnabledTitles, onMissing: plan.onMissing };
    }
    return { mode: 'history_random', onMissing: plan.onMissing };
  }
  if (plan.mode === 'search') {
    return { mode: 'search', keyword: plan.keyword?.trim() || '', onMissing: plan.onMissing };
  }
  return { mode: plan.mode, onMissing: plan.onMissing };
}

export class ContentCollection {
  private readonly filePath: string;
  private revision = 0;

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.filePath = join(root, 'collection.json');
  }

  private read(): CollectionItem[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.filePath, 'utf8')));
      if (parsed.success) {
        return parsed.data.items.map(it => ({
          ...it,
          publishPlan: {
            ...it.publishPlan,
            scheduledAt: it.publishPlan.scheduledAt ?? undefined,
          },
        }));
      }
    } catch {
      // ignore corrupted file
    }
    return [];
  }

  private write(items: CollectionItem[]) {
    const tmp = join(this.root, `.collection-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify({ items }, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.filePath);
      this.revision++;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private archiveImagePath(archivesRoot: string, archiveId: string, filename: string) {
    return join(archivesRoot, 'archives', archiveId, filename);
  }

  /** 将现有 X 归档和原创 Blog 自动对齐到统一收藏池（不覆盖用户已精修的文案和图片顺序） */
  async syncSources(deps: {
    archives: Archives;
    archivesRoot: string;
    blogs: BlogStudio;
    publishedArchiveIds?: Set<string>;
    defaultAccount?: string;
    bilingualPolicy?: { imageMode?: 'auto' | 'both' | 'chinese_only' | 'original_only'; maxTotalImages?: number };
  }): Promise<CollectionItem[]> {
    const revision = this.revision;
    const [archiveSummaries, blogList] = await Promise.all([
      deps.archives.list(false).catch(() => null),
      deps.blogs.list().catch(() => null),
    ]);
    const archiveDetails = await Promise.all((archiveSummaries ?? []).map(summary =>
      deps.archives.get(summary.id).catch(() => null)));
    const liveArchiveIds = archiveSummaries && new Set(archiveSummaries.map(a => a.id));
    const liveBlogIds = blogList && new Set(blogList.map(b => b.id));
    // 远程或磁盘读取期间，待发状态仍可改变。合并时读取最新的本机状态。
    const items = this.read();
    if (revision !== this.revision) return items.sort((a, b) => b.updatedAt - a.updatedAt);
    const bySource = new Map(items.map(item => [`${item.sourceType}:${item.sourceId}`, item]));
    let changed = false;
    for (const full of archiveDetails) {
      if (!full) continue;
      const key = `x_archive:${full.id}`;
      const existing = bySource.get(key);
      const isPub = Boolean(deps.publishedArchiveIds?.has(full.id));
      const desiredNames = selectBilingualImages(full, deps.bilingualPolicy);
      const allDiskImages: CollectionImage[] = [
        ...(full.translated ?? []).map(name => ({
          path: this.archiveImagePath(deps.archivesRoot, full.id, name),
          name,
          source: 'zh' as const,
          enabled: desiredNames.includes(name),
        })),
        ...(full.originals ?? []).map(name => ({
          path: this.archiveImagePath(deps.archivesRoot, full.id, name),
          name,
          source: 'orig' as const,
          enabled: desiredNames.includes(name),
        })),
      ];
      if (!existing) {
        const text = (full.translation?.text || full.text || '').trim();
        const firstLine = text.split(/\r?\n/u).find(l => l.trim())?.trim() || `@${full.author} 的海外动态`;
        const created: CollectionItem = {
          id: `col-x-${full.id}`,
          sourceType: 'x_archive',
          sourceId: full.id,
          sourceUrl: full.url,
          author: full.author,
          authorName: full.authorName,
          language: full.language,
          title: truncateUtf16(firstLine, 20) || `@${full.author}`,
          body: text || '详见配图中文翻译。',
          topics: cleanTopics([...(full.tags ?? []), ...(full.matchedKeywords ?? [])]),
          tags: [...(full.tags ?? [])],
          images: allDiskImages,
          stage: isPub ? 'published' : 'collected',
          publishPlan: defaultPlan(deps.defaultAccount ?? ''),
          createdAt: full.createdAt,
          updatedAt: Date.now(),
        };
        items.unshift(created);
        bySource.set(key, created);
        changed = true;
      } else {
        // 同步新补截的中文图（不破坏用户已排好的顺序）
        const knownPaths = new Set(existing.images.map(img => img.path));
        const newZh = allDiskImages.filter(img => img.source === 'zh' && !knownPaths.has(img.path));
        if (newZh.length) {
          existing.images = [...newZh.map(img => ({ ...img, enabled: true })), ...existing.images];
          existing.updatedAt = Date.now();
          changed = true;
        }
        // 若之前未译、后来补了译文，自动更新空/外文正文
        if (full.translation?.text && existing.body === full.text) {
          existing.body = full.translation.text;
          const fl = full.translation.text.split(/\r?\n/u).find(l => l.trim())?.trim();
          if (fl) existing.title = truncateUtf16(fl, 20) || existing.title;
          existing.updatedAt = Date.now();
          changed = true;
        }
        if (isPub && existing.stage === 'collected') {
          existing.stage = 'published';
          changed = true;
        }
      }
    }

    for (const post of blogList ?? []) {
      const key = `blog:${post.id}`;
      const existing = bySource.get(key);
      const blogImages = blogImagesFor(deps.blogs.slidePaths(post));
      if (!existing) {
        const created = this.buildFromBlog(post, blogImages, deps.defaultAccount ?? '');
        items.unshift(created);
        bySource.set(key, created);
        changed = true;
      } else if (post.updatedAt > existing.updatedAt) {
        Object.assign(existing, blogPublicationFields(post));
        existing.images = blogImages;
        existing.updatedAt = post.updatedAt;
        changed = true;
      }
    }

    // 清理源已彻底删除的失效条目
    const filtered = items.filter(item => {
      if (item.sourceType === 'x_archive' && liveArchiveIds && !liveArchiveIds.has(item.sourceId)) return false;
      if (item.sourceType === 'blog' && liveBlogIds && !liveBlogIds.has(item.sourceId)) return false;
      return true;
    });
    if (filtered.length !== items.length) changed = true;

    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    if (changed) this.write(filtered);
    return filtered;
  }

  private buildFromBlog(post: BlogPost, images: CollectionImage[], defaultAccount: string): CollectionItem {
    return {
      id: `col-blog-${post.id}`,
      sourceType: 'blog',
      sourceId: post.id,
      language: 'zh',
      ...blogPublicationFields(post),
      tags: ['原创Blog', post.authorName || 'PhyAI'],
      images,
      stage: 'collected',
      publishPlan: defaultPlan(defaultAccount),
      createdAt: post.createdAt,
      updatedAt: post.updatedAt,
    };
  }

  previewFromBlog(post: BlogPost, slidePaths: string[]) {
    return this.get(`col-blog-${post.id}`) ?? this.buildFromBlog(post, blogImagesFor(slidePaths), '');
  }

  upsertFromBlog(post: BlogPost, slidePaths: string[], defaultAccount = '', preserveEdits = false): CollectionItem {
    const items = this.read();
    const images = blogImagesFor(slidePaths);
    const idx = items.findIndex(i => i.sourceType === 'blog' && i.sourceId === post.id);
    if (idx >= 0) {
      const prev = items[idx]!;
      if (preserveEdits) return prev;
      const updated: CollectionItem = {
        ...prev,
        ...blogPublicationFields(post),
        images,
        updatedAt: Date.now(),
      };
      items[idx] = updated;
      this.write(items);
      return updated;
    }
    const created = this.buildFromBlog(post, images, defaultAccount);
    items.unshift(created);
    this.write(items);
    return created;
  }

  list() {
    return this.read();
  }

  get(id: string): CollectionItem | null {
    return this.read().find(i => i.id === id) ?? null;
  }

  update(id: string, patch: z.infer<typeof collectionUpdateSchema>): CollectionItem {
    const parsed = collectionUpdateSchema.parse(patch);
    const items = this.read();
    const target = items.find(i => i.id === id);
    if (!target) throw new UserAction('找不到该收藏作品。');
    if (parsed.title !== undefined) target.title = parsed.title;
    if (parsed.body !== undefined) target.body = parsed.body;
    if (parsed.topics !== undefined) target.topics = cleanTopics(parsed.topics);
    if (parsed.tags !== undefined) target.tags = [...new Set(parsed.tags.map(t => t.trim()).filter(Boolean))].slice(0, 20);
    if (parsed.images !== undefined) {
      if (!parsed.images.some(img => img.enabled)) throw new UserAction('请至少启用一张要发布的图片。');
      target.images = parsed.images;
    }
    target.updatedAt = Date.now();
    this.write(items);
    return target;
  }

  setStage(id: string, stage: CollectionStage, defaultAccount?: string): CollectionItem {
    const items = this.read();
    const target = items.find(i => i.id === id);
    if (!target) throw new UserAction('找不到该收藏作品。');
    if (stage === 'staging' && !target.images.some(img => img.enabled)) {
      throw new UserAction('该作品没有启用的图片，请先勾选至少一张图片再推送至发布管理。');
    }
    target.stage = stage;
    if (defaultAccount && !target.publishPlan.account) {
      target.publishPlan.account = defaultAccount;
    }
    target.updatedAt = Date.now();
    this.write(items);
    return target;
  }

  removeFromStaging(ids: string[], next: 'collected' | 'dispatched' = 'collected', plans?: Map<string, CollectionPublishPlan>) {
    const items = this.read();
    const targets = items.filter(item => ids.includes(item.id) && item.stage === 'staging');
    if (targets.length !== ids.length) throw new UserAction('有作品已移出待发，请刷新发布管理。');
    const updatedAt = Date.now();
    for (const target of targets) {
      target.stage = next;
      target.publishPlan = plans?.get(target.id) ?? target.publishPlan;
      target.updatedAt = updatedAt;
    }
    this.write(items);
  }

  updatePlan(id: string, patch: Partial<CollectionPublishPlan>): CollectionItem {
    const items = this.read();
    const target = items.find(i => i.id === id);
    if (!target) throw new UserAction('找不到该待发作品。');
    const merged = collectionPublishPlanSchema.parse({
      ...target.publishPlan,
      ...patch,
      music: patch.music ? { ...target.publishPlan.music, ...patch.music } : target.publishPlan.music,
    });
    target.publishPlan = {
      ...merged,
      scheduledAt: merged.scheduledAt ?? undefined,
    };
    target.updatedAt = Date.now();
    this.write(items);
    return target;
  }

  batchPlan(input: {
    ids: string[];
    account?: string;
    visibility?: CollectionPublishPlan['visibility'];
    music?: CollectionMusicPlan;
    dispatchMode?: 'now' | 'auto' | 'local';
    staggerStartAt?: string;
    staggerMinutes?: number;
  }, persist = true): CollectionItem[] {
    const items = this.read();
    const byId = new Map(items.map(i => [i.id, i]));
    const ids = [...new Set(input.ids)];
    const targets = ids.map(id => byId.get(id));
    if (!targets.length || targets.some(item => item?.stage !== 'staging')) {
      throw new UserAction('有作品已移出待发，请刷新发布管理。');
    }
    const planned = targets as CollectionItem[];

    const startMs = input.staggerStartAt ? Date.parse(input.staggerStartAt) : Date.now() + 15 * 60_000;
    if (!Number.isFinite(startMs) || startMs <= Date.now()) {
      throw new UserAction('起始排期时间必须是未来的北京时间。');
    }
    const stepMs = Math.max(1, input.staggerMinutes ?? 30) * 60_000;
    const toBeijingIso = (ms: number) => {
      const shifted = new Date(ms + 8 * 3600_000);
      return `${shifted.toISOString().slice(0, 16)}+08:00`;
    };

    planned.forEach((target, idx) => {
      if (input.account) target.publishPlan.account = input.account;
      if (input.visibility) target.publishPlan.visibility = input.visibility;
      if (input.music) target.publishPlan.music = collectionMusicPlanSchema.parse(input.music);
      if (input.dispatchMode) target.publishPlan.dispatchMode = input.dispatchMode;
      if (input.dispatchMode && input.dispatchMode !== 'now') {
        target.publishPlan.scheduledAt = toBeijingIso(startMs + idx * stepMs);
      } else if (input.dispatchMode === 'now') {
        target.publishPlan.scheduledAt = undefined;
      }
      target.updatedAt = Date.now();
    });
    if (persist) this.write(items);
    return planned;
  }

  markPublished(id: string, workUrl?: string | null) {
    const items = this.read();
    const target = items.find(i => i.id === id);
    if (!target) return;
    target.stage = 'published';
    target.publishedAt = Date.now();
    if (workUrl) target.workUrl = workUrl;
    target.updatedAt = Date.now();
    this.write(items);
  }

  remove(id: string): { removed: boolean } {
    const items = this.read();
    const next = items.filter(i => i.id !== id);
    if (next.length === items.length) throw new UserAction('找不到该收藏作品。');
    this.write(next);
    return { removed: true };
  }
}
