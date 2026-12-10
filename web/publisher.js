import { button, el, formatTime, openModal, parseDouyinTopics, peek, resultCard, splitDouyinTopics } from './workspace-ui.js';

import { bindTitleCounter, showCaptionCount, collectionImageUrl as colImgUrl, confirmPublication, copyAccountOptions, dispatchModes, fillMusicOptions, fillOptions, musicPlanFromValue, formatBeijingInput as formatDate, publicationDisplayState, publicationModes as modes, publicationStates as states, visibilityLabels as visibility } from './publishing-ui.js';
import { mountWorks } from './works.js';

const labels = {article:'长文章',gallery:'多图图文',video:'视频'};

async function upload(file) {
  const response=await fetch('/api/douyin/assets',{
    method:'POST',headers:{'content-type':'application/octet-stream','x-file-name':encodeURIComponent(file.name)},body:file,
  });
  const result=await response.json().catch(()=>null);
  if(!response.ok || !result) throw new Error(result?.error ?? `素材上传失败：${file.name}`);
  return result;
}

export function mountPublisher({api,byId,message,action,onStatusChanged,queue:publishQueue},{editCollection}={}) {
  const form=byId('publish-form');
  const account=byId('publish-account');
  const draftPicker=byId('publish-draft');
  const draftCards=byId('draft-cards');
  const titleInput=byId('publish-title');
  const titleCounter=byId('publish-title-counter');
  const titleTrim=byId('publish-title-trim');
  const kind=byId('publish-kind');
  const mode=byId('publish-mode');
  const media={images:[],video:[],cover:[]};
  const musicLabels={history_random:'历史随机',playlist_random:'配乐库',hot_random:'热门随机',favorite_random:'收藏随机',recommended:'推荐榜首',search:'关键词',none:'不配乐'};
  const libraryPicker=byId('publish-library-pick');
  let musicLibraryTracks=[];
  let musicLibraryEnabled=[];
  let defaultMusic={mode:'history_random',keyword:'',playlist:[],onMissing:'skip'};
  const updateTitleCounter=bindTitleCounter(titleInput,titleCounter,titleTrim,
    ()=>kind.value==='gallery',(length,limited)=>limited ? `${length} / 20（UTF-16）` : `${length} 字`);
  function renderLibraryPicker() {
    if(!libraryPicker) return;
    const prev=libraryPicker.value;
    libraryPicker.replaceChildren();
    libraryPicker.append(new Option(
      musicLibraryEnabled.length
        ? `配乐库全部已启用随机（${musicLibraryEnabled.length} 首）`
        : '配乐库暂无已启用曲目（请先去配乐管理加载）',
      '__all__',
    ));
    const srcText={history:'历史',favorite:'收藏',manual:'手动'};
    for(const track of musicLibraryTracks) {
      const label=`♪ ${track.title}（${srcText[track.source] ?? '曲库'}${track.enabled ? '' : '·已停用'}）`;
      libraryPicker.append(new Option(label,track.title));
    }
    if(prev && [...libraryPicker.options].some(o=>o.value===prev)) libraryPicker.value=prev;
  }

  async function loadMusicLibrary(applyIfEmpty=true) {
    try {
      const [lib, auto]=await Promise.all([
        api('/api/music').catch(()=>null),
        api('/api/automation/status').catch(()=>null),
      ]);
      if(lib) {
        musicLibraryTracks=lib.tracks ?? [];
        musicLibraryEnabled=lib.enabledTitles ?? [];
        renderLibraryPicker();
      }
      if(musicLibraryEnabled.length) {
        defaultMusic={
          mode:'playlist_random',
          keyword:'',
          playlist:[...musicLibraryEnabled],
          onMissing:auto?.rule?.music?.onMissing ?? defaultMusic.onMissing ?? 'skip',
        };
      } else if(auto?.rule?.music) {
        defaultMusic={
          mode:auto.rule.music.mode ?? 'history_random',
          keyword:auto.rule.music.keyword ?? '',
          playlist:auto.rule.music.playlist ?? [],
          onMissing:auto.rule.music.onMissing ?? 'skip',
        };
      }
      if(applyIfEmpty && !draftPicker.value) {
        byId('publish-music-mode').value=defaultMusic.mode;
        byId('publish-music-keyword').value=defaultMusic.keyword;
        if(byId('publish-music-playlist')) byId('publish-music-playlist').value=(defaultMusic.playlist ?? []).join('\n');
        byId('publish-music-missing').value=defaultMusic.onMissing;
        byId('publish-music-keyword-field').hidden=defaultMusic.mode!=='search';
        if(byId('publish-music-playlist-field')) byId('publish-music-playlist-field').hidden=kind.value!=='gallery' || defaultMusic.mode!=='playlist_random';
      }
    } catch { /* ignore */ }
  }
  void loadMusicLibrary(true);

  libraryPicker?.addEventListener('change',()=>{
    const val=libraryPicker.value;
    if(val==='__all__') {
      if(musicLibraryEnabled.length) {
        byId('publish-music-mode').value='playlist_random';
        byId('publish-music-playlist').value=musicLibraryEnabled.join('\n');
      }
    } else if(val) {
      byId('publish-music-mode').value='playlist_random';
      byId('publish-music-playlist').value=val;
    }
    byId('publish-music-keyword-field').hidden=byId('publish-music-mode').value!=='search';
    if(byId('publish-music-playlist-field')) {
      byId('publish-music-playlist-field').hidden=kind.value!=='gallery' || byId('publish-music-mode').value!=='playlist_random';
    }
  });
  byId('publish-open-music-lib')?.addEventListener('click',()=>{ location.hash='music'; });
  const mediaFields={images:'image',video:'video',cover:'cover'};
  let drafts=[];
  let generation=0;

  function renderMedia(which) {
    const list=byId(`${mediaFields[which]}-list`);
    list.replaceChildren();
    media[which].forEach((item,index)=>{
      const row=el('li');
      if(which==='images' || which==='cover') {
        const img=el('img',undefined,'media-thumb');
        img.alt=item.name;
        img.loading='lazy';
        if(item.file) {
          item.previewUrl ??= URL.createObjectURL(item.file);
          img.src=item.previewUrl;
        } else if(item.path) {
          img.src=`/api/douyin/asset-file?path=${encodeURIComponent(item.path)}`;
        }
        img.addEventListener('error',()=>{img.hidden=true;});
        row.append(img);
      }
      row.append(el('span',item.name,'media-name'));
      if(which==='images' && index>0) row.append(button('上移',()=>{
        [media.images[index-1],media.images[index]]=[media.images[index],media.images[index-1]];
        renderMedia(which);
      },'quiet'));
      if(which==='images' && index+1<media.images.length) row.append(button('下移',()=>{
        [media.images[index+1],media.images[index]]=[media.images[index],media.images[index+1]];
        renderMedia(which);
      },'quiet'));
      row.append(button('移除',()=>{
        if(item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        media[which].splice(index,1);
        renderMedia(which);
      },'quiet'));
      list.append(row);
    });
  }

  function renderDraftCards() {
    if(!draftCards) return;
    draftCards.replaceChildren();
    draftCards.hidden=!drafts.length;
    for(const draft of drafts) {
      const card=el('button',undefined,'draft-card');
      card.type='button';
      card.dataset.active=String(draft.id===draftPicker.value);
      const head=el('div',undefined,'draft-card-head');
      const kindBadge=el('span',labels[draft.content.kind] ?? draft.content.kind,'tag-badge');
      kindBadge.dataset.tone='info';
      const verBadge=el('span',`v${draft.version}`,'tag-badge');
      head.append(kindBadge,verBadge);
      const title=el('strong',draft.content.title || '未命名草稿');
      const metaParts=[];
      if(draft.content.images?.length) metaParts.push(`${draft.content.images.length} 张图`);
      if(draft.content.music?.mode) metaParts.push(`配乐：${musicLabels[draft.content.music.mode] ?? draft.content.music.mode}`);
      const meta=el('span',metaParts.join(' · ') || '本地草稿','meta');
      card.append(head,title,meta);
      card.addEventListener('click',()=>{
        draftPicker.value=draft.id;
        fill(draft);
        renderDraftCards();
      });
      draftCards.append(card);
    }
  }

  const bodyInput=byId('publish-body');
  const bodyTopics=byId('publish-topics');
  function updateBodyCount() {
    showCaptionCount(byId('publish-body-count'), bodyInput.value, splitDouyinTopics(bodyTopics.value), kind.value!=='article');
  }
  bodyInput.addEventListener('input',updateBodyCount);
  bodyTopics.addEventListener('input',updateBodyCount);

  function refreshFields() {
    for(const group of form.querySelectorAll('[data-kind]')) group.hidden=!group.dataset.kind.split(' ').includes(kind.value);
    if(byId('publish-music-playlist-field')) {
      byId('publish-music-playlist-field').hidden=kind.value!=='gallery' || byId('publish-music-mode').value!=='playlist_random';
    }
    byId('publish-body-label').textContent=kind.value==='article'?'正文':'描述（可选）';
    byId('publish-body').required=kind.value==='article';
    updateTitleCounter();
    updateBodyCount();
  }
  function fill(draft) {
    const content=draft?.content;
    kind.value=content?.kind ?? 'article';
    byId('publish-title').value=content?.title ?? '';
    byId('publish-summary').value=content?.summary ?? '';
    byId('publish-body').value=content?.body ?? content?.description ?? '';
    byId('publish-topics').value=content?.topics?.join('\n') ?? '';
    byId('publish-visibility').value=content?.visibility ?? 'platform_default';
    byId('publish-music-mode').value=content?.music?.mode ?? defaultMusic.mode;
    byId('publish-music-keyword').value=content?.music?.keyword ?? defaultMusic.keyword;
    if(byId('publish-music-playlist')) byId('publish-music-playlist').value=(content?.music?.playlist ?? defaultMusic.playlist ?? []).join('\n');
    byId('publish-music-missing').value=content?.music?.onMissing ?? defaultMusic.onMissing;
    byId('publish-music-keyword-field').hidden=byId('publish-music-mode').value!=='search';
    media.images=(content?.images ?? []).map(path=>({path,name:peek(path)}));
    media.video=content?.video ? [{path:content.video,name:peek(content.video)}] : [];
    media.cover=content?.cover ? [{path:content.cover,name:peek(content.cover)}] : [];
    for(const which of Object.keys(mediaFields)) {
      byId(`publish-${which}`).value='';
      renderMedia(which);
    }
    refreshFields();
  }

  async function loadDrafts(preferred=draftPicker.value) {
    if (!account.value) {drafts=[];draftPicker.replaceChildren(new Option('新建草稿',''));return;}
    const token=++generation;
    try {
      const result=await api('/api/douyin/drafts',{account:account.value});
      if(token!==generation) return;
      drafts=result;
      draftPicker.replaceChildren(new Option('新建草稿',''));
      for(const draft of drafts) draftPicker.append(new Option(`${draft.content.title} · 版本 ${draft.version}`,draft.id));
      draftPicker.value=drafts.some(draft=>draft.id===preferred) ? preferred : '';
      renderDraftCards();
      message(byId('draft-feedback'),drafts.length ? `${drafts.length} 条本地草稿（点击下方卡片快速加载）` : '这个账号还没有草稿。');
    } catch(error) {
      if(token===generation) message(byId('draft-feedback'),error.message,true);
    }
  }
  function accountChanged() {
    generation++;
    draftPicker.replaceChildren(new Option('新建草稿',''));
    fill();
    void loadDrafts('');
  }
  account.addEventListener('change',accountChanged);
  draftPicker.addEventListener('change',()=>{
    fill(drafts.find(draft=>draft.id===draftPicker.value));
    renderDraftCards();
  });
  byId('load-drafts').addEventListener('click',()=>loadDrafts());
  function removeDraftsModal(single=false) {
    const identity=account.value;
    if(!identity) {message(byId('draft-feedback'),'请先在设置中绑定抖音账号。',true);return;}
    const currentId=draftPicker.value;
    if(single && !currentId) {message(byId('draft-feedback'),'请先在下拉框中选择要删除的草稿。',true);return;}
    if(!single && !drafts.length) {message(byId('draft-feedback'),'当前账号没有可清空的本地草稿。');return;}
    const targetDraft=drafts.find(draft=>draft.id===currentId);
    const {dialog,body}=openModal(single ? '删除当前草稿' : '一键清空本地草稿');
    const prompt=el('p',single
      ? `确定删除草稿「${targetDraft?.content?.title || currentId}」吗？此操作无法撤销。`
      : `确定清理账号 ${identity} 下的本地草稿吗？仍有本机排期的草稿会保留，删除的草稿无法恢复。`);
    const feedback=el('p','','feedback');
    feedback.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const confirm=button(single ? '确认删除草稿' : '确认清理草稿',()=>action(actions,feedback,async()=>{
      const result=await api('/api/douyin/drafts/delete',single ? {account:identity,draftId:currentId} : {account:identity});
      dialog.close();
      fill();
      await loadDrafts('');
      message(byId('draft-feedback'),single ? '已删除所选草稿。'
        : `已删除 ${result.removed} 条本地草稿。${result.skipped ? `保留 ${result.skipped} 条仍有本机排期的草稿。` : ''}`);
      return {message:''};
    }),'danger');
    confirm.dataset.commit='';
    actions.append(confirm,button('取消',()=>dialog.close()));
    body.append(prompt,actions,feedback);
  }
  byId('delete-draft')?.addEventListener('click',()=>removeDraftsModal(true));
  byId('clear-drafts')?.addEventListener('click',()=>removeDraftsModal(false));
  kind.addEventListener('change',refreshFields);
  mode.addEventListener('change',()=>{byId('publish-time-field').hidden=mode.value==='now';});
  byId('publish-music-mode').addEventListener('change',()=>{
    byId('publish-music-keyword-field').hidden=byId('publish-music-mode').value!=='search';
    if(byId('publish-music-playlist-field')) {
      byId('publish-music-playlist-field').hidden=kind.value!=='gallery' || byId('publish-music-mode').value!=='playlist_random';
    }
  });
  byId('publish-sync-history-music')?.addEventListener('click',()=>action(form,byId('publish-feedback'),async()=>{
    await loadMusicLibrary(false);
    if(!musicLibraryEnabled.length) throw new Error('配乐库暂无已启用曲目，请先到「配乐管理」加载历史或收藏配乐。');
    byId('publish-music-mode').value='playlist_random';
    byId('publish-music-playlist').value=musicLibraryEnabled.join('\n');
    if(libraryPicker) libraryPicker.value='__all__';
    refreshFields();
    return {message:`已从配乐库载入 ${musicLibraryEnabled.length} 首已启用配乐。`};
  }));
  refreshFields();

  for(const which of Object.keys(mediaFields)) {
    byId(`publish-${which}`).addEventListener('change',event=>{
      const chosen=[...event.target.files].map(file=>({file,name:file.name}));
      if(which==='images') {
        if(media.images.length+chosen.length>30) {message(byId('publish-feedback'),'最多添加 30 张图片。',true);}
        else media.images.push(...chosen);
      } else if(chosen.length) media[which]=chosen.slice(0,1);
      event.target.value='';
      renderMedia(which);
    });
  }

  function lockEditor(locked) {
    for(const field of form.querySelectorAll('input,select,textarea')) field.disabled=locked;
    account.disabled=locked;
    draftPicker.disabled=locked;
    byId('load-drafts').disabled=locked;
  }
  async function mediaPaths(which) {
    const paths=[];
    for(const item of media[which]) {
      if(!item.path) {
        message(byId('publish-feedback'),`正在上传到本机：${item.name}`);
        const stored=await upload(item.file);
        item.path=stored.path;
      }
      paths.push(item.path);
    }
    return paths;
  }

  form.addEventListener('submit',event=>{
    event.preventDefault();
    const submitMode=event.submitter?.value || 'save';
    const preview=submitMode==='preview';
    const autoDirect=submitMode==='auto';
    const identity=account.value;
    const id=draftPicker.value;
    const type=kind.value;
    const title=byId('publish-title').value.trim();
    const body=byId('publish-body').value.trim();
    const summary=byId('publish-summary').value.trim();
    const visibilityValue=byId('publish-visibility').value;
    const rawTopics=byId('publish-topics').value;
    const musicModeVal=byId('publish-music-mode').value;
    const musicPlaylist=(byId('publish-music-playlist')?.value ?? '').split(/\r?\n/u).map(s=>s.trim()).filter(Boolean).slice(0,50);
    const music=type==='gallery' ? {
      mode:musicModeVal,
      onMissing:byId('publish-music-missing').value,
      ...(musicModeVal==='search' ? {keyword:byId('publish-music-keyword').value.trim()} : {}),
      ...(musicModeVal==='playlist_random' ? {playlist:musicPlaylist} : {}),
    } : undefined;
    const publishMode=mode.value;
    const scheduledAt=(preview || autoDirect) && publishMode!=='now' ? formatDate(byId('publish-time').value) : undefined;
    void action(form,byId('publish-feedback'),async()=>{
      if(!identity) throw new Error('请先在设置中登记抖音账号。');
      const settings={kind:type,title,visibility:visibilityValue,topics:parseDouyinTopics(rawTopics)};
      if(!title) throw new Error('请输入标题。');
      if(type==='article' && !body) throw new Error('请输入文章正文。');
      if(type==='gallery' && !media.images.length) throw new Error('请至少添加一张图片。');
      if(type==='gallery' && music?.mode==='search' && !music.keyword) throw new Error('按关键词搜索配乐时请填写音乐关键词。');
      if(type==='gallery' && music?.mode==='playlist_random' && !music.playlist?.length) throw new Error('选择「指定曲库随机」时请至少填写一首歌名。');
      if(type==='video' && !media.video.length) throw new Error('请添加视频文件。');
      if((preview || autoDirect) && publishMode!=='now' && (!scheduledAt || Date.parse(scheduledAt)<=Date.now())) {
        throw new Error('请选择未来的北京时间。');
      }

      lockEditor(true);
      try {
        const cover=type==='gallery' ? undefined : (await mediaPaths('cover'))[0];
        const content=type==='article' ? {...settings,body,summary:summary || undefined,images:await mediaPaths('images'),cover}
          : type==='gallery' ? {...settings,description:body || undefined,images:await mediaPaths('images'),...(music ? {music} : {})}
            : {...settings,description:body || undefined,video:(await mediaPaths('video'))[0],cover};
        if(autoDirect) {
          if(publishQueue) {
            confirmPublication({
              title:'核对发布任务',action,closeOnSuccess:true,
              rows:[`账号 ${identity} · ${visibility[content.visibility]}`,content.title,
                {text:content.body || content.description || '',className:'preview-body'},
                scheduledAt ? `排期：${formatTime(scheduledAt)}（北京时间）` : '立即发布',
                content.topics.map(topic=>`#${topic}`).join(' '),
                `素材：${[content.video,...(content.images ?? []),content.cover].filter(Boolean).map(peek).join('、')}`].filter(Boolean),
              submit:async()=>{
                const res=await publishQueue.enqueue({kind:'direct_publish',account:identity,draftId:id || undefined,
                  content,scheduledAt,mode:publishMode==='local' ? 'local' : 'auto'});
                const result={message:`已加入发布队列（当前活跃 ${res.queue?.counts?.active ?? 1} 项）。`};
                message(byId('publish-feedback'),result.message);
                return result;
              },
            });
            return {message:'请核对发布任务。'};
          }
          message(byId('publish-feedback'),'正在自动填表、自动配乐并提交…');
          const job=await api('/api/douyin/auto-publish',{account:identity,draftId:id || undefined,content,scheduledAt,mode:publishMode==='local'?'local':'auto'});
          await loadDrafts(job.draftId || id);
          const workUrl=job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : '');
          const state=publicationDisplayState(job);
          const statusText=[states[state] ?? state,job.musicLabel,state==='scheduled' && job.scheduledAtBeijing ? `北京时间 ${job.scheduledAtBeijing}` : '',workUrl ? `作品链接：${workUrl}` : '',job.message].filter(Boolean).join(' · ');
          return {message:statusText,error:['failed','blocked','unknown'].includes(state)};
        }
        const saved=await api('/api/douyin/save',{account:identity,draftId:id || undefined,content});
        // Keep the returned version even when the platform preview fails.
        if(![...draftPicker.options].some(option=>option.value===saved.id)) draftPicker.append(new Option(saved.content.title,saved.id));
        draftPicker.value=saved.id;
        fill(saved);
        await loadDrafts(saved.id);
        if(!preview) return {message:`草稿版本 ${saved.version} 已保存。`};
        message(byId('publish-feedback'),'正在创作者中心准备预览…');
        const prepared=await api('/api/douyin/preview',{draftId:saved.id,scheduledAt,mode:publishMode==='local'?'local':'auto'});
        previewModal(prepared);
        return {message:'已准备预览。请核对后确认。'};
      } finally {lockEditor(false);}
    });
  });

  function confirmModal(title,preview,description,after) {
    let submissionId;
    confirmPublication({title,rows:description,action,label:'确认执行',submit:async()=>{
      if (!submissionId) {
        const approved=await api('/api/douyin/confirm',{previewId:preview.previewId});
        submissionId=approved.submissionId;
      }
      const job=await api('/api/douyin/submit',{submissionId});
      after?.(job);
      const state=publicationDisplayState(job);
      return {message:[states[state] ?? state, state==='scheduled' && job.scheduledAtBeijing ? `${job.scheduledAtBeijing}（北京时间）` : '',job.message].filter(Boolean).join(' · '),
        error:['failed','blocked','unknown'].includes(state)};
    }});
  }

  function previewModal(prepared) {
    const content=prepared.content;
    const media=[content.video,...(content.images ?? []),content.cover].filter(Boolean).map(peek);
    const desc=[
      `${prepared.account} · 抖音号 ${prepared.handle}`,
      `${labels[content.kind]} · ${content.title}`,
      `可见范围：${prepared.visibility || visibility[content.visibility]}`,
      `发布方式：${modes[prepared.mode] ?? prepared.mode}${prepared.scheduledAtBeijing ? ` · ${prepared.scheduledAtBeijing}（北京时间）` : ''}`,
    ];
    if(prepared.musicLabel) desc.push(`配乐：${prepared.musicLabel}`);
    if(content.summary) desc.push(`摘要：${content.summary}`);
    if(content.body || content.description) desc.push({text:content.body || content.description,className:'preview-body'});
    if(media.length) desc.push(`素材：${media.join('、')}`);
    if(content.topics.length) desc.push(`话题：${content.topics.map(topic=>`#${topic}`).join(' ')}`);
    if(prepared.localRequirements) desc.push(prepared.localRequirements);
    if(prepared.fallback) desc.push(prepared.fallback);
    confirmModal('核对发布预览',prepared,desc,job=>{
      const state=publicationDisplayState(job);
      message(byId('publish-feedback'),`${job.title} · ${states[state] ?? state}`);
    });
  }

  const {ensureWorksLoaded}=mountWorks({api,byId,message,action},confirmModal);

  async function openDraft(selected) {
    account.value=selected.account;
    await loadDrafts(selected.id);
    if(account.value===selected.account && draftPicker.value===selected.id) {
      fill(drafts.find(draft=>draft.id===selected.id));
      renderDraftCards();
      message(byId('publish-feedback'),'已从截图素材库创建图文草稿。');
    }
  }
  const stagingList=byId('staging-list');
  const stagingBadge=byId('staging-count-badge');
  const stagingFeedback=byId('staging-feedback');
  const stagingBatchAccount=byId('staging-batch-account');
  const stagingBatchMusic=byId('staging-batch-music');
  const stagingDispatchMode=byId('staging-dispatch-mode');
  const stagingStartAtInput=byId('staging-start-at');
  const stagingStaggerInput=byId('staging-stagger-minutes');
  const stagingSchedulePreview=byId('staging-schedule-preview');
  let stagingItems=[];
  let stagingLoad=0;
  let focusedStagingId=null;

  byId('staging-go-collection')?.addEventListener('click',()=>{ location.hash='collection'; });
  byId('staging-go-music')?.addEventListener('click',()=>{ location.hash='music'; });

  const toDatetimeLocal = iso => iso ? iso.slice(0, 16) : '';

  function populateMusicSelect(select, selectedPlan, options) {
    if(select) fillMusicOptions(select,musicLibraryTracks,musicLibraryEnabled,selectedPlan,options);
  }

  function formatBjLabel(ms) {
    return new Date(ms + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
  }

  let defaultStaggerStart = 0;
  function staggerTiming() {
    const mins=Math.max(1, Math.min(720, Math.trunc(Number(stagingStaggerInput?.value) || 30)));
    const rawStart=stagingStartAtInput?.value;
    const now=Date.now();
    if (defaultStaggerStart<=now) defaultStaggerStart=Math.ceil((now + 15 * 60_000) / 60_000) * 60_000;
    const startAt=rawStart ? formatDate(rawStart)
      : formatDate(new Date(defaultStaggerStart + 8 * 3600_000).toISOString().slice(0, 16));
    return { mins, startAt, startMs:Date.parse(startAt), mode:stagingDispatchMode?.value==='local' ? 'local' : 'auto' };
  }

  function updateStaggerPreview() {
    if(!stagingSchedulePreview) return;
    const count=stagingItems.length;
    if(!count) {
      stagingSchedulePreview.textContent='排期预览：待发配置台暂无作品。';
      return;
    }
    const { mins, startMs, mode }=staggerTiming();
    if(!Number.isFinite(startMs) || startMs<=Date.now()) {
      stagingSchedulePreview.textContent='排期预览：请选择未来的起始北京时间。';
      return;
    }
    const endMs=startMs + (count - 1) * mins * 60_000;
    const modeText=dispatchModes[mode];
    stagingSchedulePreview.textContent=count===1
      ? `排期预览：1 条作品 · ${formatBjLabel(startMs)}（北京时间） · ${modeText}`
      : `排期预览：${count} 条作品 · 每条间隔 ${mins} 分钟 · 第 1 条 ${formatBjLabel(startMs)} → 第 ${count} 条 ${formatBjLabel(endMs)}（北京时间） · ${modeText}`;
  }

  stagingStaggerInput?.addEventListener('input', updateStaggerPreview);
  stagingStartAtInput?.addEventListener('change', updateStaggerPreview);
  stagingDispatchMode?.addEventListener('change', updateStaggerPreview);
  for(const preset of document.querySelectorAll('#staging-interval-presets [data-stagger-min]')) {
    preset.addEventListener('click',()=>{
      if(stagingStaggerInput) stagingStaggerInput.value=preset.dataset.staggerMin;
      updateStaggerPreview();
    });
  }

  function renderStagingDesk() {
    if(!stagingList) return;
    if(stagingBadge) {
      stagingBadge.dataset.state=stagingItems.length ? 'ready' : 'idle';
      stagingBadge.textContent=`${stagingItems.length} 条待发`;
    }
    if(stagingBatchMusic) {
      const prev=stagingBatchMusic.value;
      populateMusicSelect(stagingBatchMusic, null, { includeKeep: true });
      if(prev && [...stagingBatchMusic.options].some(o=>o.value===prev)) stagingBatchMusic.value=prev;
    }
    updateStaggerPreview();
    stagingList.replaceChildren();
    if(!stagingItems.length) {
      stagingList.append(el('p','待发配置台为空。请先在「1.3 收藏管理」中编辑好作品文案与图片顺序，再点击「推送至发布管理」。','result-summary'));
      return;
    }

    for(const item of stagingItems) {
      const card=resultCard('staging-card');
      card.dataset.collectionId=item.id;
      const enabledImgs=(item.images ?? []).filter(img=>img.enabled);
      const cover=el('img',undefined,'staging-cover');
      if(enabledImgs[0]) {
        cover.src=colImgUrl(enabledImgs[0].path);
        cover.alt=item.title;
      } else {
        cover.hidden=true;
      }

      const bodyWrap=el('div',undefined,'staging-body');
      const head=el('header');
      const badges=el('div',undefined,'badge-row');
      const srcTag=el('span',item.sourceType==='blog' ? '原创 Blog' : 'X 采集','tag-badge');
      srcTag.dataset.tone=item.sourceType==='blog' ? 'ok' : 'info';
      const imgTag=el('span',`${enabledImgs.length} 张图`,'tag-badge');
      badges.append(srcTag,imgTag);
      head.append(el('strong',item.title),badges);

      const grid=el('div',undefined,'fields-grid');

      const accBox=el('div');
      const accSelect=el('select');
      copyAccountOptions(accSelect,account,item.publishPlan?.account || account.value);
      accBox.append(el('label','发布账号'),accSelect);

      const musBox=el('div');
      const musSelect=el('select');
      populateMusicSelect(musSelect, item.publishPlan?.music);
      musBox.append(el('label','本条配乐（来自配乐库）'),musSelect);

      const modeBox=el('div');
      const modeSelect=el('select');
      fillOptions(modeSelect,dispatchModes);
      modeSelect.value=item.publishPlan?.dispatchMode || 'now';
      modeBox.append(el('label','发布时机'),modeSelect);

      const timeBox=el('div');
      const timeInput=el('input');
      timeInput.type='datetime-local';
      timeInput.value=toDatetimeLocal(item.publishPlan?.scheduledAt);
      timeBox.hidden=modeSelect.value==='now';
      timeBox.append(el('label','定时时间（北京时间）'),timeInput);

      grid.append(accBox,musBox,modeBox,timeBox);

      const rowFeedback=el('p','','feedback');
      rowFeedback.setAttribute('role','status');

      const readPlan=()=>({
        account:accSelect.value,
        music:musicPlanFromValue(musSelect.value),
        dispatchMode:modeSelect.value,
        scheduledAt:modeSelect.value!=='now' ? formatDate(timeInput.value) ?? null : null,
      });
      let pendingPlan=Promise.resolve();
      const persistPlan=(plan)=>{
        const saved=pendingPlan.then(async()=>{
          const updated=await api(`/api/collection/${encodeURIComponent(item.id)}/plan`,plan);
          item.publishPlan=updated.publishPlan;
        });
        pendingPlan=saved.catch(()=>{});
        return saved;
      };
      const autosave=()=>void persistPlan(readPlan()).then(
        ()=>message(rowFeedback,'配置已自动保存。'),
        error=>message(rowFeedback,error.message,true),
      );

      accSelect.addEventListener('change',autosave);
      musSelect.addEventListener('change',autosave);
      modeSelect.addEventListener('change',()=>{
        timeBox.hidden=modeSelect.value==='now';
        autosave();
      });
      timeInput.addEventListener('change',autosave);

      const actions=el('div',undefined,'actions');
      actions.append(
        button('一键入队发布',()=>action(actions,rowFeedback,async()=>{
          const plan=readPlan();
          if(!plan.account) throw new Error('请先在设置中绑定抖音账号。');
          if(plan.dispatchMode!=='now' && (!plan.scheduledAt || Date.parse(plan.scheduledAt)<=Date.now())) {
            throw new Error('请选择未来的北京时间。');
          }
          confirmPublication({
            title:'核对发布任务',action,closeOnSuccess:true,
            rows:[`账号 ${plan.account} · ${visibility[item.publishPlan?.visibility] ?? '页面默认'}`,item.title,
              {text:item.body || '',className:'preview-body'},`素材：${enabledImgs.length} 张`,
              plan.scheduledAt ? `排期：${formatTime(plan.scheduledAt)}（北京时间）` : '立即发布',
              (item.topics ?? []).map(topic=>`#${topic}`).join(' ')].filter(Boolean),
            submit:async()=>{
              await persistPlan(plan);
              const res=await dispatchStaged([item.id]);
              publishQueue?.refresh();
              onStatusChanged?.();
              const result={message:`已加入发布队列（当前活跃 ${res.queue?.counts?.active ?? 1} 项）。`};
              message(stagingFeedback,result.message);
              return result;
            },
          });
          return {message:'请核对发布任务。'};
        }),'primary'),
        button('编辑文案',()=>action(actions,rowFeedback,async()=>{
          await editCollection?.(item.id,loadStagingDesk);
          return {message:''};
        }),'secondary'),
        button('返回收藏',()=>action(actions,stagingFeedback,async()=>{
          await api(`/api/collection/${encodeURIComponent(item.id)}/unstage`,{});
          removeStaged([item.id]);
          onStatusChanged?.();
          return {message:'已返回收藏，可在收藏管理继续编辑。'};
        }),'quiet'),
        button('删除素材',()=>{
          const impact=item.sourceType==='blog' ? '对应的原创 Blog 和收藏记录也会删除。' : 'X 素材会移入回收站，并从收藏管理移除。';
          if(!window.confirm(`删除「${item.title}」？${impact}`)) return;
          void action(actions,stagingFeedback,async()=>{
            await api(`/api/collection/${encodeURIComponent(item.id)}/delete`,{});
            removeStaged([item.id]);
            onStatusChanged?.();
            return {message:'已删除素材。'};
          });
        },'danger'),
      );

      bodyWrap.append(head,grid,actions,rowFeedback);
      card.append(cover,bodyWrap);
      stagingList.append(card);
    }
  }

  function removeStaged(ids) {
    stagingLoad++;
    stagingItems=stagingItems.filter(item=>!ids.includes(item.id));
    renderStagingDesk();
  }

  async function dispatchStaged(ids, plan) {
    const result=await api('/api/collection/dispatch',{ids,plan});
    removeStaged(result.removedIds ?? ids);
    return result;
  }

  async function loadStagingDesk(focusId) {
    if (focusId) focusedStagingId=focusId;
    const request=++stagingLoad;
    await loadMusicLibrary(false);
    try {
      const data=await api('/api/collection?stage=staging');
      if(request!==stagingLoad) return;
      stagingItems=data.items ?? [];
      renderStagingDesk();
      if(focusedStagingId) {
        stagingList.querySelector(`[data-collection-id="${CSS.escape(focusedStagingId)}"]`)?.scrollIntoView({block:'center'});
        focusedStagingId=null;
      }
    } catch(error) {
      if(request===stagingLoad && stagingFeedback) message(stagingFeedback,error.message,true);
    }
  }

  function buildBatchStaggerPayload() {
    const { mins, startAt, startMs, mode }=staggerTiming();
    if (!Number.isFinite(startMs) || startMs<=Date.now()) throw new Error('请选择未来的起始北京时间。');
    const music=stagingBatchMusic ? musicPlanFromValue(stagingBatchMusic.value) : undefined;
    return {
      ids:stagingItems.map(i=>i.id),
      account:stagingBatchAccount?.value || undefined,
      ...(music ? {music} : {}),
      dispatchMode:mode,
      staggerStartAt:startAt,
      staggerMinutes:mins,
    };
  }

  function confirmBatch(rows, submit) {
    confirmPublication({
      title:'核对批量发布任务',rows,action,closeOnSuccess:true,
      submit:async()=>{
        const result=await submit();
        publishQueue?.refresh();
        onStatusChanged?.();
        message(stagingFeedback,result.message);
        return result;
      },
    });
    return {message:'请核对批量发布任务。'};
  }

  byId('staging-stagger-dispatch')?.addEventListener('click',()=>action(byId('staging-toolbar'),stagingFeedback,async()=>{
    if(!stagingItems.length) throw new Error('待发配置台为空，请先从「1.3 收藏管理」推送作品。');
    const plan=buildBatchStaggerPayload();
    return confirmBatch([
      `${plan.ids.length} 条作品 · ${dispatchModes[plan.dispatchMode]} · 每条间隔 ${plan.staggerMinutes} 分钟`,
      ...stagingItems.map((item,index)=>`${formatTime(Date.parse(plan.staggerStartAt)+index*plan.staggerMinutes*60_000)}（北京时间） · ${item.title}`),
    ],async()=>{
      const {ids,...settings}=plan;
      const res=await dispatchStaged(ids,settings);
      return {message:`已按 ${plan.staggerMinutes} 分钟间隔排期并入队 ${res.tasks?.length ?? ids.length} 条作品。`};
    });
  }));

  byId('staging-apply-stagger')?.addEventListener('click',()=>action(byId('staging-toolbar'),stagingFeedback,async()=>{
    if(!stagingItems.length) throw new Error('待发配置台为空。');
    const plan=buildBatchStaggerPayload();
    await api('/api/collection/batch-plan', plan);
    await loadStagingDesk();
    return {message:`已为 ${plan.ids.length} 条待发作品预排错峰时间（每条间隔 ${plan.staggerMinutes} 分钟），核对无误后点击「按当前配置全部入队」即可。`};
  }));

  byId('staging-apply-now')?.addEventListener('click',()=>action(byId('staging-toolbar'),stagingFeedback,async()=>{
    if(!stagingItems.length) throw new Error('待发配置台为空。');
    const music=stagingBatchMusic ? musicPlanFromValue(stagingBatchMusic.value) : undefined;
    await api('/api/collection/batch-plan',{
      ids:stagingItems.map(i=>i.id),
      account:stagingBatchAccount?.value || undefined,
      ...(music ? {music} : {}),
      dispatchMode:'now',
    });
    await loadStagingDesk();
    return {message:`已将 ${stagingItems.length} 条待发作品设为立即发布。`};
  }));

  byId('staging-dispatch-all')?.addEventListener('click',()=>action(byId('staging-toolbar'),stagingFeedback,async()=>{
    if(!stagingItems.length) throw new Error('待发配置台为空，请先从「1.3 收藏管理」推送作品。');
    const ids=stagingItems.map(item=>item.id);
    return confirmBatch(stagingItems.map(item=>{
      const plan=item.publishPlan;
      const time=plan?.scheduledAt && plan.dispatchMode!=='now' ? formatTime(plan.scheduledAt) : '立即发布';
      return `${plan?.account || account.value} · ${item.title} · ${time}`;
    }),async()=>{
      const res=await dispatchStaged(ids);
      return {message:`已将 ${res.tasks?.length ?? ids.length} 条作品加入发布队列。`};
    });
  }));

  return {loadDrafts,loadMusicLibrary,loadStagingDesk,accountChanged,openDraft,ensureWorksLoaded};
}
