import { createPublicationBatch, douyinHosts, isPublicationPending, manualReviewButton, manualReviewDetails, publicationDisplayState, publicationLookupResult, publicationScheduleTime, publicationStatusBadge, publicationStates } from './publishing-ui.js';
import { button, el, externalLink, formatTime, resultCard } from './workspace-ui.js';
import { publicationControls } from './wechat.js';

const kindLabels = {
  archive_publish: '素材一键发布',
  direct_publish: '草稿直发',
  automation_run: '全自动流水线',
  douyin_comment_reply: '抖音评论回复',
  wechat_draft: '公众号草稿',
  wechat_publish: '公众号发表',
  wechat_browser_draft: '公众号网页草稿',
  wechat_browser_publish: '公众号网页发表',
};
const statusLabels = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
};
const recoveryHints = {
  caption: '抖音文案超过编辑器限制。退回待发后用 AI 润色压缩，或手动缩短再入队。',
  music: '指定配乐不可用。退回待发后换一首配乐，或选择不配乐。',
  schedule: '排期时间已过。退回待发后重新设置未来的发布时间。',
};

function formatDuration(start, end) {
  if (!start) return '';
  const ms = Math.max(0, (end ?? Date.now()) - start);
  const sec = (ms / 1000).toFixed(ms < 10_000 ? 1 : 0);
  return `${sec}s`;
}

