import type { Locator, Page } from 'playwright';
import { UserAction } from '../model.js';
import type { MusicConfig } from '../model.js';

function normalized(value: string) {
  return value.trim().replace(/[\s\u200b]+/gu, ' ');
}

async function unique(candidates: Locator[]) {
  for (const locator of candidates) {
    const visible = locator.filter({ visible: true });
    if (await visible.count() === 1) return visible;
  }
  return null;
}

function controls(scope: Page | Locator, name: RegExp) {
  return [
    scope.getByRole('button', { name }),
    scope.getByRole('link', { name }),
    scope.getByRole('tab', { name }),
    scope.getByRole('radio', { name }),
  ];
}

function field(scope: Page | Locator, name: RegExp) {
  return [
    scope.getByRole('textbox', { name }),
    scope.getByPlaceholder(name),
    scope.getByLabel(name),
  ];
}

async function closeDialog(dialog: Locator) {
  const close = await unique(controls(dialog, /^(关闭|取消|×|✕)$/));
  if (close) await close.click().catch(() => {});
}

async function finishMediaDialog(page: Page) {
  const dialog = await unique([page.getByRole('dialog')]);
  if (!dialog) return;
  const apply = await unique(controls(dialog, /^(确定|完成|使用|保存|确认)$/));
  if (apply) await apply.click();
}

export type HistoryMusicList = {
  searchable: string[];
  originalSounds: string[];
  all: string[];
};

const isOriginalSound = (title: string) => /创作的原声$/u.test(title.trim());

const probePng = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cf0000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

