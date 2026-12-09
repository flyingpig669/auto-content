import { button, el, externalLink, formatTime, openModal, peek } from './workspace-ui.js';

const visibility = {platform_default:'页面默认',public:'公开',friends:'好友可见',private:'仅自己可见'};
const modes = {now:'立即发布',native:'抖音排期',local:'本机排期'};
const states = {preview:'待预览',confirmed:'已确认',queued:'等待本机执行',running:'正在提交',submitted:'已提交',scheduled:'抖音已排期',
  reviewing:'审核中',published:'已发布',failed:'失败',blocked:'需要处理',missed:'错过排期',unknown:'结果待核实',cancelled:'已取消',updated:'已改期'};
import { localRecordDeleteAction } from './work-records.js';

const labels = {article:'长文章',gallery:'多图图文',video:'视频'};
const douyinHosts=['www.douyin.com','douyin.com','creator.douyin.com'];
const formatDate = raw => raw ? `${raw.slice(0,16)}+08:00` : undefined;

async function upload(file) {
  const response=await fetch('/api/douyin/assets',{
    method:'POST',headers:{'content-type':'application/octet-stream','x-file-name':encodeURIComponent(file.name)},body:file,
  });
  const result=await response.json().catch(()=>null);
  if(!response.ok || !result) throw new Error(result?.error ?? `素材上传失败：${file.name}`);
  return result;
}