export function mountQueue({ api, byId, message, action, onStatusChanged }, { onReturnToStaging } = {}) {
  const list = byId('queue-list');
  const feedback = byId('queue-feedback');
  const verificationBanner = byId('queue-verification');
  const pauseButton = byId('queue-pause');
  const retrySelect = byId('queue-max-retries');
  const dock = byId('queue-dock');
  const dockDot = byId('queue-dock-dot');
  const dockHeading = byId('queue-dock-heading');
  const dockTask = byId('queue-dock-task');
  const dockBar = byId('queue-dock-bar');
  const dockMeta = byId('queue-dock-meta');
  const ribbonText = byId('ribbon-queue');
  const ribbonDot = byId('ribbon-queue-dot');

  let snapshot = { items: [], counts: { total: 0, active: 0, queued: 0, running: 0, completed: 0, failed: 0 } };
  let pollTimer = null;
  let lastActiveCount = 0;
  let dismissedTaskId = null;

  const lookupResults = new Map();
  const individualLookups = new Set();
  const batch = createPublicationBatch({
    api, action, message, onChange:renderList,
    onResults({ results, queue }) {
      for (const { submissionId, job, error } of results) {
        lookupResults.set(submissionId, publicationLookupResult(job ?? { refreshError:error }));
      }
      applySnapshot(queue);
      onStatusChanged?.();
    },
  });
  list.before(batch.toolbar);

  function isDouyinPublish(item) {
    return ['direct_publish', 'archive_publish', 'automation_run'].includes(item.kind);
  }

  function canSelectForLookup(item) {
    return Boolean(isDouyinPublish(item) && item.submissionId && isPublicationPending(item.publication) &&
      !['queued', 'running'].includes(item.status) && !individualLookups.has(item.submissionId));
  }

  byId('queue-dock-open')?.addEventListener('click', () => {
    location.hash = 'publish-queue';
  });
  byId('queue-dock-close')?.addEventListener('click', () => {
    const primary = snapshot.items[0];
    dismissedTaskId = primary?.id ?? 'dismissed';
    if (dock) dock.hidden = true;
  });

  function renderRibbonAndDock() {
    const { counts, items } = snapshot;
    const verification = items.find(item => item.verificationMessage);
    if (verificationBanner) {
      verificationBanner.hidden = !verification;
      const currentTask = verification ? `${verification.id}:${verification.verificationMessage}` : '';
      if (verificationBanner.dataset.task !== currentTask) {
        verificationBanner.dataset.task = currentTask;
        verificationBanner.replaceChildren();
        if (verification) {
          verificationBanner.append(el('strong', '发布已暂停 · 等待人工验证'));
          const account = verification.verificationAccount || verification.account;
          verificationBanner.append(el('div', account ? `账号 ${account} · ${verification.verificationMessage}` : verification.verificationMessage));
          const link = el('a', '查看发布队列');
          link.href = '#publish-queue';
          verificationBanner.append(link);
        }
      }
    }
    if (ribbonText && ribbonDot) {
      if (snapshot.config?.paused) {
        ribbonDot.dataset.state = 'active';
        ribbonText.textContent = '全部暂停';
      } else if (counts.active > 0) {
        ribbonDot.dataset.state = 'active';
        ribbonText.textContent = counts.queued > 0
          ? `${counts.running} 运行 / ${counts.queued} 排队`
          : `${counts.running} 运行中`;
      } else if (counts.failed > 0) {
        ribbonDot.dataset.state = 'error';
        ribbonText.textContent = `空闲 · ${counts.failed} 失败`;
      } else {
        ribbonDot.dataset.state = 'ready';
        ribbonText.textContent = counts.completed > 0 ? `空闲 · ${counts.completed} 完成` : '空闲';
      }
    }
    if (byId('queue-count-running')) byId('queue-count-running').textContent = String(counts.running);
    if (byId('queue-count-queued')) byId('queue-count-queued').textContent = String(counts.queued);
    if (byId('queue-count-completed')) byId('queue-count-completed').textContent = String(counts.completed);
    if (byId('queue-count-failed')) byId('queue-count-failed').textContent = String(counts.failed);

    const onQueueScreen = ['#publish', '#queue', '#publish-queue'].includes(location.hash);
    if (!dock) return;
    if (onQueueScreen) {
      dock.hidden = true;
      return;
    }
    const active = items.find(i => i.status === 'running') ?? items.find(i => i.status === 'queued');
    const recent = !active && items[0] && items[0].finishedAt && (Date.now() - items[0].finishedAt < 20_000)
      ? items[0]
      : null;
    const focus = active ?? recent;
    if (!focus || (!active && dismissedTaskId === focus.id)) {
      dock.hidden = true;
      return;
    }
    dock.hidden = false;
    dockDot.dataset.state = focus.status === 'running' || focus.status === 'queued'
      ? 'active'
      : focus.status === 'completed' ? 'ready' : 'error';
    dockHeading.textContent = focus.status === 'running'
      ? `正在发布${counts.queued ? `（另有 ${counts.queued} 条排队）` : ''}`
      : focus.status === 'queued'
        ? `排队等待中（共 ${counts.queued} 条）`
        : focus.status === 'completed'
          ? '发布任务已完成'
          : '发布任务失败';
    dockTask.textContent = focus.title;
    dockBar.style.width = `${focus.progress ?? 0}%`;
    dockBar.dataset.state = focus.status;
    const parts = [
      focus.stage,
      focus.imageSummary || '',
      focus.musicLabel || '',
      focus.startedAt ? `耗时 ${formatDuration(focus.startedAt, focus.finishedAt)}` : '',
      focus.error || focus.message || '',
    ].filter(Boolean);
    dockMeta.textContent = parts.join(' · ');
  }

  function renderList() {
    if (!list) return;
    list.replaceChildren();
    batch.sync(snapshot.items.filter(canSelectForLookup).map(item => item.submissionId));
    if (!snapshot.items.length) {
      list.append(el('p', '当前队列为空。在「1.1 原创 Blog」点「一键发布」或在上方待发配置台推送入队后，任务会立即出现在这里并实时更新进度。', 'result-summary'));
      return;
    }
    for (const item of snapshot.items) {
      const card = resultCard();
      const head = el('header');
      const left = el('div', undefined, 'badge-row');
      const held = item.paused || snapshot.config?.paused;
      const outcome = item.publication && !['queued', 'running'].includes(item.status) ? publicationDisplayState(item.publication) : null;
      const status = item.requiresReview ? '待人工核对'
        : item.waitingForResume || (held && item.status === 'queued') ? '已暂停'
          : held && item.status === 'running' ? '暂停已请求'
            : statusLabels[item.status] ?? item.status;
      const statusBadge = outcome ? publicationStatusBadge(outcome) : el('span', status, 'tag-badge');
      if (!outcome) statusBadge.dataset.tone = item.status === 'completed'
        ? 'ok'
        : item.status === 'failed' || item.status === 'cancelled'
          ? 'warn'
          : 'info';
      const kindBadge = el('span', kindLabels[item.kind] ?? item.kind, 'tag-badge');
      left.append(statusBadge, kindBadge);
      if (item.account) left.append(el('span', `账号 ${item.account}`, 'tag-badge'));
      if (item.imageSummary) {
        const imgTag = el('span', item.imageSummary, 'tag-badge');
        imgTag.dataset.tone = 'info';
        left.append(imgTag);
      }
      if (item.maxAttempts > 1 && item.attempts > 0) {
        const tryTag = el('span', `尝试 ${item.attempts}/${item.maxAttempts}`, 'tag-badge');
        tryTag.dataset.tone = item.attempts > 1 ? 'warn' : 'info';
        left.append(tryTag);
      }
      head.append(left, el('span', formatTime(new Date(item.createdAt).toISOString()), 'meta'));
      card.append(head);

      card.append(el('strong', item.title));
      if (outcome === 'scheduled') card.append(publicationScheduleTime(item.publication.scheduledAtBeijing));

      const track = el('div', undefined, 'progress-track');
      const fill = el('div', undefined, 'progress-fill');
      fill.style.width = `${item.progress ?? 0}%`;
      fill.dataset.state = item.status;
      track.append(fill);
      card.append(track);

      const detailParts = [
        item.verificationMessage || item.stage,
        item.startedAt ? `耗时 ${formatDuration(item.startedAt, item.finishedAt)}` : '',
        item.musicLabel || '',
      ].filter(Boolean);
      card.append(el('p', detailParts.join(' · '), 'meta'));

      const endedWithoutSuccess = ['failed', 'cancelled'].includes(item.status) && !item.requiresReview;
      if (item.failureAction && item.error) {
        card.append(el('p', item.error.split('\n', 1)[0], 'run-item-error'));
        if (recoveryHints[item.failureAction]) card.append(el('p', recoveryHints[item.failureAction], 'meta'));
      } else if (outcome && item.publication.message) {
        card.append(el('p', item.publication.message, ['unknown','receipt_pending'].includes(outcome) ? 'run-item-error' : 'meta'));
      } else if (!outcome && item.error) {
        card.append(el('p', item.error, 'run-item-error'));
      } else if (!outcome && item.message) {
        card.append(el('p', item.message, 'meta'));
      }

      const reviewDetails = manualReviewDetails(item.publication?.manualReview);
      if (reviewDetails) card.append(el('p', reviewDetails, 'meta'));

      const actions = el('div', undefined, 'actions');
      const rowFeedback = el('p', '', 'feedback');
      rowFeedback.setAttribute('role', 'status');
      if (item.kind === 'wechat_browser_draft' || item.kind === 'wechat_browser_publish') {
        const work = item.workUrl && externalLink('查看公众号作品', item.workUrl, ['mp.weixin.qq.com']);
        if (work) actions.append(work);
        actions.append(button('打开公众号专用 Chrome', () => action(actions, rowFeedback, async () => {
          await api('/api/wechat/browser/open', {});
          return { message: '已打开公众号专用 Chrome。' };
        }), 'secondary'));
      } else if (item.kind === 'wechat_draft' || item.kind === 'wechat_publish') {
        actions.append(publicationControls({ api, action }, { workUrl: item.workUrl, publishId: item.submissionId }, rowFeedback));
      } else if (item.workUrl) {
        const link = externalLink('查看抖音作品', item.workUrl, douyinHosts);
        if (link) actions.append(link);
      }
      const isDouyin = isDouyinPublish(item);
      if (canSelectForLookup(item)) actions.append(batch.checkbox(item.submissionId, item.title));
      if (isDouyin && item.submissionId && !item.publication?.manualReview && (item.status === 'completed' || item.requiresReview)) {
        const id = item.submissionId;
        const checking = batch.isPending(id) || individualLookups.has(id);
        const check = button(checking ? '正在回查抖音…' : '回查发布状态', async () => {
          if (batch.isPending(id) || individualLookups.has(id)) return;
          individualLookups.add(id);
          renderList();
          try {
            const job = await api('/api/douyin/job', { submissionId:id, refresh:true });
            lookupResults.set(id, publicationLookupResult(job));
            if (!job.refreshError) await refresh();
          } catch (error) {
            lookupResults.set(id, publicationLookupResult({ refreshError:error.message }));
          } finally {
            individualLookups.delete(id);
            renderList();
          }
        }, 'secondary');
        check.disabled = checking;
        actions.append(check);
      }
      const lookup = lookupResults.get(item.submissionId);
      if (lookup && !item.publication?.manualReview) {
        rowFeedback.dataset.lookup = lookup.state;
        message(rowFeedback, lookup.message, lookup.error);
      }
      if (isDouyin && item.submissionId && item.publication?.canManuallyReview) {
        actions.append(manualReviewButton({
          api, action, submissionId:item.submissionId, title:item.title,
          onSaved({ job, queue, collectionWarning }) {
            applySnapshot(queue);
            onStatusChanged?.();
            message(feedback, collectionWarning ?? publicationStates[publicationDisplayState(job)], Boolean(collectionWarning));
          },
        }));
      }
      if (['queued', 'running'].includes(item.status)) {
        actions.append(button(item.verificationMessage ? '已完成验证，恢复任务' : item.paused ? '恢复任务' : '暂停任务', () => action(actions, rowFeedback, async () => {
          const res = await api('/api/queue/pause', { id: item.id, paused: !item.paused });
          applySnapshot(res.queue);
          return { message: item.paused ? '已请求恢复任务。' : '已请求暂停任务。' };
        }), 'secondary'));
      }
      if (held && (item.status === 'queued' || (item.status === 'running' && item.waitingForResume))) {
        actions.append(button('删除任务', () => action(actions, feedback, async () => {
          if (!window.confirm('删除这个暂停的队列任务？已提交到平台的内容可在平台后台核对。')) {
            return { message: '' };
          }
          const res = await api('/api/queue/delete', { id: item.id });
          applySnapshot(res.queue);
          return { message: '已删除暂停的队列任务。' };
        }), 'danger'));
      } else if (item.status === 'queued') {
        actions.append(button('取消排队', () => action(actions, rowFeedback, async () => {
          const res = await api('/api/queue/cancel', { id: item.id });
          applySnapshot(res.queue);
          return { message: '已取消排队。' };
        }), 'danger'));
      }
      if (endedWithoutSuccess && item.collectionId && !item.returnedToStaging && !item.retryTaskId) {
        actions.append(button('退回待发配置', () => action(actions, feedback, async () => {
          const result = await api('/api/collection/return-failed', { taskId: item.id });
          applySnapshot(result.queue);
          await onReturnToStaging?.(item.collectionId);
          onStatusChanged?.();
          return { message: '已退回待发。修改配置后可重新入队。' };
        }), 'primary'));
      }
      if (endedWithoutSuccess && !item.failureAction && !item.restored && !item.returnedToStaging && !item.retryTaskId &&
        !['automation_run', 'douyin_comment_reply'].includes(item.kind)) {
        actions.append(button('重试任务', () => action(actions, rowFeedback, async () => {
          const res = await api('/api/queue/retry', { id: item.id });
          applySnapshot(res.queue);
          return { message: '已重新加入队列。' };
        }), 'primary'));
      }
      if (endedWithoutSuccess) {
        actions.append(button('删除任务记录', () => {
          if (!window.confirm(`删除队列记录「${item.title}」？收藏素材会保留。`)) return;
          void action(actions, feedback, async () => {
            const result = await api('/api/queue/delete-failed', { id: item.id });
            applySnapshot(result.queue);
            return { message: '已删除任务记录。' };
          });
        }, 'danger'));
      }
      if (actions.childElementCount) card.append(actions, rowFeedback);
      list.append(card);
    }
  }

  function schedulePoll() {
    if (pollTimer) clearTimeout(pollTimer);
    const hasActive = snapshot.counts.active > 0;
    const onQueueScreen = ['#publish', '#queue', '#publish-queue'].includes(location.hash);
    const hasRecentDock = !dock?.hidden && !onQueueScreen;
    if (!hasActive && !hasRecentDock && !onQueueScreen) {
      pollTimer = null;
      return;
    }
    const interval = hasActive ? 1200 : 4000;
    pollTimer = window.setTimeout(() => { void refresh(); }, interval);
  }

  function applySnapshot(next) {
    if (!next) return;
    const prevActive = lastActiveCount;
    snapshot = next;
    if (pauseButton) {
      pauseButton.textContent = next.config?.paused ? '恢复即时队列' : '暂停即时队列';
      pauseButton.setAttribute('aria-pressed', String(Boolean(next.config?.paused)));
    }
    lastActiveCount = next.counts?.active ?? 0;
    if (retrySelect && typeof next.config?.maxAutoRetries === 'number' && document.activeElement !== retrySelect) {
      const val = String(next.config.maxAutoRetries);
      if ([...retrySelect.options].some(o => o.value === val)) retrySelect.value = val;
    }
    renderRibbonAndDock();
    if (['#publish', '#queue', '#publish-queue'].includes(location.hash)) renderList();
    if (prevActive > 0 && lastActiveCount === 0) {
      onStatusChanged?.();
    }
    schedulePoll();
  }

  async function refresh() {
    try {
      const next = await api('/api/queue');
      applySnapshot(next);
    } catch {
      // 忽略单次轮询波动
    }
  }

  async function enqueue(payload) {
    dismissedTaskId = null;
    const res = await api('/api/queue/enqueue', payload);
    applySnapshot(res.queue);
    return res;
  }

  pauseButton?.addEventListener('click', () => action(pauseButton.parentElement, feedback, async () => {
    const paused = !snapshot.config?.paused;
    const res = await api('/api/queue/pause', { paused });
    applySnapshot(res.queue);
    return { message: paused ? '暂停已请求。执行中任务会在下一个可暂停节点等待。' : '已恢复队列。单独暂停的任务仍需单独恢复。' };
  }));

  retrySelect?.addEventListener('change', () => action(retrySelect.parentElement, feedback, async () => {
    const maxAutoRetries = Math.max(0, Math.min(5, Number(retrySelect.value) || 0));
    const res = await api('/api/queue/config', { maxAutoRetries });
    applySnapshot(res.queue);
    return {
      message: maxAutoRetries === 0
        ? '已关闭失败自动重试（每条任务仅尝试 1 次）。'
        : `已保存：发布失败将自动重试最多 ${maxAutoRetries} 次（共 ${maxAutoRetries + 1} 次尝试）。`,
    };
  }));

  byId('queue-refresh')?.addEventListener('click', () => action(byId('queue-refresh').parentElement, feedback, async () => {
    await refresh();
    return { message: '队列状态已刷新。' };
  }));
  byId('queue-clear')?.addEventListener('click', () => action(byId('queue-clear').parentElement, feedback, async () => {
    const res = await api('/api/queue/clear', {});
    applySnapshot(res.queue);
    const retained = res.queue.items.filter(item => item.requiresReview).length;
    const scheduled = res.queue.items.filter(item => item.collectionId && ['queued','scheduled','reviewing','submitted'].includes(item.publication?.state) && !item.requiresReview).length;
    return { message: `已清理 ${res.removed} 条已结束任务。${retained ? `保留 ${retained} 条待核实记录。` : ''}${scheduled ? `保留 ${scheduled} 条仍在排期或等待发布结果的记录。` : ''}` };
  }));

  void refresh();
  return {
    enqueue,
    refresh,
    renderRouteChanged: () => {
      renderRibbonAndDock();
      if (['#publish', '#queue', '#publish-queue'].includes(location.hash)) {
        renderList();
        void refresh();
      }
    },
  };
}
