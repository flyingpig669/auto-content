import { button, el, externalLink, feedback, formatTime, openModal, resultCard } from './workspace-ui.js';
import { localRecordDeleteAction } from './work-records.js';
import { createPublicationBatch, douyinHosts, isPublicationPending, manualReviewButton, manualReviewDetails, formatBeijingInput as formatDate, publicationDisplayState, publicationLookupResult, publicationModes as modes, publicationScheduleTime, publicationStatusBadge, publicationStates } from './publishing-ui.js';

export function mountWorks({api,byId,message,action},confirmModal) {
  const worksForm=byId('works-form');
  const worksAccount=byId('works-account');
  const worksFilter=byId('works-filter');
  const worksSearch=byId('works-search');
  const worksList=byId('works-results');
  byId('works-open-queue')?.addEventListener('click',()=>{ location.hash='queue'; });
  const workGeneration={local:0,platform:0};
  const latestWorksResult={local:null,platform:null};
  const lookups=new Map();

  const batch=createPublicationBatch({
    api, action, message, onChange:renderWorksView,
    onResults({ results }) {
      if (!latestWorksResult.local) return;
      const updates=new Map();
      for (const { submissionId, job, error } of results) {
        lookups.set(submissionId, publicationLookupResult(job ?? {refreshError:error}));
        if (job && !job.refreshError) updates.set(submissionId,job);
      }
      latestWorksResult.local.jobs=latestWorksResult.local.jobs.map(job=>updates.get(job.submissionId) ?? job);
      renderWorksView();
    },
  });

  function canSelectForLookup(job) {
    return Boolean(job.submissionId && isPublicationPending(job) && !lookups.get(job.submissionId)?.pending);
  }

  function formatCountdown(isoOrBeijing) {
    if (!isoOrBeijing) return '';
    const target = typeof isoOrBeijing === 'number' ? isoOrBeijing
      : Date.parse(isoOrBeijing.includes('T') ? isoOrBeijing : `${isoOrBeijing.replace(' ', 'T')}+08:00`);
    if (!Number.isFinite(target)) return '';
    const diff = target - Date.now();
    if (diff <= 0) return '即将执行 / 已到时间';
    const mins = Math.ceil(diff / 60_000);
    if (mins < 60) return `${mins} 分钟后发布`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    if (hours < 24) return `${hours} 小时 ${rem} 分后发布`;
    const days = Math.floor(hours / 24);
    return `${days} 天 ${hours % 24} 小时后发布`;
  }

  function worksCard(title,detail,state,url,{ badges = [], schedule, label } = {}) {
    const node=resultCard();
    const head=el('header');
    head.append(el('strong',title),publicationStatusBadge(state,label));
    const original=url && externalLink('打开作品',url,douyinHosts);
    if(original) head.append(original);
    node.append(head);
    if(state==='scheduled') node.append(publicationScheduleTime(schedule));
    if(badges.length) {
      const row=el('div',undefined,'badge-row');
      for(const badge of badges) row.append(badge);
      node.append(row);
    }
    if(detail) node.append(el('p',detail,'meta'));
    return node;
  }

  async function previewScheduleChange(accountName,target,change) {
    const next=await api('/api/douyin/schedule-change',{account:accountName,target,action:change});
    const nextTitle=change.type==='cancel' ? '核对取消排期' : '核对排期修改';
    const rows=[`${next.account} · 抖音号 ${next.handle}`,next.title,`原排期：${next.beforeBeijing}（北京时间）`];
    if(next.afterBeijing) rows.push(`新排期：${next.afterBeijing}（北京时间）`);
    confirmModal(nextTitle,next,rows,()=>void loadWorks(target.type==='local' ? 'local' : 'platform'));
    return {message:'已生成预览。'};
  }

  function scheduleActions(accountName,target,title) {
    const actions=el('div',undefined,'actions');
    const status=feedback();
    actions.append(button('改期',()=>{
      const {dialog,body}=openModal('改期');
      const input=el('input');
      input.type='datetime-local';
      input.id='new-schedule-time';
      const label=el('label','改期时间（北京时间）');
      label.htmlFor=input.id;
      const status=el('p',undefined,'feedback');
      status.setAttribute('role','status');
      body.append(el('p',title),label,input,
        button('核对新时间',()=>action(body,status,async()=>{
          const scheduledAt=formatDate(input.value);
          if(!scheduledAt || Date.parse(scheduledAt)<=Date.now()) throw new Error('请选择未来的时间。');
          return previewScheduleChange(accountName,target,{type:'reschedule',scheduledAt});
        }),'primary'),button('关闭',()=>dialog.close(),'quiet'),status);
    }),button('取消排期',()=>action(actions,status,()=>previewScheduleChange(accountName,target,{type:'cancel'}))));
    return [actions,status];
  }

  function renderWork(work,accountName) {
    const detail=[work.id ? `作品 ID ${work.id}` : '',work.platformStatus]
      .filter(Boolean).join(' · ');
    const card=worksCard(work.title,detail,work.status,work.link,{schedule:work.scheduledAt ? formatTime(work.scheduledAt) : null});
    if(work.id && work.status==='scheduled') {
      card.append(...scheduleActions(accountName,{type:'native',id:work.id},work.title));
    }
    return card;
  }
  function renderJob(job,accountName) {
    const state=publicationDisplayState(job);
    const detail=[modes[job.mode] ?? '',job.message,manualReviewDetails(job.manualReview)].filter(Boolean).join(' · ');
    const card=worksCard(job.title,detail,state,job.manualReview?.workUrl ?? job.work?.link,{schedule:job.scheduledAtBeijing});
    if(!job.submissionId) return card;
    const actions=el('div',undefined,'actions');
    const lookup=lookups.get(job.submissionId);
    const checking=lookup?.pending || batch.isPending(job.submissionId);
    const check=button(checking ? '正在回查抖音…' : '回查状态',()=>void lookupJob(job,accountName));
    check.disabled=Boolean(checking);
    if (canSelectForLookup(job)) actions.append(batch.checkbox(job.submissionId,job.title));
    if (!job.manualReview) actions.append(check);
    if (job.canManuallyReview) actions.append(manualReviewButton({
      api, action, submissionId:job.submissionId, title:job.title,
      onSaved({ job:latest, collectionWarning }) {
        lookups.delete(job.submissionId);
        if (worksAccount.value!==accountName || latestWorksResult.local?.account!==accountName) return;
        latestWorksResult.local.jobs=latestWorksResult.local.jobs.map(previous=>
          previous.submissionId===job.submissionId ? latest : previous);
        const outcome=publicationDisplayState(latest);
        const summary=byId('works-local-feedback');
        summary.dataset.lookup=outcome;
        message(summary,collectionWarning ?? publicationStates[outcome],Boolean(collectionWarning));
        renderWorksView();
      },
    }));
    const status=feedback();
    if (lookup?.state) status.dataset.lookup=lookup.state;
    message(status,lookup?.message,lookup?.error);
    if (state==='receipt_pending' && !lookup?.message) {
      message(status,'抖音已返回发布成功回执，等待作品列表确认。');
    }
    if(job.mode==='local' && job.state==='queued') {
      card.append(...scheduleActions(accountName,{type:'local',id:job.submissionId},job.title));
    } else {
      card.append(actions,status);
    }
    return card;
  }

  async function lookupJob(job,accountName) {
    if (lookups.get(job.submissionId)?.pending || batch.isPending(job.submissionId)) return;
    const entry={pending:true};
    lookups.set(job.submissionId,entry);
    renderWorksView();
    let latest;
    let result;
    try {
      latest=await api('/api/douyin/job',{submissionId:job.submissionId,refresh:true});
      result=publicationLookupResult(latest);
    } catch(error) {
      result=publicationLookupResult({refreshError:error.message});
    }
    if (lookups.get(job.submissionId)!==entry || worksAccount.value!==accountName) return;
    lookups.set(job.submissionId,result);
    if (latest && !latest.refreshError && latestWorksResult.local?.account===accountName) {
      latestWorksResult.local.jobs=latestWorksResult.local.jobs.map(previous=>
        previous.submissionId===job.submissionId ? latest : previous);
    }
    const summary=byId('works-local-feedback');
    summary.dataset.lookup=result.state;
    message(summary,`${job.title} · ${result.message}`,result.error);
    renderWorksView();
  }

  function renderWorksView() {
    const accountName = worksAccount.value;
    const allWorks = latestWorksResult.platform?.works ?? [];
    const allJobs = latestWorksResult.local?.jobs ?? [];

    const scheduledWorks = allWorks.filter(w => w.status === 'scheduled');
    const scheduledWorksIds = new Set(scheduledWorks.map(work => work.id).filter(Boolean));
    const scheduledJobs = allJobs.filter(job => publicationDisplayState(job) === 'scheduled' &&
      !scheduledWorksIds.has(job.work?.id));
    const activeCount = allWorks.filter(w => w.status === 'reviewing').length
      + allJobs.filter(j => ['running', 'submitted', 'reviewing', 'confirmed'].includes(publicationDisplayState(j))).length;
    const failedCount = allWorks.filter(w => w.status === 'failed').length
      + allJobs.filter(j => ['failed', 'blocked', 'missed', 'unknown', 'receipt_pending'].includes(publicationDisplayState(j))).length;

    if (byId('works-stat-scheduled')) byId('works-stat-scheduled').textContent = String(scheduledWorks.length + scheduledJobs.length);
    if (byId('works-stat-active')) byId('works-stat-active').textContent = String(activeCount);
    if (byId('works-stat-published')) byId('works-stat-published').textContent = String(allWorks.length);
    if (byId('works-stat-failed')) byId('works-stat-failed').textContent = String(failedCount);

    const filterMode = worksFilter?.value || 'all';
    const needle = (worksSearch?.value || '').trim().toLowerCase();
    const matchesNeedle = title => !needle || String(title || '').toLowerCase().includes(needle);
    const matchWorkStatus = w => {
      if (filterMode === 'all') return true;
      if (filterMode === 'scheduled') return w.status === 'scheduled';
      if (filterMode === 'active') return w.status === 'reviewing';
      if (filterMode === 'published') return w.status === 'published';
      if (filterMode === 'unknown') return w.status === 'unknown';
      if (['submitted', 'receipt_pending', 'manual'].includes(filterMode)) return false;
      if (filterMode === 'failed') return w.status === 'failed';
      return true;
    };
    const matchJobStatus = j => {
      const state=publicationDisplayState(j);
      if (filterMode === 'all') return true;
      if (filterMode === 'active') return ['queued', 'running', 'submitted', 'reviewing', 'confirmed'].includes(state);
      if (filterMode === 'failed') return ['failed', 'blocked', 'missed', 'cancelled', 'manual_not_published'].includes(state);
      if (filterMode === 'manual') return Boolean(j.manualReview);
      if (['scheduled', 'published', 'submitted', 'unknown', 'receipt_pending'].includes(filterMode)) return state === filterMode;
      return true;
    };

    const filteredWorks = allWorks.filter(w => matchesNeedle(w.title) && matchWorkStatus(w));
    const filteredJobs = allJobs.filter(j => matchesNeedle(j.title) && matchJobStatus(j));

    worksList.replaceChildren();

    // 1. 待执行排期时间轴（合并抖音原生排期 + 本机定时排期，按时间先后排序）
    const timelineEntries = [
      ...scheduledWorks.filter(w => matchesNeedle(w.title)).map(w => ({
        timeMs: w.scheduledAt ?? Number.MAX_SAFE_INTEGER,
        timeText: w.scheduledAt ? formatTime(w.scheduledAt) : null,
        countdown: formatCountdown(w.scheduledAt),
        title: w.title,
        kind: '抖音原生排期',
      })),
      ...scheduledJobs.filter(j => matchesNeedle(j.title)).map(j => ({
        timeMs: j.scheduledAt ?? Number.MAX_SAFE_INTEGER,
        timeText: j.scheduledAtBeijing,
        countdown: formatCountdown(j.scheduledAtBeijing),
        title: j.title,
        kind: j.mode === 'local' ? '本机定时排期' : '抖音原生排期',
      })),
    ].sort((a, b) => a.timeMs - b.timeMs);

    if (timelineEntries.length && (filterMode === 'all' || filterMode === 'scheduled')) {
      const tlSec = el('section', undefined, 'works-section');
      tlSec.append(el('h2', `待执行排期时间轴（${timelineEntries.length}）`));
      const tlList = el('div', undefined, 'timeline-list');
      for (const entry of timelineEntries) {
        const wrap = el('div', undefined, 'timeline-item');
        const badges = [el('span', entry.kind, 'tag-badge')];
        badges[0].dataset.tone = 'info';
        if (entry.countdown) badges.push(el('span', entry.countdown, 'countdown-badge'));
        const card = worksCard(entry.title, '', 'scheduled', null, { badges, schedule: entry.timeText });
        wrap.append(card);
        tlList.append(wrap);
      }
      tlSec.append(tlList);
      worksList.append(tlSec);
    }

    const worksSec=el('section',undefined,'works-section');
    worksSec.append(el('h2',`抖音作品（${filteredWorks.length}）`));
    for(const work of filteredWorks) worksSec.append(renderWork(work,accountName));
    if(!filteredWorks.length) worksSec.append(el('p',latestWorksResult.platform?.works ? '当前筛选下没有平台作品。' : '点击「查询抖音作品与排期」读取网页。','result-summary'));

    const jobsSec=el('section',undefined,'works-section');
    batch.sync(filteredJobs.filter(canSelectForLookup).map(job=>job.submissionId));
    jobsSec.append(el('h2',`本机发布与排期任务（${filteredJobs.length}）`),batch.toolbar);
    const deletion=localRecordDeleteAction({
      account:accountName, jobs:filteredJobs, api, action, status:byId('works-local-feedback'),
      reload:()=>worksAccount.value===accountName ? loadWorks('local') : undefined,
    });
    if(deletion) jobsSec.append(deletion);
    for(const job of filteredJobs) jobsSec.append(renderJob(job,accountName));
    if(!filteredJobs.length) jobsSec.append(el('p','当前筛选下没有本机任务。','result-summary'));
    worksList.append(jobsSec,worksSec);
  }

  worksFilter?.addEventListener('change', renderWorksView);
  worksSearch?.addEventListener('input', renderWorksView);

  async function loadWorks(source) {
    const accountName=worksAccount.value;
    const generation=++workGeneration[source];
    const local=source==='local';
    const feedback=byId(local ? 'works-local-feedback' : 'works-feedback');
    const control=byId(local ? 'works-query-local' : 'works-query-platform');
    if(!accountName){message(feedback,'请先在设置中绑定账号。',true);return;}
    control.disabled=true;
    delete feedback.dataset.lookup;
    message(feedback,local ? '正在读取本机任务…' : '正在读取抖音网页…');
    try {
      const result=await api('/api/douyin/works',{account:accountName,source,page:local ? 1 : Number(byId('works-page').value)});
      if(generation!==workGeneration[source]) return;
      if(!result.refreshError) latestWorksResult[source]=result;
      message(feedback,result.refreshError ?? (local ? `已加载 ${result.jobs.length} 条本机任务。`
        : `已加载 ${result.works?.length ?? 0} 条平台作品。`),Boolean(result.refreshError));
      renderWorksView();
    } catch(error) {
      if(generation===workGeneration[source]) message(feedback,error.message,true);
    } finally {
      if(generation===workGeneration[source]) control.disabled=false;
    }
  }
  let worksAutoLoaded=false;
  function ensureWorksLoaded() {
    if(!worksAutoLoaded && worksAccount.value) {
      worksAutoLoaded=true;
      void loadWorks('local');
    }
  }
  byId('works-query-local').addEventListener('click',()=>void loadWorks('local'));
  worksForm.addEventListener('submit',event=>{event.preventDefault();void loadWorks('platform');});
  worksAccount.addEventListener('change',()=>{
    lookups.clear();
    batch.reset();
    delete byId('works-local-feedback').dataset.lookup;
    workGeneration.local++;
    workGeneration.platform++;
    latestWorksResult.local=null;
    latestWorksResult.platform=null;
    byId('works-query-local').disabled=false;
    byId('works-query-platform').disabled=false;
    worksAutoLoaded=false;
    worksList.replaceChildren();
    message(byId('works-feedback'),'');
    message(byId('works-local-feedback'),'');
    if(location.hash==='#works' && worksAccount.value) ensureWorksLoaded();
  });
  return {ensureWorksLoaded};
}
