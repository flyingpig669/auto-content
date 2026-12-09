import { confirmPublication, copyAccountOptions, publicationStates } from './publishing-ui.js';
import { button, el, externalLink, formatTime, mediaThumbnail, modalActions, openModal, resultCard } from './workspace-ui.js';

const base='/api/trends/archives';
const endpoint=(id,action='')=>`${base}/${id}${action ? '/'+action : ''}`;
const file=(id,name,trashed=false)=>endpoint(id,(trashed ? 'trash-file/' : 'file/')+encodeURIComponent(name));
const tagsFrom=value=>[...new Set(value.split(/[,，\n]/u).map(tag=>tag.trim()).filter(Boolean))];

let detector;
const translators=new Map();
function startDetector() {
  if(!globalThis.LanguageDetector) return Promise.resolve(null);
  detector ??= LanguageDetector.create({signal:AbortSignal.timeout(60_000)}).catch(()=>{
    detector=undefined;
    return null;
  });
  return detector;
}

function normalizeLanguage(value) {
  const code=value.toLowerCase().split('-')[0];
  return /^[a-z]{2}$/u.test(code) && !['xx','in','tl'].includes(code) ? code : ({in:'id',iw:'he'}[code] ?? '');
}
async function sourceLanguage(item) {
  const explicit=normalizeLanguage(item.language);
  if(explicit) return explicit;
  const text=item.text.replace(/https?:\/\/\S+|[@#]\S+/gu,'');
  if(/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) return 'ja';
  if(/\p{Script=Hangul}/u.test(text)) return 'ko';
  const model=await startDetector();
  const [guess]=await model?.detect(text.slice(0,2000)).catch(()=>[]) ?? [];
  if(guess?.confidence>=0.65) return normalizeLanguage(guess.detectedLanguage);
  return '';
}

function translator(language,progress) {
  if(!globalThis.Translator) throw new Error('当前浏览器没有本机翻译功能。可用桌面 Chrome 重试，或编辑中文文案。');
  if(!translators.has(language)) {
    const model=Translator.create({sourceLanguage:language,targetLanguage:'zh',signal:AbortSignal.timeout(90_000),
      monitor(monitor) {
        monitor.addEventListener('downloadprogress',event=>progress(`正在下载 ${language} → 简体中文语言包 · ${Math.round(event.loaded*100)}%`));
      },
    }).catch(error=>{
      translators.delete(language);
      if(error.name==='NotSupportedError') throw new Error('Chrome 不支持这个语言的本机翻译，可手动填写译文。');
      throw new Error('本机语言包尚未就绪。请点击「翻译文案」重试，或手动填写译文。');
    });
    translators.set(language,model);
  }
  return translators.get(language);
}

async function translateText(model,text) {
  const lines=text.split('\n');
  const result=[];
  let group='';
  const flush=async()=>{
    if(group.trim()) {
      const output=await model.translate(group,{signal:AbortSignal.timeout(30_000)});
      if(!output.trim()) throw new Error('本机翻译没有返回文案，请重试。');
      result.push(output);
    }
    group='';
  };
  for(const line of lines){
    const chars=Array.from(line);
    if(!line.trim()) {await flush();result.push('');continue;}
    for(let start=0;start<chars.length;start+=1500){
      const chunk=chars.slice(start,start+1500).join('');
      if(group.length+chunk.length>3000) await flush();
      group+=group ? '\n'+chunk : chunk;
    }
  }
  await flush();
  return result.join('\n').trim();
}

function thumbnail(id,name,alt,trashed) {
  return mediaThumbnail(file(id,name,trashed),alt);
}

export function mountArchives({api,byId,message,action,onStatusChanged,queue:publishQueue,xCapture},onDraft) {
  const feedback=byId('archive-feedback');
  const list=byId('archive-results');
  const filter=byId('archive-tag-filter');
  const statusFilter=byId('archive-status-filter');
  const summaryBadge=byId('archive-summary');
  const bilingualBanner=byId('archive-bilingual-banner');
  const bilingualHint=byId('archive-bilingual-hint');
  const pages=byId('archive-pages');
  const trashToggle=byId('archive-trash');
  const clearButton=byId('archive-clear');
  const searchUpdates=new Map();
  let showingTrash=false;
  let items=[];
  let publishedIds=new Set();
  let bilingualPolicy={imageMode:'auto',maxTotalImages:9};
  byId('archive-bilingual-edit')?.addEventListener('click',()=>{ location.hash='automation'; });
  function formatPolicyHint(policy) {
    const mode=policy?.imageMode ?? 'auto';
    const max=policy?.maxTotalImages ?? 9;
    if(mode==='chinese_only') return '当前发图策略：仅发中文翻译截图（只发中文图，不附带英文原图）。如需中英双图可随时切换。';
    if(mode==='original_only') return '当前发图策略：仅发原版截图（不附带中文翻译截图）。';
    if(mode==='both') return '当前发图策略：中英双图都发（中文在前、原版在后）。';
    return `当前发图策略：智能双图（中文在前 + 原版在后；合计超过 ${max} 张时自动仅留中文图）。`;
  }
  function predictPublishImages(item) {
    const orig=item.originals?.length ?? 0;
    const zh=item.translated?.length ?? 0;
    const mode=bilingualPolicy?.imageMode ?? 'auto';
    const max=bilingualPolicy?.maxTotalImages ?? 9;
    if(!zh) return isChineseArchive(item) ? `将发：中文原图 ${orig} 张` : `将发：原版 ${orig} 张（未补中文图）`;
    if(mode==='chinese_only') return `将发：仅中文 ${zh} 张`;
    if(mode==='original_only') return `将发：仅原版 ${orig} 张`;
    if(mode==='both') return `将发：中文 ${zh} + 原版 ${orig} 张`;
    return zh+orig<=max ? `将发：中文 ${zh} + 原版 ${orig} 张` : `将发：仅中文 ${zh} 张（超 ${max} 张上限）`;
  }
  let offset=0;
  let generation=0;
  let queue=Promise.resolve();
  let translationQueue=Promise.resolve();

  function isChineseArchive(item) {
    const lang=String(item.language ?? '').trim().toLowerCase();
    if(/^zh(?:[-_]|$)/u.test(lang)) return true;
    if(lang && !['und','zxx','qme','qht','art'].includes(lang)) return false;
    return item.translation==='chinese';
  }
  function langTag(item) {
    const lang=String(item.language ?? '').trim().toUpperCase();
    if(lang.startsWith('ZH') || item.translation==='chinese') return '中文';
    return lang || '外文';
  }
  async function backfillChineseShot(item, progress) {
    const count = await xCapture.backfill(item.id, progress);
    await load(false);
    onStatusChanged?.();
    return { message: `已补齐 ${count} 张中文截图与简体文案。` };
  }

  async function captureOne(url, progress, mode='normal') {
    const saved = await xCapture.capture(url, progress, mode);
    onStatusChanged?.();
    return saved;
  }

  async function createChinese(item,progress,auto=false){
    const path=endpoint(item.id,auto ? 'translation-auto' : 'translation');
    if(!item.text.trim()) return api(path,{kind:'media',text:''});
    const explicit=normalizeLanguage(item.language);
    if(explicit==='zh') return api(path,{kind:'chinese',text:item.text});
    // 优先调用本机后端自动翻译（大模型或免费翻译兜底，无需 Chrome 语言包）
    try {
      progress?.('正在自动翻译为简体中文…');
      const translated=await api('/api/trends/translate-text',{text:item.text,language:item.language || ''});
      if(translated?.text) {
        return api(path,{kind:translated.provider==='chinese' ? 'chinese' : 'machine',text:translated.text});
      }
    } catch { /* 回退到 Chrome 本机语言包 */ }
    const language=explicit || await sourceLanguage(item);
    if(language==='zh') return api(path,{kind:'chinese',text:item.text});
    if(!language) throw new Error('暂未识别原帖语言，可手动填写简体中文文案。');
    const engine=await translator(language,progress);
    return api(path,{kind:'machine',text:await translateText(engine,item.text)});
  }

  function preview(target,item,all=false,trashed=false) {
    const group=el('div',undefined,'archive-shots');
    const translated=item.translated ?? [];
    if(translated.length) {
      if(all) group.append(el('h3',`X 中文翻译截图（${translated.length} 张）`));
      const zhStrip=el('div',undefined,'archive-strip');
      for(const [index,name] of (all ? translated : translated.slice(0,1)).entries()) {
        zhStrip.append(thumbnail(item.id,name,`中文 ${index+1} / ${translated.length}`,trashed));
      }
      group.append(zhStrip);
    }
    if(all && translated.length) group.append(el('h3',`原版截图（${item.originals.length} 张）`));
    const strip=el('div',undefined,'archive-strip');
    for(const [index,name] of (all ? item.originals : item.originals.slice(0,1)).entries()) {
      strip.append(thumbnail(item.id,name,`原版 ${index+1} / ${item.originals.length}`,trashed));
    }
    group.append(strip);
    target.append(group);
  }

  function confirmRemoval(item,permanent=false,back) {
    const {dialog,body}=openModal(permanent ? '永久删除素材' : '删除素材');
    const title=item.authorName || '@'+item.author;
    const prompt=el('p',permanent
      ? '永久删除「'+title+'」的所有截图和文案？此操作无法撤销。'
      : '将「'+title+'」的截图、文案和标签移到回收站？');
    const info=el('p','','feedback');
    info.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const confirm=button(permanent ? '确认永久删除' : '确认移到回收站',()=>action(actions,info,async()=>{
      await api(endpoint(item.id,permanent ? 'purge' : 'delete'),{});
      searchUpdates.get(item.id)?.(permanent ? 'purged' : 'trashed');
      dialog.close();
      await refreshIfVisible();
      message(feedback,permanent ? '素材已永久删除。' : '素材已移到回收站。');
      return {message:''};
    }),'danger');
    confirm.dataset.commit='';
    actions.append(confirm,button('取消',()=>back ? back() : dialog.close()));
    body.append(prompt,actions,info);
  }

  function confirmArchivePublish(item, account, status) {
    if (!account) throw new Error('请先在设置中绑定抖音账号。');
    confirmPublication({
      title:'核对 X 素材发布',action,closeOnSuccess:true,
      rows:[`账号 ${account}`,item.translation?.text || item.text || item.excerpt || `@${item.author}`,
        `素材：${predictPublishImages(item)}`,'发布方式：立即发布，按保存的发布模板和配乐设置执行。'],
      submit:async()=>{
        if (publishQueue) {
          const res=await publishQueue.enqueue({kind:'archive_publish',archiveId:item.id,account});
          const result={message:`已加入发布队列（当前活跃 ${res.queue?.counts?.active ?? 1} 项）。`};
          message(status,result.message);
          return result;
        }
        const job=await api(endpoint(item.id,'auto-publish'),{account});
        await load(false);
        onStatusChanged?.();
        const result={message:[job.title,publicationStates[job.state] ?? job.state,job.musicLabel,job.message].filter(Boolean).join(' · '),
          error:['failed','blocked','unknown'].includes(job.state)};
        message(status,result.message,result.error);
        return result;
      },
    });
    return {message:'请核对发布任务。'};
  }

  function details(item,notice='') {
    const {dialog,body}=openModal(item.authorName || `@${item.author}`,{size:'editor'});
    body.classList.add('archive-detail');
    const top=el('div',undefined,'actions');
    top.append(el('span',`@${item.author} · ${formatTime(item.publishedAt)}`,'meta'));
    const original=externalLink('打开原帖',item.url,['x.com']);
    if(original) top.append(original);
    const copy=el('a','文案 TXT','link');
    copy.href=file(item.id,'文案.txt');
    copy.download='文案.txt';
    top.append(copy);
    const info=el('p',notice,'feedback');
    info.setAttribute('role','status');
    top.append(button('打开文件夹',()=>action(top,info,async()=>{
      await api(endpoint(item.id,'open'),{});
      return {message:'已在 Finder 打开素材文件夹。'};
    })),button('删除素材',()=>confirmRemoval(item,false,()=>details(item)),'danger'),button('关闭',()=>dialog.close()));
    body.append(top,info);
    if(item.searchKeywords?.length) body.append(el('p',`通过关键词搜到 · ${item.searchKeywords.join(' · ')}`,'meta'));
    if(item.matchedKeywords?.length) body.append(el('p',`命中关键词 · ${item.matchedKeywords.join(' · ')}`,'meta'));
    preview(body,item,true);
    const tagForm=el('form');
    const tags=el('input');
    tags.id='archive-item-tags';
    tags.value=item.tags.join('，');
    tags.maxLength=840;
    const tagLabel=el('label','标签（用逗号分隔）');
    tagLabel.htmlFor=tags.id;
    const tagSave=el('button','保存标签','button secondary');
    tagSave.type='submit';
    tagForm.append(tagLabel,tags,tagSave);
    tagForm.addEventListener('submit',event=>{
      event.preventDefault();
      void action(tagForm,info,async()=>{
        item=await api(endpoint(item.id,'tags'),{tags:tagsFrom(tags.value)});
        await refreshIfVisible();
        return {message:'标签已保存。'};
      });
    });
    body.append(tagForm);

    const editor=el('form');
    const label=el('label','简体中文文案');
    label.htmlFor='archive-translation';
    const field=el('textarea');
    field.id=label.htmlFor;
    field.rows=5;
    field.maxLength=80000;
    field.value=item.translation?.text ?? '';
    const generate=button(item.translation ? '重新翻译文案' : '翻译文案',()=>{
      void action(editor,info,async()=>{
        const progress=text=>message(info,text);
        item=await createChinese(item,progress);
        if(dialog.open && body.contains(editor)) details(item,'简体中文文案已保存。');
        await refreshIfVisible();
        return {message:'简体中文文案已保存。'};
      });
    });
    const save=el('button','保存文案','button primary');
    save.type='submit';
    save.dataset.commit='';
    const editActions=el('div',undefined,'actions');
    editActions.append(generate,save);
    editor.append(label,field,editActions);
    editor.addEventListener('submit',event=>{
      event.preventDefault();
      void action(editor,info,async()=>{
        if(!field.value.trim()) throw new Error('请输入简体中文文案。');
        item=await api(endpoint(item.id,'translation'),{kind:'manual',text:field.value.trim()});
        if(dialog.open && body.contains(editor)) details(item,'简体中文文案已保存。');
        await refreshIfVisible();
        return {message:'简体中文文案已保存。'};
      });
    });
    body.append(editor);
    if(item.originals.length) {
      const draft=el('form');
      const account=el('select');
      account.id='archive-draft-account';
      const accountLabel=el('label','抖音账号');
      accountLabel.htmlFor=account.id;
      const source=byId('publish-account');
      copyAccountOptions(account,source);
      const saveDraft=el('button','用原版截图创建抖音图文草稿','button secondary');
      saveDraft.type='submit';
      saveDraft.value='draft';
      saveDraft.dataset.commit='';
      const autoPublish=el('button','一键自动配乐并直发','button primary');
      autoPublish.type='submit';
      autoPublish.value='auto';
      autoPublish.dataset.commit='';
      const draftActions=modalActions();
      draftActions.append(saveDraft,autoPublish);
      draft.append(el('p',`${formatPolicyHint(bilingualPolicy)} 本条${predictPublishImages(item)}。`,'meta'),accountLabel,account,draftActions);
      draft.addEventListener('submit',event=>{
        event.preventDefault();
        const isAuto=event.submitter?.value==='auto';
        void action(draft,info,async()=>{
          if(!account.value) throw new Error('请先在设置中绑定抖音账号。');
          if(isAuto) return confirmArchivePublish(item,account.value,info);
          const saved=await api(endpoint(item.id,'draft'),{account:account.value});
          dialog.close();
          onDraft(account.value,saved.id);
          return {message:'图文草稿已创建。'};
        });
      });
      body.append(draft);
    }
  }

  function renderList() {
    if(!list || !filter) return;
    const needle=filter.value.trim().toLowerCase();
    const stateMode=showingTrash ? 'all' : (statusFilter?.value || 'all');
    const results=items.filter(item=>{
      if(needle) {
        const hay=[...item.tags,item.author,item.authorName,item.excerpt,...(item.matchedKeywords ?? [])].join(' ').toLowerCase();
        if(!hay.includes(needle)) return false;
      }
      if(stateMode==='published') return publishedIds.has(item.id);
      if(stateMode==='pending') return !publishedIds.has(item.id);
      if(stateMode==='missing_zh') return !isChineseArchive(item) && !(item.translated?.length);
      return true;
    });
    if(summaryBadge) {
      if(showingTrash) {
        summaryBadge.dataset.state='idle';
        summaryBadge.textContent=`回收站 ${items.length} 条`;
      } else {
        const pubCount=items.filter(item=>publishedIds.has(item.id)).length;
        const pendingCount=items.length-pubCount;
        summaryBadge.dataset.state=pendingCount ? 'ready' : 'idle';
        summaryBadge.textContent=`共 ${items.length} 条 · 待发 ${pendingCount} · 已发 ${pubCount}`;
      }
    }
    offset=Math.min(offset,Math.max(0,Math.ceil(results.length/12)-1)*12);
    const cards=results.slice(offset,offset+12);
    list.replaceChildren();
    pages.replaceChildren();
    if(!cards.length) list.append(el('p',(needle || stateMode!=='all') ? '当前筛选条件下没有匹配的素材。' : showingTrash ? '回收站为空。' : '搜索 X 后，帖子截图会显示在这里。','result-summary'));
    for(const item of cards){
      const card=resultCard('archive-card');
      const head=el('header');
      head.append(el('strong',item.authorName || `@${item.author}`),el('span',formatTime(item.publishedAt),'meta'));
      card.append(head);
      if(!showingTrash) {
        const badges=el('div',undefined,'badge-row');
        const langBadge=el('span',langTag(item),'tag-badge');
        langBadge.dataset.tone=isChineseArchive(item) ? 'ok' : 'info';
        badges.append(langBadge);
        const zhCount=item.translated?.length ?? 0;
        const origCount=item.originals?.length ?? 0;
        const shotBadge=el('span',zhCount ? `中文 ${zhCount} · 原版 ${origCount}` : `原版 ${origCount}`,'tag-badge');
        shotBadge.dataset.tone=(!isChineseArchive(item) && !zhCount) ? 'warn' : 'ok';
        badges.append(shotBadge);
        const pub=publishedIds.has(item.id);
        const pubBadge=el('span',pub ? '已发布' : '待发布','tag-badge');
        pubBadge.dataset.tone=pub ? 'ok' : 'info';
        badges.append(pubBadge);
        const willSend=el('span',predictPublishImages(item),'tag-badge');
        willSend.dataset.tone=(!isChineseArchive(item) && !zhCount) ? 'warn' : 'info';
        badges.append(willSend);
        card.append(badges);
      }
      if(item.excerpt) card.append(el('p',item.excerpt,'archive-excerpt'));
      if(item.searchKeywords?.length) card.append(el('p',`通过关键词搜到 · ${item.searchKeywords.join(' · ')}`,'meta'));
      if(item.matchedKeywords.length) card.append(el('p',`命中关键词 · ${item.matchedKeywords.join(' · ')}`,'meta'));
      if(item.tags.length) card.append(el('p',item.tags.join(' · '),'meta'));
      preview(card,item,false,showingTrash);
      const buttons=el('div',undefined,'actions');
      const status=el('p','','feedback');
      if(showingTrash) {
        const copy=el('a','文案 TXT','link');
        copy.href=file(item.id,'文案.txt',true);
        copy.download='文案.txt';
        buttons.append(copy,button('恢复素材',()=>action(buttons,status,async()=>{
          await api(endpoint(item.id,'restore'),{});
          searchUpdates.get(item.id)?.(null);
          await load(false);
          onStatusChanged?.();
          message(feedback,'素材已恢复到素材库。');
          return {message:''};
        })),button('永久删除',()=>confirmRemoval(item,true),'danger'));
      } else {
        buttons.append(button('查看全部截图',()=>action(buttons,status,async()=>{
          await view(item.id);
          return {message:''};
        })));
        if(!isChineseArchive(item) && !(item.translated?.length)) {
          buttons.append(button('补截中文图',()=>action(buttons,status,()=>backfillChineseShot(item,text=>message(status,text))),'secondary'));
        }
        buttons.append(button('一键发布',()=>action(buttons,status,async()=>
          confirmArchivePublish(item,byId('publish-account')?.value,status)),'primary'),button('打开文件夹',()=>action(buttons,status,async()=>{
          await api(endpoint(item.id,'open'),{});
          return {message:'已在 Finder 打开素材文件夹。'};
        })),button('删除素材',()=>confirmRemoval(item),'danger'));
      }
      card.append(buttons,status);
      list.append(card);
    }
    if(offset>0) pages.append(button('上一页',()=>{offset=Math.max(0,offset-12);renderList();}));
    if(offset+12<results.length) pages.append(button('下一页',()=>{offset+=12;renderList();}));
  }

  async function load(reset=true){
    const request=++generation;
    if(reset) offset=0;
    try {
      const [next, autoStatus]=await Promise.all([
        api(showingTrash ? base+'/trash' : base),
        showingTrash ? Promise.resolve(null) : api('/api/automation/status').catch(()=>null),
      ]);
      if(request!==generation) return;
      items=next;
      if(autoStatus?.publishedIds) publishedIds=new Set(autoStatus.publishedIds);
      if(autoStatus?.rule?.bilingual) bilingualPolicy=autoStatus.rule.bilingual;
      if(bilingualBanner && bilingualHint) {
        bilingualBanner.hidden=showingTrash || !autoStatus?.available;
        if(!bilingualBanner.hidden) bilingualHint.textContent=formatPolicyHint(bilingualPolicy);
      }
      renderList();
      message(feedback,'');
    } catch(error) {
      if(request===generation) message(feedback,error.message,true);
    }
  }
  function refreshIfVisible(){if(location.hash==='#archives') return load(false);}
  trashToggle?.addEventListener('click',()=>{
    showingTrash=!showingTrash;
    trashToggle.textContent=showingTrash ? '返回素材库' : '查看回收站';
    trashToggle.setAttribute('aria-pressed',String(showingTrash));
    byId('archive-heading').textContent=showingTrash ? '素材回收站' : '截图素材库';
    if(clearButton) clearButton.textContent=showingTrash ? '一键清空回收站' : '一键清空素材';
    list.replaceChildren();
    pages.replaceChildren();
    void load();
  });
  clearButton?.addEventListener('click',()=>{
    if(!items.length) {
      message(feedback,showingTrash ? '回收站已经是空的。' : '素材库已经是空的。');
      return;
    }
    const permanent=showingTrash;
    const {dialog,body}=openModal(permanent ? '一键清空回收站' : '一键清空素材库');
    const prompt=el('p',permanent
      ? `确定永久删除回收站中的全部 ${items.length} 条素材吗？此操作无法撤销。`
      : `确定将素材库中的全部 ${items.length} 条素材移到回收站吗？`);
    const info=el('p','','feedback');
    info.setAttribute('role','status');
    const actions=el('div',undefined,'actions');
    const confirm=button(permanent ? '确认永久清空' : '确认全部移到回收站',()=>action(actions,info,async()=>{
      const result=await api('/api/trends/archives/clear',{permanent});
      for(const item of items) searchUpdates.get(item.id)?.(permanent ? 'purged' : 'trashed');
      dialog.close();
      await load(true);
      message(feedback,permanent ? `已永久清空回收站（共 ${result.removed} 条）。` : `已将全部 ${result.removed} 条素材移到回收站。`);
      return {message:''};
    }),'danger');
    confirm.dataset.commit='';
    actions.append(confirm,button('取消',()=>dialog.close()));
    body.append(prompt,actions,info);
  });
  byId('archive-filter')?.addEventListener('submit',event=>{event.preventDefault();offset=0;renderList();});
  statusFilter?.addEventListener('change',()=>{offset=0;renderList();});
  byId('archive-translate-all')?.addEventListener('click',()=>action(byId('archive-tools'),feedback,async()=>{
    message(feedback,'正在调用后端翻译引擎批量翻译未译素材…');
    const result=await api('/api/trends/archives/translate-all',{});
    await load(false);
    return {
      message:`批量翻译完成：新增翻译 ${result.translated} 条，已跳过 ${result.skipped} 条${result.failed ? `，失败 ${result.failed} 条` : ''}。`,
      error:result.failed>0 && result.translated===0,
    };
  }));

  async function view(id) {
    const {item,deleted}=await api(endpoint(id));
    if(deleted) throw new Error('这条帖子的素材已删除。');
    if(!item) throw new Error('这条帖子还没有完成归档。');
    details(item);
  }
  function attach(post,target,mode,keywords,matchedTerms) {
    const actions=el('div',undefined,'actions');
    const status=el('p','等待截取原帖…','feedback');
    status.setAttribute('role','status');
    const thumbnails=el('div',undefined,'archive-search-shots');
    let current;
    let removedState;
    const retry=button('重试归档',()=>schedule());
    retry.hidden=true;
    const show=button('预览与标签',()=>action(actions,status,async()=>{
      await view(post.id);
      return {message:''};
    }));
    const folder=button('打开文件夹',()=>action(actions,status,async()=>{
      await api(endpoint(post.id,'open'),{});
      return {message:'已在 Finder 打开素材文件夹。'};
    }));
    const toCollection=el('a','前往收藏管理','button secondary');
    toCollection.href='#collection';
    show.hidden=folder.hidden=toCollection.hidden=true;
    const trashLink=el('a','打开收藏管理','link');
    trashLink.href='#collection';
    trashLink.hidden=true;
    actions.append(retry,show,toCollection,folder,trashLink);
    target.append(status,thumbnails,actions);

    const progress=text=>message(status,text);
    function display(item){
      if(removedState) return;
      current=item;
      trashLink.hidden=true;
      show.hidden=folder.hidden=toCollection.hidden=false;
      thumbnails.replaceChildren();
      preview(thumbnails,item);
    }
    function displayDeleted(state){
      removedState=state;
      current=undefined;
      retry.hidden=show.hidden=folder.hidden=toCollection.hidden=true;
      thumbnails.replaceChildren();
      trashLink.hidden=state!=='trashed';
      progress(state==='trashed' ? '素材已移到回收站。' : '素材已永久删除。');
    }
    searchUpdates.set(post.id,state=>{
      if(state) displayDeleted(state);
      else {removedState=undefined;void schedule();}
    });
    async function collect(){
      if(removedState) return;
      retry.hidden=true;
      try {
        progress('正在读取并截取 X 原帖…');
        let {item:existing,deleted}=await api(endpoint(post.id));
        if(removedState) return;
        if(!existing && deleted==='trashed') {
          await api(endpoint(post.id,'restore'),{});
          ({item:existing}=await api(endpoint(post.id)));
        }
        if(removedState) return;
        if(existing) display(existing);
        else {
          const saved=await xCapture.capture(post.url,progress,mode,()=>!removedState);
          if(saved) display(saved);
        }
        if(!current) return;
        try {
          const {matched}=await api(endpoint(post.id,'matches'),{keywords,snippet:post.snippet,searchKeywords:post.searchKeywords});
          matchedTerms.textContent=matched.length ? `命中关键词 · ${matched.join(' · ')}` : '原帖正文未识别到匹配词';
        } catch { /* Keep the match labels already found in the search result. */ }
        if(!current) return;
        progress(`已保存 ${current.originals.length} 张原版截图。`);
        if(!current.translation) {
          translationQueue=translationQueue.then(async()=>{
            try {
              if(!current) return;
              const {item:latest}=await api(endpoint(post.id));
              if(!latest) return;
              if(!latest.translation) await createChinese(latest,progress);
              if(!current) return;
              progress(`已保存 ${current.originals.length} 张原版截图和文案 TXT。`);
            } catch(error) {
              if(current) message(status,`原版截图已保存 · ${error.message}`);
            } finally {void refreshIfVisible();}
          });
        }
      } catch(error) {
        if(removedState) return;
        const hint=error.message==='未知的扩展请求。' ? '请到 Chrome 扩展管理页重新加载「内容助手」，再到 X 标签页授权。' : error.message;
        message(status,hint,true);
        retry.hidden=false;
      } finally {void refreshIfVisible();}
    }
    function schedule(){
      retry.hidden=true;
      const work=queue.then(collect);
      queue=work.catch(()=>{});
      return work;
    }
    return schedule();
  }
  return {load,attach,view,captureOne,startDetector,resetSearch:()=>searchUpdates.clear()};
}
