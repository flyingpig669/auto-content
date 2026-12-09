import { chromeBridge } from './chrome-x.js';
import { sampleChromeSearch } from './x-search.js';
import { button, el, externalLink, formatTime, openModal, resultCard } from './workspace-ui.js';

const stateLabel={unread:'未读',reviewed:'已看',archived:'归档'};
const xHosts=['x.com','twitter.com','www.x.com','www.twitter.com','mobile.twitter.com'];
const parts = text => [...new Set(text.split(/[\n,，;；]+/u).map(value=>value.trim()).filter(Boolean))];

export function mountDiscovery({api,byId,message,action},archives) {
  const search=byId('search-form');
  const resultList=byId('search-results');
  const terms=byId('search-terms');
  const searchTerms=()=>parts(terms.value.replaceAll('、','，'));
  const showTerms=()=>{
    const words=searchTerms();
    byId('search-term-preview').textContent=words.length
      ? `识别到 ${words.length} 个关键词 · ${words.join(' / ')}`
      : '用换行、逗号或顿号分隔关键词。短语内的空格会保留。';
  };
  terms.addEventListener('input',showTerms);
  showTerms();
  const login=byId('x-login');
  const check=byId('x-session-check');
  const browserMode=byId('x-browser-mode');
  browserMode.value=localStorage.getItem('x-browser-mode')==='normal' ? 'normal' : 'dedicated';
  const sessionState=byId('x-session-state');
  const loginMessage=byId('x-login-result');
  let loginWatch=0;
  let sessionRequest=0;
  const library=byId('library-form');
  const list=byId('library-results');
  let offset=0;
  let libraryRequest=0;
  function showSession(result) {
    sessionState.dataset.state=result.state==='connected' ? 'ready' : 'idle';
    sessionState.textContent=({connected:'已登录',needs_login:'等待登录',unavailable:'访问失败',browser_busy:'等待退出 Chrome',not_checked:'未检查'})[result.state] ?? '未检查';
    message(loginMessage,result.message,['unavailable','browser_busy'].includes(result.state));
  }
  async function readSession(verify=false) {
    const request=++sessionRequest;
    try {
      let result;
      if(browserMode.value==='normal') {
        const connected=await chromeBridge('status');
        result=connected.connected ? {state:'connected',message:connected.handle
          ? `常用 Chrome 已连接 @${connected.handle}，可以搜索。` : '常用 Chrome 的 X 标签页已连接。'}
          : {state:'needs_login',message:'请在已授权的常用 Chrome X 标签页完成登录。'};
      } else result=await api('/api/trends/session',{verify});
      if(request===sessionRequest) showSession(result);
      return result.state;
    } catch(error) {
      if(request===sessionRequest && (verify || browserMode.value==='normal')) showSession({state:'unavailable',message:error.message});
      return 'unavailable';
    }
  }
  function watchLogin(watch,until) {
    window.setTimeout(async()=>{
      if(watch!==loginWatch || Date.now()>until) return;
      const state=await readSession();
      if(watch===loginWatch && (state==='needs_login' || state==='not_checked')) watchLogin(watch,until);
    },2500);
  }
  async function loginAction(open) {
    const watch=++loginWatch;
    login.disabled=true;
    check.disabled=true;
    message(loginMessage,open?'正在打开 X 登录页…':'正在检查 X 登录状态…');
    try {
      let state;
      if (open) {
        const request=++sessionRequest;
        const result=await api('/api/trends/browser',{});
        if(request===sessionRequest) showSession(result);
        state=result.state;
      } else state=await readSession(true);
      if (state==='needs_login' || state==='not_checked') watchLogin(watch,Date.now()+180_000);
    } catch(error) {
      if (await readSession() !== 'browser_busy') showSession({state:'unavailable',message:error.message});
    } finally {
      login.disabled=false;
      check.disabled=false;
    }
  }
  function applyBrowserMode() {
    loginWatch++;
    login.hidden=browserMode.value==='normal';
    void readSession();
  }
  login.addEventListener('click',()=>loginAction(true));
  check.addEventListener('click',()=>loginAction(false));
  browserMode.addEventListener('change',()=>{
    localStorage.setItem('x-browser-mode',browserMode.value);
    applyBrowserMode();
  });
  applyBrowserMode();

  const batchForm=byId('x-batch-form');
  const batchInput=byId('x-batch-links');
  const batchFeedback=byId('x-batch-feedback');
  const batchResults=byId('x-batch-results');
  batchForm.addEventListener('submit',event=>{
    event.preventDefault();
    void action(batchForm,batchFeedback,async()=>{
      const links=batchInput.value.trim();
      const mode=browserMode.value;
      batchResults.replaceChildren();
      batchResults.hidden=true;
      if(!links) throw new Error('请输入至少一条 X 原帖链接。');
      const {posts,invalid,duplicates}=await api('/api/trends/archives/resolve-links',{links});
      batchResults.hidden=false;
      for(const entry of invalid) batchResults.append(el('li',`无效原帖链接 · ${entry}`));
      let captured=0;
      let existing=0;
      let failed=0;
      for(const [index,post] of posts.entries()) {
        const row=el('li');
        const original=externalLink(`原帖 ${post.id}`,post.url,xHosts);
        if(original) row.append(original);
        const status=el('span');
        row.append(status);
        batchResults.append(row);
        let available=post.archived;
        if(available) {
          existing++;
          status.textContent=' · 已在素材库';
        } else {
          try {
            await archives.captureOne(post.url,step=>{
              message(batchFeedback,`第 ${index+1}/${posts.length} 条 · ${step}`);
            },mode);
            captured++;
            available=true;
            status.textContent=' · 已截图入库';
          } catch(error) {
            failed++;
            status.textContent=` · 采集失败：${error.message}`;
          }
        }
        if(available) {
          row.append(' ',button('查看素材',()=>action(row,batchFeedback,async()=>{
            await archives.view(post.id);
            return {message:''};
          }),'quiet'));
        }
      }
      const summary=[`新入库 ${captured} 条`];
      if(existing) summary.push(`已入库 ${existing} 条`);
      if(duplicates) summary.push(`去重 ${duplicates} 条`);
      if(invalid.length) summary.push(`无效链接 ${invalid.length} 条`);
      if(failed) summary.push(`采集失败 ${failed} 条`);
      return {message:summary.join(' · '),error:failed>0 || invalid.length>0};
    });
  });

  function collectProfile() {
    const values = new FormData(search);
    const keywords = searchTerms();
    const profile = {
      browserMode: browserMode.value === 'normal' ? 'normal' : 'dedicated',
      keywords,
      hours: Number(values.get('hours')) || 24,
      sort: values.get('sort') || 'hot',
      minEngagement: Math.max(0, Number(values.get('minEngagement')) || 0),
      language: values.get('language')?.trim() || '',
      concurrency: Number(values.get('concurrency')) || 2,
      limit: Math.min(50, Math.max(1, Number(values.get('limit')) || 20)),
      excludeKeywords: parts(values.get('excludeKeywords') || ''),
      fromAccount: values.get('fromAccount')?.trim() || '',
      toAccount: values.get('toAccount')?.trim() || '',
      media: values.get('media')?.trim() || '',
      excludeReplies: values.has('excludeReplies'),
      excludeReposts: values.has('excludeReposts'),
      excludeLinks: values.has('excludeLinks'),
    };
    for (const name of ['minLikes', 'minReposts', 'minReplies']) {
      if (values.get(name)) profile[name] = Math.max(0, Number(values.get(name)));
    }
    return profile;
  }

  function applySavedProfile(profile) {
    if (!profile?.keywords?.length) return;
    if (profile.browserMode) {
      browserMode.value = profile.browserMode === 'normal' ? 'normal' : 'dedicated';
      localStorage.setItem('x-browser-mode', browserMode.value);
      applyBrowserMode();
    }
    terms.value = profile.keywords.join('\n');
    showTerms();
    const radio = search.querySelector(`input[name="hours"][value="${profile.hours}"]`);
    if (radio) radio.checked = true;
    byId('search-sort').value = profile.sort || 'hot';
    byId('search-min').value = String(profile.minEngagement ?? 0);
    byId('search-language').value = profile.language ?? '';
    byId('search-concurrency').value = String(profile.concurrency ?? 2);
    if ([...byId('search-limit').options].some(opt => opt.value === String(profile.limit))) {
      byId('search-limit').value = String(profile.limit);
    }
    byId('search-excluded').value = (profile.excludeKeywords ?? []).join('\n');
    byId('search-from').value = profile.fromAccount ?? '';
    byId('search-to').value = profile.toAccount ?? '';
    byId('search-likes').value = profile.minLikes !== undefined ? String(profile.minLikes) : '';
    byId('search-reposts').value = profile.minReposts !== undefined ? String(profile.minReposts) : '';
    byId('search-replies').value = profile.minReplies !== undefined ? String(profile.minReplies) : '';
    byId('search-media').value = profile.media ?? '';
    for (const name of ['excludeReplies', 'excludeReposts', 'excludeLinks']) {
      const box = search.querySelector(`input[name="${name}"]`);
      if (box) box.checked = Boolean(profile[name]);
    }
  }

  void api('/api/trends/search-profile').then(data => {
    if (data?.available && data.profile?.keywords?.length) applySavedProfile(data.profile);
  }).catch(() => {});

  byId('search-save-profile')?.addEventListener('click', () => {
    void action(search, byId('search-feedback'), async () => {
      const profile = collectProfile();
      if (!profile.keywords.length || profile.keywords.length > 10 || profile.keywords.some(word => word.length > 70)) {
        throw new Error('请输入 1 到 10 个关键词，每个最多 70 个字符。');
      }
      await api('/api/trends/search-profile', profile);
      return { message: `已保存 ${profile.keywords.length} 个关键词及筛选条件，全自动发布将直接复用。` };
    });
  });

  search.addEventListener('submit',event=>{
    event.preventDefault();
    const values=new FormData(search);
    const selectedMode=browserMode.value;
    void archives.startDetector();
    void action(search,byId('search-feedback'),async()=>{
      resultList.replaceChildren();
      archives.resetSearch();
      const keywords=searchTerms();
      if (!keywords.length || keywords.length>10 || keywords.some(word=>word.length>70)) {
        throw new Error('请输入 1 到 10 个关键词，每个最多 70 个字符。');
      }
      const previous={keywords,hours:Number(values.get('hours')),
        sort:values.get('sort'),minEngagement:Number(values.get('minEngagement')),limit:Number(values.get('limit')),
        concurrency:Number(values.get('concurrency'))};
      for(const name of ['language','fromAccount','toAccount','media']) {
        const value=values.get(name)?.trim();
        if(value) previous[name]=value;
      }
      for(const name of ['minLikes','minReposts','minReplies']) {
        if(values.get(name)) previous[name]=Number(values.get(name));
      }
      for(const name of ['excludeReplies','excludeReposts','excludeLinks']) {
        if(values.has(name)) previous[name]=true;
      }
      const excluded=parts(values.get('excludeKeywords'));
      if(excluded.length) previous.excludeKeywords=excluded;
      void api('/api/trends/search-profile', collectProfile()).catch(() => {});
      let response;
      if(selectedMode==='normal'){
        try {
          const { sample, failures, total, concurrency } = await sampleChromeSearch(api, previous, {
            onProgress: ({ finished, total, active }) => message(byId('search-feedback'),
              `已完成 ${finished}/${total} · ${active.length ? '正在搜索 '+active.join(' / ') : '正在合并结果'}`),
          });
          response = await api('/api/trends/chrome-results', sample);
          response = { ...response, searched: sample.batches.length, total, failures, concurrency };
        } finally {void readSession();}
      } else {
        message(byId('search-feedback'),`正在搜索 ${keywords.length} 个关键词…`);
        response=await api('/api/trends/search',previous).finally(()=>{void readSession();});
      }
      const summary=el('p',`找到 ${response.matched} 条符合条件的帖子，展示 ${response.results.length} 条。`,'result-summary');
      resultList.append(summary);
      if(response.total>1) resultList.append(el('p',`已逐个查询 ${response.searched}/${response.total} 个关键词，结果已去重。`,'result-summary'));
      if(response.total>1) {
        if(response.concurrency>1) resultList.append(el('p',`使用 ${response.concurrency} 个 X 标签页并发搜索。`,'result-summary'));
        else if(previous.concurrency>1 && selectedMode==='normal') {
          resultList.append(el('p','本次使用 1 个 X 标签页。可在其他已登录的 X 标签页点击扩展图标以开启并发。','result-summary'));
        }
        const progress=el('ul',undefined,'result-summary');
        const failures=new Map((response.failures ?? []).map(failure=>[failure.keyword,failure.message]));
        for(const item of response.keywordResults ?? []) {
          progress.append(el('li',item.matches===null
            ? `「${item.keyword}」· ${failures.get(item.keyword) ?? '未完成'}`
            : `「${item.keyword}」· ${item.matches} 条符合条件的帖子`));
        }
        resultList.append(progress);
      }
      for(const failure of response.total>1 ? [] : response.failures ?? []) {
        resultList.append(el('p',`「${failure.keyword}」搜索失败 · ${failure.message}`,'result-summary'));
      }
      if(!response.results.length){
        const overview=el('p',response.sampled===0 ? 'X 没有返回可读取的帖子。' :
          `已读取 ${response.sampled} 条 X 帖子，其中 ${response.inWindow} 条在最近 ${previous.hours} 小时内，${response.matched} 条达到当前互动数要求。`,'result-summary');
        resultList.append(overview);
        if(response.inWindow>0 && previous.minEngagement>0 && response.withHeat<response.inWindow) {
          resultList.append(el('p',`时间范围内有 ${response.inWindow-response.withHeat} 条帖子缺少可读取的互动数。`,'result-summary'));
        }
        const links=el('div',undefined,'actions');
        for(const item of response.searchLinks ?? []) {
          const link=externalLink(`在 X 搜索「${item.keyword}」`,item.url,xHosts);
          if(link) links.append(link);
        }
        if(links.childElementCount) resultList.append(links);
      }
      const captures=[];
      for (const post of response.results) {
        const article=resultCard();
        const head=el('header');
        const original=externalLink('打开原帖',post.url,xHosts);
        head.append(el('strong',`@${post.author}`),el('span',formatTime(post.publishedAt),'meta'));
        if(original) head.append(original);
        const stats=Object.entries({点赞:post.metrics.likes,转发:post.metrics.reposts,回复:post.metrics.replies,浏览:post.metrics.impressions})
          .map(([label,count])=>`${label} ${count == null ? '—' : count.toLocaleString('zh-CN')}`).join(' · ');
        const actions=el('div',undefined,'actions');
        actions.append(button('收藏',()=>bookmarkModal({url:post.url,label:post.snippet.slice(0,80)}),'primary'));
        const matchedTerms=el('p',post.matchedKeywords?.length ? `命中关键词 · ${post.matchedKeywords.join(' · ')}` : '搜索摘要未识别到匹配词','meta');
        article.append(head);
        if(post.searchKeywords?.length) article.append(el('p',`通过关键词搜到 · ${post.searchKeywords.join(' · ')}`,'meta'));
        article.append(matchedTerms,el('p',post.snippet || '打开原帖查看媒体内容。'),el('p',`热度 ${post.engagement ?? '未知'} · ${stats}`,'meta'),actions);
        resultList.append(article);
        captures.push(archives.attach(post,article,selectedMode,keywords,matchedTerms));
      }
      if(captures.length) message(byId('search-feedback'),`正在归档 ${captures.length} 条搜索结果…`);
      await Promise.allSettled(captures);
      return {message:response.basis};
    });
  });

  async function loadLibrary(next=0) {
    const generation=++libraryRequest;
    const values=new FormData(library);
    const query={offset:next,limit:20};
    for(const key of ['keyword','tag','state']) {
      const value=values.get(key)?.trim();
      if(value) query[key]=value;
    }
    try {
      const [response, existingArchives]=await Promise.all([
        api('/api/trends/library',query),
        api('/api/trends/archives').catch(()=>[]),
      ]);
      if(generation!==libraryRequest) return;
      const archivedIds=new Set((existingArchives ?? []).map(item=>item.id));
      offset=next;
      message(byId('library-feedback'),'');
      list.replaceChildren();
      byId('library-pages').replaceChildren();
      if(!response.items.length) list.append(el('p','该筛选下还没有收藏。','result-summary'));
      for(const saved of response.items) {
        const card=resultCard();
        const head=el('header');
        head.append(el('strong',saved.label || saved.url),el('span',stateLabel[saved.state] ?? saved.state,'status'));
        const badgeRow=el('div',undefined,'badge-row');
        const inArchives=archivedIds.has(saved.id);
        const archBadge=el('span',inArchives ? '已入素材库' : '未抓取截图','tag-badge');
        archBadge.dataset.tone=inArchives ? 'ok' : 'warn';
        badgeRow.append(archBadge);
        const actions=el('div',undefined,'actions');
        const cardFeedback=el('p','','feedback');
        cardFeedback.setAttribute('role','status');
        if(inArchives) {
          actions.append(button('查看素材',()=>action(actions,cardFeedback,async()=>{
            await archives.view(saved.id);
            return {message:''};
          }),'primary'));
        } else {
          actions.append(button('抓取入素材库',()=>action(actions,cardFeedback,async()=>{
            const archived=await archives.captureOne(saved.url,text=>message(cardFeedback,text),browserMode.value);
            await loadLibrary(offset);
            return {message:`已截取 ${archived.originals.length} 张原图${archived.translated?.length ? ` + ${archived.translated.length} 张中文图` : ''}并入库。`};
          }),'primary'));
        }
        const original=externalLink('打开原帖',saved.url,xHosts);
        if(original) actions.append(original);
        actions.append(button('编辑',()=>bookmarkModal(saved)),button('移除',()=>removeModal(saved),'quiet'));
        card.append(head,badgeRow);
        if(saved.tags.length) card.append(el('p',saved.tags.join(' · '),'meta'));
        if(saved.notes) card.append(el('p',saved.notes));
        card.append(actions,cardFeedback);
        list.append(card);
      }
      if(next>0) byId('library-pages').append(button('上一页',()=>loadLibrary(Math.max(0,next-20))));
      if(response.nextOffset!=null) byId('library-pages').append(button('下一页',()=>loadLibrary(response.nextOffset)));
    } catch(error) {
      if(generation===libraryRequest) message(byId('library-feedback'),error.message,true);
    }
  }

  function field(form,title,name,value,max,type='text') {
    const label=el('label',title);
    const input=el(type==='textarea' ? 'textarea' : 'input');
    if(type!=='textarea') input.type=type;
    input.name=name;
    input.maxLength=max;
    input.value=value ?? '';
    label.htmlFor=`bookmark-${name}`;
    input.id=label.htmlFor;
    form.append(label,input);
    return input;
  }
  function bookmarkModal(bookmark={}) {
    const {dialog,body}=openModal(bookmark.id ? '编辑收藏' : '收藏 X 帖子');
    const form=el('form');
    const url=field(form,'原帖链接','url',bookmark.url,500,'url');
    url.required=true;
    url.readOnly=Boolean(bookmark.id);
    const label=field(form,'标题或摘要','label',bookmark.label,160);
    const tags=field(form,'标签（逗号分隔）','tags',bookmark.tags?.join(', '),800);
    const notes=field(form,'备注','notes',bookmark.notes,2000,'textarea');
    const select=el('select');
    const state=el('label','状态');
    select.id='bookmark-state';
    state.htmlFor=select.id;
    for(const [key,title] of Object.entries(stateLabel)) select.append(new Option(title,key));
    select.value=bookmark.state ?? 'unread';
    const feedback=el('p',undefined,'feedback');
    feedback.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const save=el('button','保存收藏','button primary');
    save.type='submit';
    save.dataset.commit='';
    actions.append(save,button('关闭',()=>dialog.close()));
    form.append(state,select,actions,feedback);
    form.addEventListener('submit',event=>{
      event.preventDefault();
      void action(form,feedback,async()=>{
        await api('/api/trends/save',{url:url.value,label:label.value,tags:parts(tags.value),notes:notes.value,state:select.value});
        dialog.close();
        if(location.hash==='#library') await loadLibrary(offset);
        else message(byId('search-feedback'),'已保存到收藏库。');
        return {message:'已保存。'};
      });
    });
    body.append(form);
  }
  function removeModal(saved) {
    const {dialog,body}=openModal('移除收藏');
    const feedback=el('p',undefined,'feedback');
    const actions=el('div',undefined,'actions');
    const remove=button('确认移除',()=>action(body,feedback,async()=>{
      await api('/api/trends/remove',{id:saved.id});
      dialog.close();
      await loadLibrary(offset);
      return {message:'已移除。'};
    }),'primary');
    remove.dataset.commit='';
    actions.append(remove,button('取消',()=>dialog.close()));
    body.append(el('p',saved.label || saved.url),actions,feedback);
  }
  library.addEventListener('submit',event=>{event.preventDefault();void loadLibrary();});
  byId('bookmark-new').addEventListener('click',()=>bookmarkModal());
  byId('library-clear')?.addEventListener('click',()=>{
    const {dialog,body}=openModal('一键清空收藏库');
    const prompt=el('p','确定删除收藏库中的全部收藏吗？此操作无法撤销。');
    const feedback=el('p','','feedback');
    feedback.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const confirm=button('确认清空全部收藏',()=>action(actions,feedback,async()=>{
      const result=await api('/api/trends/library/clear',{});
      dialog.close();
      await loadLibrary(0);
      message(byId('library-feedback'),result.removed ? `已清空全部 ${result.removed} 条收藏。` : '收藏库已经是空的。');
      return {message:''};
    }),'danger');
    confirm.dataset.commit='';
    actions.append(confirm,button('取消',()=>dialog.close()));
    body.append(prompt,actions,feedback);
  });
  return {loadLibrary};
}
