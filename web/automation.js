import { chromeBridge } from './chrome-x.js';
import { button, el, externalLink, formatTime } from './workspace-ui.js';

const douyinHosts = ['douyin.com', 'creator.douyin.com'];

const runStatusLabels = {
  completed: '已完成',
  partial: '部分成功',
  failed: '执行失败',
};
const itemStatusLabels = {
  published: '已自动提交',
  scheduled: '已定时排期',
  queued: '已加入本机排期',
  skipped: '已跳过',
  failed: '失败',
};

const sortLabels = { hot: '样本热度', latest: '最新发布', top: 'X 热门顺序' };
const langLabels = { '': '全部语言', zh: '中文', en: '英文', ja: '日语' };
const mediaLabels = { '': '', images: '仅图片', videos: '仅视频', media: '图片或视频', links: '含外链' };

export function mountAutomation({ api, byId, message, action, onStatusChanged, queue: publishQueue }) {
  const form = byId('automation-form');
  const feedback = byId('automation-feedback');
  const runsList = byId('automation-runs');
  const runButton = byId('automation-run');
  const pipelineSteps = byId('auto-pipeline-steps');
  const sourceField = byId('auto-source');
  const searchGroup = byId('auto-search-group');
  const musicMode = byId('auto-music-mode');
  const musicKeywordGroup = byId('auto-music-keyword-group');
  const musicPlaylistGroup = byId('auto-music-playlist-group');
  const dispatchMode = byId('auto-dispatch-mode');
  const staggerGroup = byId('auto-stagger-group');

  const stageOrder = ['search', 'capture', 'compose', 'publish'];
  function setPipelineStage(activeStage, failed = false) {
    if (!pipelineSteps) return;
    const idx = stageOrder.indexOf(activeStage);
    for (const li of pipelineSteps.querySelectorAll('li[data-step]')) {
      const i = stageOrder.indexOf(li.dataset.step);
      if (activeStage === 'idle') li.dataset.state = '';
      else if (activeStage === 'done') li.dataset.state = failed ? (i === stageOrder.length - 1 ? 'error' : 'done') : 'done';
      else if (i < idx) li.dataset.state = 'done';
      else if (i === idx) li.dataset.state = failed ? 'error' : 'active';
      else li.dataset.state = '';
    }
  }

  let latestStatus = null;
  let latestProfile = null;
  let pluginRunning = false;

  let liveLibraryPlaylist = [];
  async function refreshMusicLibSummary() {
    const label = byId('auto-music-lib-summary');
    try {
      const data = await api('/api/music/enabled');
      liveLibraryPlaylist = data.enabledTitles ?? [];
      if (label) {
        label.textContent = liveLibraryPlaylist.length
          ? `当前直连「2. 配乐管理」：共 ${liveLibraryPlaylist.length} 首已启用曲目（${liveLibraryPlaylist.slice(0, 4).join('、')}${liveLibraryPlaylist.length > 4 ? '…' : ''}）`
          : '「2. 配乐管理」暂无已启用曲目，请先去加载历史或收藏配乐。';
      }
    } catch {
      if (label) label.textContent = '读取配乐库状态失败。';
    }
  }
  byId('auto-open-music-lib')?.addEventListener('click', () => { location.hash = 'music'; });

  function syncVisibility() {
    searchGroup.hidden = sourceField.value !== 'search_and_archive';
    musicKeywordGroup.hidden = musicMode.value !== 'search';
    if (musicPlaylistGroup) {
      musicPlaylistGroup.hidden = musicMode.value !== 'playlist_random';
      if (!musicPlaylistGroup.hidden) void refreshMusicLibSummary();
    }
    staggerGroup.hidden = dispatchMode.value !== 'staggered';
  }
  sourceField.addEventListener('change', syncVisibility);
  musicMode.addEventListener('change', syncVisibility);
  dispatchMode.addEventListener('change', syncVisibility);

  async function refreshXStatus(profile) {
    const badge = byId('auto-x-status');
    if (!badge || !profile) return;
    try {
      if (profile.browserMode === 'normal') {
        const res = await chromeBridge('status');
        badge.dataset.state = res.connected ? 'ready' : 'idle';
        badge.textContent = res.connected ? `常用 Chrome · ${res.handle ? '@' + res.handle : '已连接'}` : '常用 Chrome 未登录';
      } else {
        const res = await api('/api/trends/session', { verify: false });
        badge.dataset.state = res.state === 'connected' ? 'ready' : 'idle';
        badge.textContent = res.state === 'connected' ? `专用 Chrome · ${res.handle ? '@' + res.handle : '已登录'}` : '专用 Chrome 未检查';
      }
    } catch {
      badge.dataset.state = 'idle';
      badge.textContent = profile.browserMode === 'normal' ? '插件未连接' : '专用 Chrome 未就绪';
    }
  }

  function renderSearchSummary(profile) {
    latestProfile = profile;
    const kwNode = byId('auto-search-keywords');
    const metaNode = byId('auto-search-meta');
    if (!kwNode || !metaNode) return;
    if (!profile?.keywords?.length) {
      kwNode.textContent = '尚未在「X 内容搜索」页保存关键词，请点击右上角「前往修改搜索条件」配置。';
      metaNode.textContent = '';
    } else {
      kwNode.textContent = `关键词（${profile.keywords.length} 个）：${profile.keywords.join(' / ')}`;
      const adv = [
        profile.browserMode === 'normal' ? '常用 Chrome（插件）' : '专用 Chrome',
        `最近 ${profile.hours} 小时`,
        sortLabels[profile.sort] || profile.sort,
        langLabels[profile.language ?? ''] || profile.language,
        `最低互动 ${profile.minEngagement ?? 0}`,
        `并发 ${profile.concurrency ?? 2} 标签页`,
        profile.excludeKeywords?.length ? `排除词 ${profile.excludeKeywords.length} 个` : '',
        profile.fromAccount ? `发帖 @${profile.fromAccount}` : '',
        profile.toAccount ? `接收 @${profile.toAccount}` : '',
        profile.minLikes ? `赞>=${profile.minLikes}` : '',
        profile.minReposts ? `转>=${profile.minReposts}` : '',
        profile.minReplies ? `评>=${profile.minReplies}` : '',
        mediaLabels[profile.media ?? ''] || '',
        profile.excludeReplies ? '排除回复' : '',
        profile.excludeReposts ? '排除转发' : '',
        profile.excludeLinks ? '排除外链' : '',
      ].filter(Boolean);
      metaNode.textContent = adv.join(' · ');
    }
    if (sourceField.value === 'search_and_archive') void refreshXStatus(profile);
  }

  function fill(data) {
    latestStatus = data;
    const rule = data.rule ?? {};
    const profile = data.searchProfile ?? rule.searchProfile ?? {
      browserMode: rule.xBrowser ?? 'normal',
      keywords: rule.searchTerms ?? [],
      hours: rule.searchHours ?? 24,
      sort: 'hot',
      minEngagement: rule.minEngagement ?? 0,
      language: '',
      concurrency: 2,
      limit: 50,
    };
    byId('auto-state').textContent = (data.running || pluginRunning) ? '流水线运行中' : rule.enabled ? '定时自动已开启' : '待命（手动触发）';
    byId('auto-published-count').textContent = String(data.totalPublishedCount ?? 0);
    byId('auto-next-run').textContent = data.nextRunAtBeijing || (rule.enabled ? '即将执行' : '未开启定时');

    const account = byId('auto-account');
    if (rule.account && [...account.options].some(opt => opt.value === rule.account)) {
      account.value = rule.account;
    }
    byId('auto-enabled').checked = Boolean(rule.enabled);
    byId('auto-interval').value = String(rule.intervalMinutes ?? 60);
    sourceField.value = rule.source ?? 'archives';
    byId('auto-tag-filter').value = rule.tagFilter ?? '';

    byId('auto-bilingual-mode').value = rule.bilingual?.imageMode ?? 'auto';
    byId('auto-bilingual-max').value = String(rule.bilingual?.maxTotalImages ?? 9);

    byId('auto-title-prefix').value = rule.template?.titlePrefix ?? '';
    byId('auto-title-suffix').value = rule.template?.titleSuffix ?? '';
    byId('auto-body-template').value = rule.template?.bodyTemplate ?? '{{text}}';
    byId('auto-topics-enable').checked = rule.template?.autoTopics !== false;
    byId('auto-extra-topics').value = (rule.template?.extraTopics ?? []).join('\n');

    musicMode.value = rule.music?.mode ?? 'history_random';
    byId('auto-music-keyword').value = rule.music?.keyword ?? '';
    if (byId('auto-music-playlist')) byId('auto-music-playlist').value = (rule.music?.playlist ?? []).join('\n');
    byId('auto-music-missing').value = rule.music?.onMissing ?? 'skip';

    byId('auto-visibility').value = rule.visibility ?? 'private';
    dispatchMode.value = rule.dispatchMode ?? 'staggered';
    byId('auto-stagger-minutes').value = String(rule.staggerMinutes ?? 30);
    byId('auto-max-per-run').value = String(rule.maxPerRun ?? 3);

    syncVisibility();
    void refreshMusicLibSummary();
    renderSearchSummary(profile);
    renderRuns(data.runs ?? []);
  }

  function renderRuns(runs) {
    runsList.replaceChildren();
    if (!runs.length) {
      runsList.append(el('p', '还没有全自动执行记录。保存配置后可点击「立即运行一次」。', 'result-summary'));
      return;
    }
    for (const run of runs) {
      const card = el('article', undefined, 'panel result-card');
      const head = el('header');
      const title = `${run.trigger === 'schedule' ? '定时触发' : '手动触发'} · ${formatTime(new Date(run.startedAt).toISOString())}`;
      const badge = el('span', runStatusLabels[run.status] ?? run.status, 'status');
      if (run.status === 'completed') badge.dataset.state = 'ready';
      head.append(el('strong', title), badge);
      card.append(head, el('p', run.summary));
      for (const item of run.items ?? []) {
        const box = el('div', undefined, 'run-item');
        const rowHead = el('div', undefined, 'run-item-head');
        const stateTag = el('span', itemStatusLabels[item.status] ?? item.status, 'tag-badge');
        stateTag.dataset.tone = ['published', 'scheduled', 'queued'].includes(item.status)
          ? 'ok'
          : item.status === 'failed' ? 'warn' : 'info';
        rowHead.append(stateTag, el('strong', item.title || item.archiveId));
        if (item.imageCount) rowHead.append(el('span', `${item.imageCount} 张图`, 'tag-badge'));
        if (item.musicLabel) {
          const mTag = el('span', item.musicLabel, 'tag-badge');
          mTag.dataset.tone = 'info';
          rowHead.append(mTag);
        }
        box.append(rowHead);
        if (item.message) {
          box.append(el('p', item.message, item.status === 'failed' ? 'run-item-error' : 'meta'));
        }
        const rowActions = el('div', undefined, 'actions');
        const attachLink = url => {
          const link = externalLink('查看抖音作品', url, douyinHosts);
          if (link) rowActions.append(link);
        };
        if (item.workUrl) {
          attachLink(item.workUrl);
        } else if (item.submissionId) {
          const refreshBtn = button('回查作品链接', async () => {
            refreshBtn.disabled = true;
            try {
              const job = await api('/api/douyin/job', { submissionId: item.submissionId, refresh: true });
              const url = job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : '');
              if (url) {
                refreshBtn.remove();
                attachLink(url);
              } else {
                message(feedback, job.message || `当前状态：${job.state}，平台暂未生成作品链接，请稍后再试。`);
              }
            } catch (error) {
              message(feedback, error.message, true);
            } finally {
              refreshBtn.disabled = false;
            }
          });
          rowActions.append(refreshBtn);
        }
        if (item.status === 'failed' && item.archiveId && !item.submissionId) {
          const retryBtn = button('重试发布此条', async () => {
            retryBtn.disabled = true;
            try {
              if (publishQueue) {
                const res = await publishQueue.enqueue({ kind: 'archive_publish', archiveId: item.archiveId });
                message(feedback, `已将素材 ${item.archiveId} 加入发布队列（活跃 ${res.queue?.counts?.active ?? 1} 项），请在右下角或「发布队列」查看进度。`);
                return;
              }
              message(feedback, `正在重试发布素材 ${item.archiveId}…`);
              const job = await api(`/api/trends/archives/${item.archiveId}/auto-publish`, {});
              const ok = ['published', 'reviewing', 'scheduled', 'queued', 'submitted'].includes(job.state);
              message(feedback, ok ? `重试成功：${job.title}${job.musicLabel ? ' · ' + job.musicLabel : ''}` : (job.message || `任务状态：${job.state}`), !ok);
              await load();
              onStatusChanged?.();
            } catch (error) {
              message(feedback, error.message, true);
            } finally {
              retryBtn.disabled = false;
            }
          }, 'secondary');
          rowActions.append(retryBtn);
        }
        if (rowActions.childElementCount) box.append(rowActions);
        card.append(box);
      }
      runsList.append(card);
    }
  }

  function collectRule() {
    const extraTopics = byId('auto-extra-topics').value
      .split(/[\n,，]+/u).map(topic => topic.trim().replace(/^#/u, '')).filter(Boolean);
    const playlist = liveLibraryPlaylist.length ? liveLibraryPlaylist : (latestStatus?.rule?.music?.playlist ?? []);
    const music = {
      mode: musicMode.value,
      onMissing: byId('auto-music-missing').value,
      ...(musicMode.value === 'search' ? { keyword: byId('auto-music-keyword').value.trim() } : {}),
      ...(musicMode.value === 'playlist_random' ? { playlist } : {}),
    };
    const profile = latestProfile ?? latestStatus?.searchProfile ?? undefined;
    return {
      account: byId('auto-account').value,
      enabled: byId('auto-enabled').checked,
      intervalMinutes: Number(byId('auto-interval').value) || 60,
      source: sourceField.value,
      xBrowser: profile?.browserMode ?? 'normal',
      searchTerms: profile?.keywords ?? [],
      searchHours: profile?.hours ?? 24,
      minEngagement: profile?.minEngagement ?? 0,
      ...(profile ? { searchProfile: profile } : {}),
      tagFilter: byId('auto-tag-filter').value.trim(),
      bilingual: {
        imageMode: byId('auto-bilingual-mode').value,
        maxTotalImages: Math.max(1, Math.min(30, Number(byId('auto-bilingual-max').value) || 9)),
      },
      template: {
        titlePrefix: byId('auto-title-prefix').value,
        titleSuffix: byId('auto-title-suffix').value,
        bodyTemplate: byId('auto-body-template').value,
        autoTopics: byId('auto-topics-enable').checked,
        extraTopics,
      },
      music,
      visibility: byId('auto-visibility').value,
      dispatchMode: dispatchMode.value,
      staggerMinutes: Math.max(1, Number(byId('auto-stagger-minutes').value) || 30),
      maxPerRun: Math.max(1, Math.min(20, Number(byId('auto-max-per-run').value) || 3)),
    };
  }

  async function load() {
    try {
      const data = await api('/api/automation/status');
      fill(data);
    } catch (error) {
      message(feedback, error.message, true);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void action(form, feedback, async () => {
      const saved = await api('/api/automation/config', collectRule());
      fill(saved);
      return { message: '全自动配置已保存。' };
    });
  });

  async function ensureChineseTranslation(archived) {
    if (archived.translation?.text) return;
    const text = (archived.text || '').trim();
    if (!text) return;
    try {
      const res = await api('/api/trends/translate-text', { text, language: archived.language || '' });
      if (res?.text) {
        await api(`/api/trends/archives/${archived.id}/translation-auto`, {
          kind: res.provider === 'chinese' ? 'chinese' : 'machine',
          text: res.text,
        });
      }
    } catch {
      // 由后端发布管线的自动翻译中间件兜底
    }
  }

  async function captureViaChromePlugin(rule) {
    const profile = rule.searchProfile ?? latestProfile;
    if (!profile?.keywords?.length) throw new Error('请先在「X 内容搜索」页保存至少一个搜索关键词。');
    const searchInput = {
      keywords: profile.keywords,
      hours: profile.hours ?? 24,
      sort: profile.sort ?? 'hot',
      minEngagement: profile.minEngagement ?? 0,
      limit: 50,
      concurrency: profile.concurrency ?? 2,
      ...(profile.language ? { language: profile.language } : {}),
      excludeKeywords: profile.excludeKeywords ?? [],
      ...(profile.fromAccount ? { fromAccount: profile.fromAccount } : {}),
      ...(profile.toAccount ? { toAccount: profile.toAccount } : {}),
      ...(profile.minLikes !== undefined ? { minLikes: profile.minLikes } : {}),
      ...(profile.minReposts !== undefined ? { minReposts: profile.minReposts } : {}),
      ...(profile.minReplies !== undefined ? { minReplies: profile.minReplies } : {}),
      ...(profile.media ? { media: profile.media } : {}),
      excludeReplies: Boolean(profile.excludeReplies),
      excludeReposts: Boolean(profile.excludeReposts),
      excludeLinks: Boolean(profile.excludeLinks),
    };
    message(feedback, '正在通过常用 Chrome 插件完整搜索 X 关键词…');
    setPipelineStage('search');
    const { tabs = [] } = await chromeBridge('search-tabs');
    if (!tabs.length) throw new Error('请先在常用 Chrome 打开已登录的 X 标签页，并点击工具栏「内容助手」扩展图标授权。');
    const plan = await api('/api/trends/chrome-plan', searchInput);
    const batches = [];
    let cursor = 0;
    const workerLimit = Math.min(profile.concurrency ?? 2, plan.queries.length, tabs.length);
    const workers = tabs.slice(0, Math.max(1, workerLimit)).map(async tab => {
      while (cursor < plan.queries.length) {
        const query = plan.queries[cursor++];
        let found = await chromeBridge('search', { tabId: tab.id, url: query.url });
        if (!found.rows?.length && query.retryUrl && query.retryUrl !== query.url) {
          found = await chromeBridge('search', { tabId: tab.id, url: query.retryUrl });
        }
        batches.push({ keyword: query.keyword, rows: found.rows ?? [] });
      }
    });
    await Promise.all(workers);
    const ranked = await api('/api/trends/chrome-results', { input: searchInput, asOf: plan.asOf, batches });
    const allResults = ranked.results ?? [];

    // 先对比已发布记录与已有素材库，再决定需要双语截图的新帖
    const [statusData, existingArchives] = await Promise.all([
      api('/api/automation/status'),
      api('/api/trends/archives'),
    ]);
    const publishedSet = new Set(statusData.publishedIds ?? []);
    // 仅跳过已有中文截图或原文就是中文的素材；缺中文图的旧非中文帖允许自动重新补抓
    const isArchiveReady = item => (item.translated?.length ?? 0) > 0 || item.translation === 'chinese';
    const archivedReadySet = new Set((existingArchives ?? []).filter(isArchiveReady).map(item => item.id));
    const freshPosts = allResults.filter(post => !publishedSet.has(post.id));
    const toCapture = freshPosts.filter(post => !archivedReadySet.has(post.id)).slice(0, rule.maxPerRun);

    message(feedback, `搜到 ${allResults.length} 条帖子，去重后待处理 ${freshPosts.length} 条，需新双语截图 ${toCapture.length} 条…`);
    setPipelineStage('capture');
    let capturedCount = 0;
    for (const post of toCapture) {
      message(feedback, `正在通过插件双语截图归档（${++capturedCount}/${toCapture.length}）：@${post.author}`);
      try {
        let shot = await chromeBridge('capture', { url: post.url });
        const lang = (shot.language || '').toLowerCase();
        if (!shot.translated?.length && shot.text?.trim() && !lang.startsWith('zh')) {
          try {
            message(feedback, `正在自动翻译并生成中文截图（${capturedCount}/${toCapture.length}）：@${post.author}`);
            const zh = await api('/api/trends/translate-text', { text: shot.text, language: shot.language || '' });
            if (zh?.text && zh.provider !== 'chinese') {
              shot = { ...shot, translatedText: zh.text };
              try {
                const zhShot = await chromeBridge('capture-translated', { url: post.url, translatedText: zh.text });
                if (zhShot?.translated?.length) shot = { ...shot, translated: zhShot.translated };
              } catch (err) {
                if (String(err?.message || '').includes('未知的扩展请求')) {
                  message(feedback, '提示：请在 chrome://extensions 重新加载「内容助手」扩展以启用自动中文截图。', true);
                }
              }
            }
          } catch { /* 保持原版截图 */ }
        }
        const archived = await api('/api/trends/archives/import', { url: post.url, ...shot });
        await api(`/api/trends/archives/${archived.id}/matches`, {
          keywords: profile.keywords,
          snippet: post.snippet ?? '',
          searchKeywords: post.searchKeywords ?? [],
        });
        await ensureChineseTranslation(archived);
      } catch {
        // 单条截图失败不阻断其它帖子
      }
    }
  }

  async function executePipeline(rule) {
    if (pluginRunning) return null;
    pluginRunning = true;
    try {
      const usePlugin = rule.source === 'search_and_archive' && (rule.xBrowser ?? 'normal') === 'normal';
      if (usePlugin) {
        await captureViaChromePlugin(rule);
      } else {
        setPipelineStage(rule.source === 'search_and_archive' ? 'search' : 'compose');
      }
      setPipelineStage('compose');
      message(feedback, '正在生成双语图文、自动配乐并提交…');
      if (publishQueue) window.setTimeout(() => { void publishQueue.refresh(); }, 300);
      const result = await api('/api/automation/run', usePlugin ? { skipSearch: true } : {});
      if (result.status) fill(result.status);
      setPipelineStage('done', result?.run?.status === 'failed');
      publishQueue?.refresh();
      onStatusChanged?.();
      return result;
    } catch (error) {
      setPipelineStage('publish', true);
      throw error;
    } finally {
      pluginRunning = false;
    }
  }

  runButton.addEventListener('click', () => {
    void action(form, feedback, async () => {
      const rule = collectRule();
      message(feedback, '正在保存配置…');
      await api('/api/automation/config', rule);
      const result = await executePipeline(rule);
      return {
        message: result?.run?.summary || '全自动流水线执行完成。',
        error: result?.run?.status === 'failed',
      };
    });
  });

  // 常用 Chrome 插件模式下，只要工作台页面保持打开，到点自动执行「插件抓取 + 发布」完整流水线
  setInterval(() => {
    const status = latestStatus;
    const rule = status?.rule;
    if (!rule?.enabled || !rule.account || pluginRunning || status?.running) return;
    if (rule.source !== 'search_and_archive' || (rule.xBrowser ?? 'normal') !== 'normal') return;
    if (status.nextRunAt && Date.now() < status.nextRunAt) return;
    void executePipeline(rule).catch(error => {
      message(feedback, `定时全自动执行失败：${error.message}`, true);
    });
  }, 30_000);

  syncVisibility();
  return { load };
}