function normalizeMatchKey(value: string) {
  return value.toLowerCase().replace(/[\s\-_()（）【】[\]·•.,，。!！?？'"]+/gu, '');
}

function titleMatchesCandidate(songName: string, candidate: string) {
  const a = normalizeMatchKey(songName);
  const b = normalizeMatchKey(candidate);
  if (!a || !b) return false;
  return a.includes(b) || (b.includes(a) && a.length >= Math.min(4, b.length));
}

export class MusicSelector {
  private readonly historyCache = new Map<string, { at: number; data: HistoryMusicList }>();
  private readonly favoriteCache = new Map<string, { at: number; data: HistoryMusicList }>();

  async fetchHistoryMusics(account: string, page: Page, forceRefresh = false): Promise<HistoryMusicList> {
    const cached = this.historyCache.get(account);
    if (!forceRefresh && cached && Date.now() - cached.at < 30 * 60_000) return cached.data;

    // 抖音创作者中心 secsdk 会拦截页面内裸调 window.fetch('/janus/...')，
    // 因此在同一 BrowserContext 内开启独立辅助页访问管理页并监听合法签名响应。
    const found: string[] = [];
    let helper: Page | null = null;
    try {
      const manageUrl = new URL('/creator-micro/content/manage', page.url() && page.url().startsWith('http') ? page.url() : 'https://creator.douyin.com').href;
      helper = await page.context().newPage();
      let gotWorkList = false;
      helper.on('response', async res => {
        if (!res.url().includes('work_list') && !res.url().includes('item/list')) return;
        try {
          const ct = res.headers()['content-type'] || '';
          if (!ct.includes('json')) return;
          const json = await res.json();
          const walk = (obj: unknown) => {
            if (!obj || typeof obj !== 'object') return;
            if (Array.isArray(obj)) { for (const x of obj) walk(x); return; }
            for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
              if (/music/i.test(k) && v && typeof v === 'object') {
                const rec = v as Record<string, unknown>;
                const name = String(rec.title ?? rec.name ?? rec.music_name ?? '').trim();
                if (name && name.length <= 80) found.push(name);
              } else if (typeof v === 'object') walk(v);
            }
          };
          walk(json);
          gotWorkList = true;
        } catch { /* ignore non-json */ }
      });
      await helper.goto(manageUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const deadline = Date.now() + 6500;
      while (Date.now() < deadline && !gotWorkList) {
        await helper.waitForTimeout(250);
      }
      if (gotWorkList) await helper.waitForTimeout(400);
    } catch {
      // 网络或页面异常时返回空，不阻断编辑器主页面
    } finally {
      if (helper && !helper.isClosed()) await helper.close().catch(() => {});
    }

    const all = [...new Set(found)];
    const searchable = all.filter(t => !isOriginalSound(t));
    const originalSounds = all.filter(t => isOriginalSound(t));
    const data: HistoryMusicList = { searchable, originalSounds, all };
    if (all.length > 0) this.historyCache.set(account, { at: Date.now(), data });
    return data;
  }

  async fetchFavoriteMusics(account: string, page: Page, forceRefresh = false): Promise<HistoryMusicList> {
    const cached = this.favoriteCache.get(account);
    if (!forceRefresh && cached && Date.now() - cached.at < 30 * 60_000) return cached.data;

    const found: string[] = [];
    let helper: Page | null = null;
    try {
      const origin = page.url() && page.url().startsWith('http') ? new URL(page.url()).origin : 'https://creator.douyin.com';
      const uploadUrl = new URL('/creator-micro/content/upload?default-tab=3', origin).href;
      helper = await page.context().newPage();
      helper.on('response', async res => {
        if (!/collect|favorite|music/i.test(res.url())) return;
        try {
          const ct = res.headers()['content-type'] || '';
          if (!ct.includes('json')) return;
          const json = await res.json();
          const walk = (obj: unknown) => {
            if (!obj || typeof obj !== 'object') return;
            if (Array.isArray(obj)) { for (const x of obj) walk(x); return; }
            const rec = obj as Record<string, unknown>;
            if (/collect|favorite/i.test(res.url()) && (rec.title || rec.music_name) && (rec.id || rec.id_str || rec.mid || rec.play_url)) {
              const name = String(rec.title ?? rec.music_name ?? '').trim();
              if (name && name.length <= 80) found.push(name);
            }
            for (const v of Object.values(rec)) {
              if (v && typeof v === 'object') walk(v);
            }
          };
          walk(json);
        } catch { /* ignore */ }
      });
      await helper.goto(uploadUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await helper.waitForTimeout(2200);
      const fileInput = helper.locator('input[type=file]').first();
      if (await fileInput.count() > 0) {
        await fileInput.setInputFiles({ name: 'probe.png', mimeType: 'image/png', buffer: probePng });
        await helper.waitForTimeout(3000);
      }
      const trigger = helper.locator('span[class*="action-"]').filter({ hasText: /^(选择音乐|更换音乐|修改音乐)$/ }).first();
      if (await trigger.isVisible().catch(() => false)) {
        await trigger.click();
        await helper.waitForTimeout(1000);
        const sheet = helper.locator('.semi-sidesheet, [class*="music-side-sheet"]').first();
        const favTab = sheet.getByRole('tab', { name: /^(收藏|我的收藏)$/ }).first();
        if (await favTab.isVisible().catch(() => false)) {
          await favTab.click();
          await helper.waitForTimeout(1500);
          const domNames = await sheet.locator('[class*="card-container-"]')
            .filter({ has: helper.locator('[class*="song-name-"]') })
            .filter({ visible: true })
            .evaluateAll(nodes => nodes.map(n => n.querySelector('[class*="song-name-"]')?.textContent?.trim() ?? '').filter(Boolean))
            .catch(() => [] as string[]);
          found.push(...domNames);
        }
      }
    } catch {
      // 收藏页为空或网络异常时返回空列表
    } finally {
      if (helper && !helper.isClosed()) await helper.close().catch(() => {});
    }

    const all = [...new Set(found.map(s => s.trim()).filter(Boolean))];
    // 「我的收藏」标签页里的全部曲目（含 @xxx创作的原声）均可直接在收藏列表点击挂载，无需过滤原声
    const data: HistoryMusicList = { searchable: all, originalSounds: [], all };
    this.favoriteCache.set(account, { at: Date.now(), data });
    return data;
  }

  async select(page: Page, music: MusicConfig, account: string): Promise<string> {
    const missing = (reason: string) => {
      if (music.onMissing === 'fail') throw new UserAction(reason);
      return '未匹配配乐（已跳过）';
    };

    const trigger = await unique([
      page.locator('span[class*="action-"]').filter({ hasText: /^(选择音乐|更换音乐|修改音乐|添加音乐)$/ }),
      ...controls(page, /^(选择音乐|添加音乐|配乐|更换音乐|点击添加音乐|添加配乐|选择配乐)$/),
      page.getByText(/^(点击添加音乐|添加配乐|选择配乐)$/),
    ]);
    if (!trigger) return missing('未能在创作者中心找到配乐入口，请检查页面或调整配乐策略。');

    const isRealDouyin = await page.locator('span[class*="action-"]').filter({ hasText: /^(选择音乐|更换音乐|修改音乐)$/ }).count() > 0;
    const historyData = music.mode === 'history_random' ? await this.fetchHistoryMusics(account, page) : null;
    const historyPool = historyData ? (historyData.searchable.length ? historyData.searchable : historyData.all) : [];

    await trigger.scrollIntoViewIfNeeded().catch(() => {});
    await trigger.click();
    await page.waitForTimeout(700);

    const dialog = await unique([
      page.locator('.semi-sidesheet, [class*="music-side-sheet"]'),
      page.getByRole('dialog'),
      page.locator('[data-music-panel]'),
    ]);
    const scope: Page | Locator = dialog ?? page;
    let fallbackPrefix = '';
    let requiredCandidate: string | null = null;

    const switchTab = async (pattern: RegExp) => {
      const tabBtn = await unique([
        scope.getByRole('tab', { name: pattern }),
        ...controls(scope, pattern),
      ]);
      if (tabBtn) {
        await tabBtn.click();
        await page.waitForTimeout(750);
        return true;
      }
      return false;
    };

    const activeCards = () => scope.locator('[class*="card-container-"]')
      .filter({ has: page.locator('[class*="song-name-"]') })
      .filter({ has: page.locator('button[class*="apply-btn-"], button:has-text("使用")') })
      .filter({ visible: true });

    const findSearchBox = async () => unique([
      scope.getByPlaceholder(/^搜索音乐$/),
      ...field(scope, /搜索音乐|输入音乐|歌名|音乐名称|搜索歌曲/),
    ]);

    const searchSong = async (kw: string) => {
      const searchBox = await findSearchBox();
      if (!searchBox) return false;
      await searchBox.click().catch(() => {});
      await searchBox.fill('');
      await searchBox.fill(kw);
      await searchBox.press('Enter');
      await page.waitForTimeout(1400);
      return true;
    };

    const findMatchingCardIndex = async (candidate: string): Promise<number> => {
      const cards = activeCards();
      const count = Math.min(await cards.count(), 30);
      for (let i = 0; i < count; i++) {
        const name = await cards.nth(i).locator('[class*="song-name-"]').first().innerText().catch(() => '');
        if (titleMatchesCandidate(name, candidate)) return i;
      }
      return -1;
    };

    const matchCandidate = async (candidate: string): Promise<number> => {
      // 「@xxx创作的原声」优先在「收藏」标签页直接匹配；普通歌名先搜索，搜不到再查「收藏」标签页
      if (isOriginalSound(candidate)) {
        if (await switchTab(/^(收藏|我的收藏)$/)) {
          const favIdx = await findMatchingCardIndex(candidate);
          if (favIdx >= 0) return favIdx;
        }
        return -1;
      }
      if (await searchSong(candidate)) {
        const idx = await findMatchingCardIndex(candidate);
        if (idx >= 0) return idx;
      }
      if (await switchTab(/^(收藏|我的收藏)$/)) {
        const favIdx = await findMatchingCardIndex(candidate);
        if (favIdx >= 0) return favIdx;
      }
      return -1;
    };

    let matchedCardIndex = -1;
    if (music.mode === 'playlist_random') {
      const candidates = [...(music.playlist ?? [])].map(s => s.trim()).filter(Boolean);
      if (!candidates.length) {
        if (dialog) await closeDialog(dialog);
        return missing('指定曲库为空，请在配置中添加至少一首曲名。');
      }
      const shuffled = candidates.sort(() => Math.random() - 0.5);
      for (const candidate of shuffled.slice(0, 12)) {
        const idx = await matchCandidate(candidate);
        if (idx >= 0) {
          fallbackPrefix = '配乐库 · ';
          requiredCandidate = candidate;
          matchedCardIndex = idx;
          break;
        }
      }
      if (matchedCardIndex < 0) {
        if (dialog) await closeDialog(dialog);
        return missing(`指定曲库中的曲目（${shuffled.slice(0, 5).join('、')}）均未在抖音搜索或收藏曲库匹配到可用版本，已拒绝随机配热门榜。`);
      }
    } else if (music.mode === 'history_random') {
      if (!historyPool.length) {
        if (dialog) await closeDialog(dialog);
        return missing('未能读取到当前账号的历史作品配乐（请确认已登录创作者中心且存在历史作品，或改用「指定曲库随机」）。');
      }
      const shuffled = [...historyPool].sort(() => Math.random() - 0.5);
      for (const candidate of shuffled.slice(0, 8)) {
        const idx = await matchCandidate(candidate);
        if (idx >= 0) {
          fallbackPrefix = '历史配乐 · ';
          requiredCandidate = candidate;
          matchedCardIndex = idx;
          break;
        }
      }
      if (matchedCardIndex < 0) {
        if (dialog) await closeDialog(dialog);
        return missing(`历史作品配乐（${shuffled.slice(0, 5).join('、')}）在当前曲库中未搜到可挂载曲目，已拒绝随机配热门榜。`);
      }
    } else if (music.mode === 'hot_random') {
      await switchTab(/^(热门榜|热门|热歌榜|飙升榜|热门音乐)$/);
    } else if (music.mode === 'favorite_random') {
      await switchTab(/^(收藏|我的收藏)$/);
    } else if (music.mode === 'search' && music.keyword?.trim()) {
      if (!(await searchSong(music.keyword.trim()))) {
        if (dialog) await closeDialog(dialog);
        return missing('未找到音乐搜索输入框，无法按关键词自动配乐。');
      }
    }

    // 真实创作者中心音乐卡片（真实鼠标坐标点击 + 核验页面出现「修改音乐」）
    let cards = activeCards();
    let cardCount = await cards.count();
    if (cardCount === 0) {
      await page.waitForTimeout(600);
      cards = activeCards();
      cardCount = await cards.count();
    }
    if (cardCount === 0 && music.mode === 'favorite_random') {
      if (dialog) await closeDialog(dialog);
      return missing('当前账号「我的收藏」曲库为空，请在抖音收藏喜欢的音乐或改用「指定曲库随机」。');
    }
    if (cardCount > 0) {
      const pool = Math.min(cardCount, 12);
      const pickIdx = matchedCardIndex >= 0
        ? matchedCardIndex
        : (music.mode === 'hot_random' || music.mode === 'favorite_random')
          ? Math.floor(Math.random() * pool)
          : 0;
      const card = cards.nth(pickIdx);
      const songName = await card.locator('[class*="song-name-"]').first().innerText().catch(() => '');
      if (requiredCandidate && !titleMatchesCandidate(songName, requiredCandidate)) {
        if (dialog) await closeDialog(dialog);
        return missing(`搜索「${requiredCandidate}」返回的曲目「${normalized(songName)}」不匹配，已拒绝随机挂载。`);
      }
      await card.scrollIntoViewIfNeeded().catch(() => {});
      await card.hover().catch(() => {});
      await page.waitForTimeout(400);
      const useInCard = card.locator('button[class*="apply-btn-"], button:has-text("使用"), button:has-text("选用")').first();
      const box = await useInCard.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      } else {
        await card.click({ force: true, timeout: 5000 }).catch(() => {});
      }
      await page.waitForTimeout(900);
      await finishMediaDialog(page);
      if (isRealDouyin) {
        const applied = await page.getByText(/^修改音乐$/).first().isVisible().catch(() => false);
        if (!applied) {
          if (dialog) await closeDialog(dialog);
          return missing(`已点击曲目「${normalized(songName) || '未知'}」，但编辑页未确认挂载配乐。`);
        }
      }
      const title = normalized(songName).slice(0, 60);
      return title ? `已配乐 · ${fallbackPrefix}${title}` : '已自动配乐';
    }

    // 兼容通用/测试弹窗按钮列表
    const useButtons = scope.getByRole('button', { name: /^(使用|选用|选择此音乐|添加使用)$/ }).filter({ visible: true });
    let count = await useButtons.count();
    if (count === 0) {
      await page.waitForTimeout(500);
      count = await useButtons.count();
    }
    if (count === 0) {
      if (dialog) await closeDialog(dialog);
      return missing(music.mode === 'search'
        ? `未搜到与「${music.keyword}」匹配的可用配乐。`
        : '音乐列表中未找到可选配乐。');
    }
    const pool = Math.min(count, 10);
    const index = (music.mode === 'hot_random' || music.mode === 'favorite_random') ? Math.floor(Math.random() * pool) : 0;
    const chosen = useButtons.nth(index);
    const rawTitle = await chosen.evaluate(node => {
      const row = node.closest('[data-music-item], li, [role="listitem"], article, tr') ?? node.parentElement;
      const explicit = row?.querySelector('[data-music-title], strong, h4, h3')?.textContent?.trim();
      if (explicit) return explicit;
      return (row?.textContent ?? '').replace(/使用|选用|选择此音乐|添加使用/gu, '').trim();
    }).catch(() => '');
    await chosen.click();
    await page.waitForTimeout(200);
    await finishMediaDialog(page);
    const title = normalized(rawTitle).slice(0, 60);
    return title ? `已配乐 · ${title}` : '已自动配乐';
  }
}