export function mountPublisher({api,byId,message,action,onStatusChanged,queue:publishQueue}) {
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
  const segmenter=typeof Intl?.Segmenter==='function' ? new Intl.Segmenter('zh',{granularity:'grapheme'}) : null;
  function truncateUtf16(text,max=20) {
    if(!segmenter) return text.slice(0,max).trim();
    let out='';
    for(const {segment} of segmenter.segment(text)) {
      if(out.length+segment.length>max) break;
      out+=segment;
    }
    return out.trim();
  }
  function updateTitleCounter() {
    if(!titleCounter) return;
    const len=titleInput.value.trim().length;
    const isGallery=kind.value==='gallery';
    const limit=isGallery ? 20 : 1000;
    titleCounter.textContent=isGallery ? `${len} / 20（UTF-16）` : `${len} 字`;
    const over=isGallery && len>limit;
    titleCounter.dataset.over=String(over);
    if(titleTrim) titleTrim.hidden=!over;
  }
  titleInput.addEventListener('input',updateTitleCounter);
  titleTrim?.addEventListener('click',()=>{
    titleInput.value=truncateUtf16(titleInput.value.trim(),20);
    updateTitleCounter();
  });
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
  let workGeneration=0;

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

  function refreshFields() {
    for(const group of form.querySelectorAll('[data-kind]')) group.hidden=!group.dataset.kind.split(' ').includes(kind.value);
    if(byId('publish-music-playlist-field')) {
      byId('publish-music-playlist-field').hidden=kind.value!=='gallery' || byId('publish-music-mode').value!=='playlist_random';
    }
    byId('publish-body-label').textContent=kind.value==='article'?'正文':'描述（可选）';
    byId('publish-body').required=kind.value==='article';
    updateTitleCounter();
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
      : `确定清空账号 ${identity} 下的全部 ${drafts.length} 条本地草稿吗？此操作无法撤销。`);
    const feedback=el('p','','feedback');
    feedback.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const confirm=button(single ? '确认删除草稿' : '确认清空全部草稿',()=>action(actions,feedback,async()=>{
      const result=await api('/api/douyin/drafts/delete',single ? {account:identity,draftId:currentId} : {account:identity});
      dialog.close();
      fill();
      await loadDrafts('');
      message(byId('draft-feedback'),single ? '已删除所选草稿。' : `已清空全部 ${result.removed} 条本地草稿。`);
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
    const settings={kind:type,title,visibility:byId('publish-visibility').value,
      topics:byId('publish-topics').value.split(/[\n,，]+/u).map(topic=>topic.trim().replace(/^#/u,'')).filter(Boolean)};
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
            const res=await publishQueue.enqueue({
              kind:'direct_publish',
              account:identity,
              draftId:id || undefined,
              content,
              scheduledAt,
              mode:publishMode==='local' ? 'local' : 'auto',
            });
            const activeCount=res.queue?.counts?.active ?? 1;
            return {message:`已加入发布队列（当前活跃 ${activeCount} 项），可在右下角浮窗或「发布队列」实时查看状态。`};
          }
          message(byId('publish-feedback'),'正在自动填表、自动配乐并提交…');
          const job=await api('/api/douyin/auto-publish',{account:identity,draftId:id || undefined,content,scheduledAt,mode:publishMode==='local'?'local':'auto'});
          await loadDrafts(job.draftId || id);
          const workUrl=job.work?.link || (job.work?.id ? `https://www.douyin.com/video/${job.work.id}` : '');
          const statusText=[states[job.state] ?? job.state,job.musicLabel,job.scheduledAtBeijing ? `排期 ${job.scheduledAtBeijing}` : '',workUrl ? `作品链接：${workUrl}` : '',job.message].filter(Boolean).join(' · ');
          return {message:statusText,error:['failed','blocked','unknown'].includes(job.state)};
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
    const {dialog,body}=openModal(title);
    const panel=el('div',undefined,'stack');
    for(const line of description) panel.append(el('p',line.text ?? line,line.className));
    const feedback=el('p',undefined,'feedback');
    feedback.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    let submissionId;
    let finished=false;
    const confirm=button('确认执行',()=>action(body,feedback,async()=>{
      if (finished) return {message:'操作已记录。'};
      if (!submissionId) {
        const approved=await api('/api/douyin/confirm',{previewId:preview.previewId});
        submissionId=approved.submissionId;
      }
      const job=await api('/api/douyin/submit',{submissionId});
      finished=true;
      confirm.hidden=true;
      after?.(job);
      return {message:[states[job.state] ?? job.state,job.message].filter(Boolean).join(' · '),
        error:['failed','blocked','unknown'].includes(job.state)};
    }),'primary');
    confirm.dataset.commit='';
    actions.append(confirm,button('关闭',()=>dialog.close()));
    body.append(panel,actions,feedback);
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
      message(byId('publish-feedback'),`${job.title} · ${states[job.state] ?? job.state}`);
    });
  }

  const worksForm=byId('works-form');
  const worksAccount=byId('works-account');
  const worksFilter=byId('works-filter');
  const worksSearch=byId('works-search');
  const worksList=byId('works-results');
  byId('works-open-queue')?.addEventListener('click',()=>{ location.hash='queue'; });
  let latestWorksResult=null;
  let latestWorksAccount='';

  function formatCountdown(isoOrBeijing) {
    if (!isoOrBeijing) return '';
    const normalized = isoOrBeijing.includes('T') ? isoOrBeijing : `${isoOrBeijing.replace(' ', 'T')}+08:00`;
    const target = Date.parse(normalized);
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

  function worksCard(title,detail,status,url,extraBadges=[]) {
    const node=el('article',undefined,'panel result-card');
    const head=el('header');
    const statusBadge=el('span',status,'status');
    if (['已发布','抖音已排期'].includes(status)) statusBadge.dataset.state='ready';
    head.append(el('strong',title),statusBadge);
    const original=url && externalLink('打开作品',url,douyinHosts);
    if(original) head.append(original);
    node.append(head);
    if(extraBadges.length) {
      const row=el('div',undefined,'badge-row');
      for(const b of extraBadges) row.append(b);
      node.append(row);
    }
    if(detail) node.append(el('p',detail,'meta'));
    return node;
  }

  function scheduleModal(accountName,target,title) {
    const {dialog,body}=openModal('管理排期');
    const input=el('input');
    input.type='datetime-local';
    input.id='new-schedule-time';
    const label=el('label','改期时间（北京时间）');
    label.htmlFor=input.id;
    const feedback=el('p',undefined,'feedback');
    const actions=el('div',undefined,'actions');
    const prepare=type=>action(body,feedback,async()=>{
      const scheduledAt=formatDate(input.value);
      if (type==='reschedule' && (!scheduledAt || Date.parse(scheduledAt)<=Date.now())) throw new Error('请选择未来的时间。');
      const next=await api('/api/douyin/schedule-change',{
        account:accountName,target,action:type==='cancel'?{type}:{type,scheduledAt},
      });
      const nextTitle=type==='cancel'?'核对取消排期':'核对排期修改';
      const rows=[`${next.account} · 抖音号 ${next.handle}`,next.title,`原排期：${next.beforeBeijing}（北京时间）`];
      if(next.afterBeijing) rows.push(`新排期：${next.afterBeijing}（北京时间）`);
      confirmModal(nextTitle,next,rows,()=>void loadWorks());
      return {message:'已生成预览。'};
    });
    actions.append(button('预览改期',()=>prepare('reschedule'),'primary'),button('预览取消排期',()=>prepare('cancel')),button('关闭',()=>dialog.close(),'quiet'));
    body.append(el('p',title),label,input,actions,feedback);
  }

  function renderWork(work,accountName) {
    const detail=[work.id ? `作品 ID ${work.id}` : '',work.scheduledAt ? `排期 ${formatTime(work.scheduledAt)}` : '',work.platformStatus]
      .filter(Boolean).join(' · ');
    const card=worksCard(work.title,detail,states[work.status] ?? work.status,work.link);
    if(work.id && work.status==='scheduled') {
      const actions=el('div',undefined,'actions');
      actions.append(button('管理排期',()=>scheduleModal(accountName,{type:'native',id:work.id},work.title)));
      card.append(actions);
    }
    return card;
  }
  function renderJob(job,accountName) {
    const detail=[modes[job.mode] ?? '',job.scheduledAtBeijing,job.message,job.receipt].filter(Boolean).join(' · ');
    const card=worksCard(job.title,detail,states[job.state] ?? job.state,job.work?.link);
    if(!job.submissionId) return card;
    const actions=el('div',undefined,'actions');
    const feedback=el('p',undefined,'feedback');
    actions.append(button('回查状态',()=>action(actions,feedback,async()=>{
      const latest=await api('/api/douyin/job',{submissionId:job.submissionId,refresh:true});
      if(latest.refreshError) return {message:latest.refreshError,error:true};
      card.replaceWith(renderJob(latest,accountName));
      return {message:'已回查。'};
    })));
    if(job.mode==='local' && job.state==='queued') {
      actions.append(button('管理排期',()=>scheduleModal(accountName,{type:'local',id:job.submissionId},job.title)));
    }
    card.append(actions,feedback);
    return card;
  }

  function renderWorksView() {
    if (!latestWorksResult) return;
    const result = latestWorksResult;
    const accountName = latestWorksAccount;
    const allWorks = result.works ?? [];
    const allJobs = result.jobs ?? [];

    const scheduledWorks = allWorks.filter(w => w.status === 'scheduled');
    const scheduledJobs = allJobs.filter(j => j.mode === 'local' && j.state === 'queued');
    const activeCount = allWorks.filter(w => w.status === 'reviewing').length
      + allJobs.filter(j => ['running', 'submitted', 'reviewing', 'confirmed'].includes(j.state)).length;
    const failedCount = allWorks.filter(w => w.status === 'failed').length
      + allJobs.filter(j => ['failed', 'blocked', 'missed', 'unknown'].includes(j.state)).length;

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
      if (filterMode === 'failed') return w.status === 'failed';
      return true;
    };
    const matchJobStatus = j => {
      if (filterMode === 'all') return true;
      if (filterMode === 'scheduled') return j.state === 'scheduled' || (j.mode === 'local' && j.state === 'queued');
      if (filterMode === 'active') return ['queued', 'running', 'submitted', 'reviewing', 'confirmed'].includes(j.state);
      if (filterMode === 'published') return j.state === 'published';
      if (filterMode === 'failed') return ['failed', 'blocked', 'missed', 'cancelled', 'unknown'].includes(j.state);
      return true;
    };

    const filteredWorks = allWorks.filter(w => matchesNeedle(w.title) && matchWorkStatus(w));
    const filteredJobs = allJobs.filter(j => matchesNeedle(j.title) && matchJobStatus(j));

    worksList.replaceChildren();

    // 1. 待执行排期时间轴（合并抖音原生排期 + 本机定时排期，按时间先后排序）
    const timelineEntries = [
      ...scheduledWorks.filter(w => matchesNeedle(w.title)).map(w => ({
        timeMs: Date.parse(w.scheduledAt || '') || Number.MAX_SAFE_INTEGER,
        timeText: w.scheduledAt ? formatTime(w.scheduledAt) : '待定',
        countdown: formatCountdown(w.scheduledAt),
        title: w.title,
        kind: '抖音原生排期',
        onManage: w.id ? () => scheduleModal(accountName, { type: 'native', id: w.id }, w.title) : null,
      })),
      ...scheduledJobs.filter(j => matchesNeedle(j.title)).map(j => ({
        timeMs: j.scheduledAt ?? Number.MAX_SAFE_INTEGER,
        timeText: j.scheduledAtBeijing || '本机排期',
        countdown: formatCountdown(j.scheduledAtBeijing),
        title: j.title,
        kind: '本机定时排期',
        onManage: j.submissionId ? () => scheduleModal(accountName, { type: 'local', id: j.submissionId }, j.title) : null,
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
        const card = worksCard(entry.title, `预计发布时间：${entry.timeText}（北京时间）`, '待发布', null, badges);
        if (entry.onManage) {
          const actions = el('div', undefined, 'actions');
          actions.append(button('调整排期', entry.onManage, 'secondary'));
          card.append(actions);
        }
        wrap.append(card);
        tlList.append(wrap);
      }
      tlSec.append(tlList);
      worksList.append(tlSec);
    }

    const worksSec=el('section',undefined,'works-section');
    worksSec.append(el('h2',`抖音作品（${filteredWorks.length}）`));
    for(const work of filteredWorks) worksSec.append(renderWork(work,accountName));
    if(!filteredWorks.length) worksSec.append(el('p',result.works ? '当前筛选下没有平台作品。' : '暂未取得平台作品。','result-summary'));

    const jobsSec=el('section',undefined,'works-section');
    jobsSec.append(el('h2',`发布与排期任务（${filteredJobs.length}）`));
    const deletion=localRecordDeleteAction({
      account:accountName, jobs:filteredJobs, api, action, status:byId('works-feedback'),
      reload:()=>worksAccount.value===accountName ? loadWorks() : undefined,
    });
    if(deletion) jobsSec.append(deletion);
    for(const job of filteredJobs) jobsSec.append(renderJob(job,accountName));
    if(!filteredJobs.length) jobsSec.append(el('p','当前筛选下没有本机任务。','result-summary'));
    worksList.append(worksSec,jobsSec);
  }

  worksFilter?.addEventListener('change', renderWorksView);
  worksSearch?.addEventListener('input', renderWorksView);

  async function loadWorks() {
    const accountName=worksAccount.value;
    const generation=++workGeneration;
    if(!accountName){message(byId('works-feedback'),'请先在设置中绑定账号。',true);return;}
    worksList.replaceChildren();
    message(byId('works-feedback'),'正在读取创作者中心和本机任务…');
    try {
      const result=await api('/api/douyin/works',{account:accountName,page:Number(byId('works-page').value)});
      if(generation!==workGeneration) return;
      latestWorksResult = result;
      latestWorksAccount = accountName;
      message(byId('works-feedback'),result.refreshError ?? `已加载 ${result.works?.length ?? 0} 条平台作品、${result.jobs.length} 条本机任务。`,Boolean(result.refreshError));
      renderWorksView();
    } catch(error) {
      if(generation===workGeneration) message(byId('works-feedback'),error.message,true);
    }
  }
  let worksAutoLoaded=false;
  function ensureWorksLoaded() {
    if(!worksAutoLoaded && worksAccount.value) {
      worksAutoLoaded=true;
      void loadWorks();
    }
  }
  worksForm.addEventListener('submit',event=>{event.preventDefault();worksAutoLoaded=true;void loadWorks();});
  worksAccount.addEventListener('change',()=>{
    workGeneration++;
    worksAutoLoaded=false;
    worksList.replaceChildren();
    message(byId('works-feedback'),'');
    if(location.hash==='#works' && worksAccount.value) ensureWorksLoaded();
  });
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

  byId('staging-go-collection')?.addEventListener('click',()=>{ location.hash='collection'; });
  byId('staging-go-music')?.addEventListener('click',()=>{ location.hash='music'; });

  const colImgUrl = p => `/api/collection/image?path=${encodeURIComponent(p)}`;
  const toDatetimeLocal = iso => iso ? iso.slice(0, 16) : '';

  function populateMusicSelect(select, selectedPlan, { includeKeep = false } = {}) {
    if(!select) return;
    select.replaceChildren();
    if(includeKeep) {
      select.append(new Option('沿用每条作品当前配乐（不覆盖）', '__keep__'));
    }
    select.append(new Option(
      musicLibraryEnabled.length
        ? `${includeKeep ? '全部改用' : ''}配乐库已启用随机（${musicLibraryEnabled.length} 首）`
        : '配乐库随机（暂无已启用曲目，将自动查历史配乐）',
      '__random__',
    ));
    select.append(new Option(includeKeep ? '全部不配乐' : '不配乐', '__none__'));
    const srcText={history:'历史',favorite:'收藏',manual:'手动'};
    for(const t of musicLibraryTracks) {
      select.append(new Option(`♪ ${t.title}（${srcText[t.source] ?? '曲库'}）`, `track:${t.title}`));
    }
    if(includeKeep && !selectedPlan) select.value='__keep__';
    else if(selectedPlan?.mode==='none') select.value='__none__';
    else if(selectedPlan?.mode==='library_single' && selectedPlan.trackTitle) {
      const target=`track:${selectedPlan.trackTitle}`;
      if(![...select.options].some(o=>o.value===target)) {
        select.append(new Option(`♪ ${selectedPlan.trackTitle}`, target));
      }
      select.value=target;
    } else select.value='__random__';
  }

  function musicPlanFromValue(val) {
    if(!val || val==='__keep__') return undefined;
    if(val==='__none__') return {mode:'none',onMissing:'skip'};
    if(val.startsWith('track:')) return {mode:'library_single',trackTitle:val.slice(6),onMissing:'fail'};
    return {mode:'library_random',onMissing:'skip'};
  }

  function formatBjLabel(ms) {
    return new Date(ms + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
  }

  function updateStaggerPreview() {
    if(!stagingSchedulePreview) return;
    const count=stagingItems.length;
    if(!count) {
      stagingSchedulePreview.textContent='排期预览：待发配置台暂无作品。';
      return;
    }
    const mins=Math.max(1, Number(stagingStaggerInput?.value) || 30);
    const rawStart=stagingStartAtInput?.value;
    const startMs=rawStart ? Date.parse(`${rawStart.slice(0,16)}+08:00`) : Date.now() + 15 * 60_000;
    if(!Number.isFinite(startMs)) {
      stagingSchedulePreview.textContent='排期预览：请选择有效的起始北京时间。';
      return;
    }
    const endMs=startMs + (count - 1) * mins * 60_000;
    const modeText=stagingDispatchMode?.value==='local' ? '本机定时排期' : '优先抖音排期（2小时内自动本机定时）';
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
      const card=el('article',undefined,'panel result-card staging-card');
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
      for(const opt of account.options) accSelect.add(new Option(opt.text,opt.value));
      accSelect.value=item.publishPlan?.account || account.value || '';
      accBox.append(el('label','发布账号'),accSelect);

      const musBox=el('div');
      const musSelect=el('select');
      populateMusicSelect(musSelect, item.publishPlan?.music);
      musBox.append(el('label','本条配乐（来自配乐库）'),musSelect);

      const modeBox=el('div');
      const modeSelect=el('select');
      modeSelect.add(new Option('立即发布','now'));
      modeSelect.add(new Option('优先抖音排期','auto'));
      modeSelect.add(new Option('本机定时排期','local'));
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

      const persistPlan=async()=>{
        const dispatchMode=modeSelect.value;
        const scheduledAt=dispatchMode!=='now' && timeInput.value ? formatDate(timeInput.value) : null;
        try {
          const updated=await api(`/api/collection/${encodeURIComponent(item.id)}/plan`,{
            account:accSelect.value,
            music:musicPlanFromValue(musSelect.value),
            dispatchMode,
            scheduledAt,
          });
          item.publishPlan=updated.publishPlan;
          message(rowFeedback,'配置已自动保存。');
        } catch(error) {
          message(rowFeedback,error.message,true);
        }
      };

      accSelect.addEventListener('change',()=>void persistPlan());
      musSelect.addEventListener('change',()=>void persistPlan());
      modeSelect.addEventListener('change',()=>{
        timeBox.hidden=modeSelect.value==='now';
        void persistPlan();
      });
      timeInput.addEventListener('change',()=>void persistPlan());

      const actions=el('div',undefined,'actions');
      actions.append(
        button('一键入队发布',()=>action(actions,rowFeedback,async()=>{
          await persistPlan();
          const res=await api('/api/collection/dispatch',{ids:[item.id]});
          publishQueue?.refresh();
          onStatusChanged?.();
          return {message:`已加入实时发布队列（当前活跃 ${res.queue?.counts?.active ?? 1} 项），请在下方队列查看实时进度。`};
        }),'primary'),
        button('退回收藏管理',()=>action(actions,rowFeedback,async()=>{
          await api(`/api/collection/${encodeURIComponent(item.id)}/stage`,{stage:'collected'});
          await loadStagingDesk();
          onStatusChanged?.();
          return {message:'已退回收藏管理。'};
        }),'quiet'),
      );

      bodyWrap.append(head,grid,actions,rowFeedback);
      card.append(cover,bodyWrap);
      stagingList.append(card);
    }
  }

  async function loadStagingDesk() {
    await loadMusicLibrary(false);
    try {
      const data=await api('/api/collection?stage=staging');
      stagingItems=data.items ?? [];
      renderStagingDesk();
    } catch(error) {
      if(stagingFeedback) message(stagingFeedback,error.message,true);
    }
  }

  function buildBatchStaggerPayload() {
    const mins=Math.max(1, Math.min(720, Number(stagingStaggerInput?.value) || 30));
    const startAt=stagingStartAtInput?.value ? formatDate(stagingStartAtInput.value) : undefined;
    const mode=stagingDispatchMode?.value==='local' ? 'local' : 'auto';
    const music=stagingBatchMusic ? musicPlanFromValue(stagingBatchMusic.value) : undefined;
    return {
      ids:stagingItems.map(i=>i.id),
      account:stagingBatchAccount?.value || undefined,
      ...(music ? {music} : {}),
      dispatchMode:mode,
      ...(startAt ? {staggerStartAt:startAt} : {}),
      staggerMinutes:mins,
    };
  }

  byId('staging-stagger-dispatch')?.addEventListener('click',()=>action(byId('staging-toolbar'),stagingFeedback,async()=>{
    if(!stagingItems.length) throw new Error('待发配置台为空，请先从「1.3 收藏管理」推送作品。');
    const plan=buildBatchStaggerPayload();
    const planned=await api('/api/collection/batch-plan', plan);
    await loadStagingDesk();
    const res=await api('/api/collection/dispatch',{ids:plan.ids});
    publishQueue?.refresh();
    onStatusChanged?.();
    const firstAt=planned.updated?.[0]?.publishPlan?.scheduledAt;
    const lastAt=planned.updated?.[planned.updated.length-1]?.publishPlan?.scheduledAt;
    const span=firstAt && lastAt && firstAt!==lastAt
      ? `（${formatTime(firstAt)} → ${formatTime(lastAt)}）`
      : firstAt ? `（${formatTime(firstAt)}）` : '';
    return {message:`已按每条间隔 ${plan.staggerMinutes} 分钟排期并一键入队 ${res.tasks?.length ?? plan.ids.length} 条作品${span}，请看下方实时队列进度！`};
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
    const res=await api('/api/collection/dispatch',{ids:stagingItems.map(i=>i.id)});
    publishQueue?.refresh();
    onStatusChanged?.();
    return {message:`已将全部 ${res.tasks?.length ?? stagingItems.length} 条作品压入实时发布队列，请看下方进度条！`};
  }));

  return {loadDrafts,loadMusicLibrary,loadStagingDesk,accountChanged,openDraft,ensureWorksLoaded};
}
