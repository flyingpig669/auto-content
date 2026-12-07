import { button, el, formatTime } from './workspace-ui.js';

export function mountMusicLibrary({ api, byId, message, action, onStatusChanged }) {
  const feedback = byId('music-feedback');
  const list = byId('music-list');
  const accountSelect = byId('music-account');
  const sourceFilter = byId('music-source-filter');
  const addForm = byId('music-add-form');
  const addInput = byId('music-add-input');
  const originalsWrap = byId('music-originals-wrap');
  const originalsList = byId('music-originals-list');

  let state = { tracks: [], originalSounds: [], enabledCount: 0, totalCount: 0, lastSyncedAt: null };

  function render() {
    if (byId('music-count-enabled')) byId('music-count-enabled').textContent = String(state.enabledCount ?? 0);
    if (byId('music-count-total')) byId('music-count-total').textContent = String(state.totalCount ?? 0);
    if (byId('music-count-original')) byId('music-count-original').textContent = String(state.originalSounds?.length ?? 0);
    if (byId('music-last-sync')) {
      byId('music-last-sync').textContent = state.lastSyncedAt
        ? formatTime(new Date(state.lastSyncedAt).toISOString())
        : '尚未加载';
    }
    if (originalsWrap && originalsList) {
      const orig = state.originalSounds ?? [];
      originalsWrap.hidden = !orig.length;
      originalsList.textContent = orig.length ? orig.join(' · ') : '';
    }

    if (!list) return;
    list.replaceChildren();
    const mode = sourceFilter?.value || 'all';
    const tracks = (state.tracks ?? []).filter(t => {
      if (mode === 'all') return true;
      if (mode === 'history') return t.source === 'history' || (t.tags ?? []).includes('历史作品');
      if (mode === 'favorite') return t.source === 'favorite' || (t.tags ?? []).includes('抖音收藏');
      if (mode === 'manual') return t.source === 'manual';
      return true;
    });
    if (!tracks.length) {
      const emptyMsg = mode === 'favorite'
        ? '当前还没有收藏配乐。点击上方「加载抖音收藏配乐」从抖音同步你在 App/网页收藏的音乐。'
        : mode === 'history'
          ? '当前还没有历史作品配乐。点击上方「加载历史作品配乐」同步。'
          : '配乐库为空。请点击上方「加载历史作品配乐」或「加载抖音收藏配乐」导入配乐。';
      list.append(el('p', emptyMsg, 'result-summary'));
      return;
    }

    const sourceLabel = t => {
      if (t.source === 'favorite') return '抖音收藏';
      if (t.source === 'history') return (t.tags ?? []).includes('抖音收藏') ? '历史 + 收藏' : '历史作品';
      return '手动添加';
    };

    for (const track of tracks) {
      const card = el('article', undefined, 'panel result-card');
      const row = el('div', undefined, 'music-row');
      const left = el('div', undefined, 'music-row-title');
      const statusBadge = el('span', track.enabled ? '已启用' : '已停用', 'tag-badge');
      statusBadge.dataset.tone = track.enabled ? 'ok' : 'warn';
      const sourceBadge = el('span', sourceLabel(track), 'tag-badge');
      sourceBadge.dataset.tone = 'info';
      left.append(statusBadge, sourceBadge, el('strong', track.title));

      const actions = el('div', undefined, 'actions');
      actions.append(
        button(track.enabled ? '停用' : '启用', () => action(actions, feedback, async () => {
          state = await api('/api/music/toggle', { id: track.id, enabled: !track.enabled });
          render();
          onStatusChanged?.();
          return { message: `已${track.enabled ? '停用' : '启用'}「${track.title}」。` };
        }), track.enabled ? 'secondary' : 'primary'),
        button('移除', () => action(actions, feedback, async () => {
          state = await api('/api/music/remove', { id: track.id });
          render();
          onStatusChanged?.();
          return { message: `已从配乐库移除「${track.title}」。` };
        }), 'quiet'),
      );
      row.append(left, actions);
      card.append(row);
      list.append(card);
    }
  }

  async function load() {
    try {
      state = await api('/api/music');
      render();
    } catch (error) {
      message(feedback, error.message, true);
    }
  }

  sourceFilter?.addEventListener('change', render);

  byId('music-sync-fav-btn')?.addEventListener('click', () => action(byId('music-sync-panel'), feedback, async () => {
    const account = accountSelect?.value;
    if (!account) throw new Error('请先在设置中绑定抖音账号。');
    message(feedback, '正在连接抖音创作者中心读取「我的收藏」配乐（约 8 秒）…');
    const res = await api('/api/music/sync-favorites', { account });
    state = res;
    if (sourceFilter && res.favoriteCount > 0) sourceFilter.value = 'favorite';
    render();
    onStatusChanged?.();
    return {
      message: res.favoriteCount > 0
        ? `收藏配乐同步完成：新增 ${res.added} 首，当前收藏曲目共 ${res.favoriteCount} 首。`
        : '同步完成：当前抖音账号「我的收藏」曲库为空（可在抖音 App 收藏喜欢的音乐后再点此加载）。',
    };
  }));

  byId('music-sync-btn')?.addEventListener('click', () => action(byId('music-sync-panel'), feedback, async () => {
    const account = accountSelect?.value;
    if (!account) throw new Error('请先在设置中绑定抖音账号。');
    message(feedback, '正在连接抖音创作者中心读取历史作品配乐（约 5 秒）…');
    const res = await api('/api/music/sync', { account });
    state = res;
    render();
    onStatusChanged?.();
    return {
      message: `同步完成：新增 ${res.added} 首可检索历史配乐（当前共 ${res.totalCount} 首，已启用 ${res.enabledCount} 首）。`,
    };
  }));

  byId('music-apply-btn')?.addEventListener('click', () => action(byId('music-sync-panel'), feedback, async () => {
    const res = await api('/api/music/apply-to-automation', {});
    onStatusChanged?.();
    return {
      message: `已将 ${res.appliedCount} 首已启用配乐同步到全自动与发布默认歌单（指定曲库随机模式）。`,
    };
  }));

  byId('music-clear-btn')?.addEventListener('click', () => {
    if (!state.tracks?.length) {
      message(feedback, '配乐库已经是空的。');
      return;
    }
    if (!window.confirm(`确定清空配乐库中的全部 ${state.tracks.length} 首曲目吗？`)) return;
    void action(byId('music-sync-panel'), feedback, async () => {
      state = await api('/api/music/clear', {});
      render();
      onStatusChanged?.();
      return { message: '已清空配乐库。' };
    });
  });

  addForm?.addEventListener('submit', event => {
    event.preventDefault();
    const titles = (addInput?.value ?? '').split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
    if (!titles.length) {
      message(feedback, '请输入至少一首歌名。', true);
      return;
    }
    void action(addForm, feedback, async () => {
      const res = await api('/api/music/add', { titles });
      state = res;
      if (addInput) addInput.value = '';
      render();
      onStatusChanged?.();
      return { message: `已添加 ${res.added} 首曲目到配乐库。` };
    });
  });

  return { load };
}
