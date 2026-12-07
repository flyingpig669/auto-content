// Runs in the X document in either browser connection mode.
export function inspectPost(id, prepare=false) {
  if (!new RegExp('/status/'+id+'/?$','u').test(location.pathname)) return null;
  const articles=[...document.querySelectorAll('article[data-testid="tweet"]')];
  const article=articles.find(node=>[...node.querySelectorAll('time')].some(time=>
    new RegExp('/status/'+id+'/?$','u').test(time.closest('a')?.pathname ?? '')));
  if(!article) return null;
  const original=[...article.querySelectorAll('button,[role="button"],a')].find(node=>
    /^(show original|view original|显示原文|查看原文|原文を表示|原文を読む|顯示原文)$/iu.test(node.innerText.trim()));
  const more=[...article.querySelectorAll('[data-testid="tweet-text-show-more-link"]')].find(node=>
    !node.getAttribute('href') || node.pathname===location.pathname);
  if(prepare && (original || more)) {
    (original || more).click();
    return null;
  }
  if(original || more) return null;
  const time=[...article.querySelectorAll('time')].find(t=>
    new RegExp('/status/'+id+'/?$','u').test(t.closest('a')?.pathname ?? ''));
  const text=article.querySelector('[data-testid="tweetText"]');
  const name=article.querySelector('[data-testid="User-Name"] a');
  const raw=article.getBoundingClientRect();
  let height=raw.height;
  const actionBar=[...article.querySelectorAll('[role="group"]')].find(group=>
    group.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
  if(actionBar) {
    const trimmed=actionBar.getBoundingClientRect().top-raw.top;
    if(trimmed>=120 && trimmed<height) height=Math.ceil(trimmed);
  }
  const images=[...article.querySelectorAll('[data-testid="tweetPhoto"] img')];
  if(prepare) for(const image of images) if(image.loading==='lazy') image.loading='eager';
  return {text:text?.innerText.trim() ?? '',language:text?.getAttribute('lang') ?? '',
    authorName:name?.innerText.trim() ?? '',publishedAt:time?.dateTime ?? '',
    box:{x:raw.x+scrollX,y:raw.y+scrollY,width:raw.width,height}};
}
export function isChinesePost(language, text) {
  const lang = String(language ?? '').trim().toLowerCase();
  if (/^zh(?:[-_]|$)/u.test(lang)) return true;
  if (lang && !['und', 'zxx', 'qme', 'qht', 'art'].includes(lang)) return false;
  const body = String(text ?? '').replace(/https?:\/\/\S+|@\w+|#\S+/gu, '').trim();
  if (!body) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af]/u.test(body)) return false;
  const han = (body.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (body.match(/[A-Za-z]/gu) ?? []).length;
  return han >= 4 && han >= latin;
}
export function clickTranslatePost(id) {
  if (!new RegExp('/status/' + id + '/?$', 'u').test(location.pathname)) return { clicked: false, beforeText: '' };
  const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
  const article = articles.find(node => [...node.querySelectorAll('time')].some(time =>
    new RegExp('/status/' + id + '/?$', 'u').test(time.closest('a')?.pathname ?? '')));
  if (!article) return { clicked: false, beforeText: '' };
  const beforeText = article.querySelector('[data-testid="tweetText"]')?.innerText.trim() ?? '';
  const pattern = /(translate\s+(?:post|tweet|with\s+grok)|翻译帖子|翻译推文|翻译此帖|查看翻译|翻譯貼文|翻譯推文|ポストを翻訳|由\s*grok\s*翻译)/iu;
  const button = [...article.querySelectorAll('button,[role="button"],a')].find(node => {
    if (node.tagName === 'A' && /^https?:/i.test(node.getAttribute('href') || '')) return false;
    const label = (node.innerText || node.getAttribute('aria-label') || '').replace(/\s+/gu, ' ').trim();
    return Boolean(label && label.length <= 28 && pattern.test(label));
  });
  if (!button) return { clicked: false, beforeText };
  button.click();
  return { clicked: true, beforeText };
}
export function inspectTranslatedPost(id, beforeText = '') {
  if (!new RegExp('/status/' + id + '/?$', 'u').test(location.pathname)) return null;
  const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
  const article = articles.find(node => [...node.querySelectorAll('time')].some(time =>
    new RegExp('/status/' + id + '/?$', 'u').test(time.closest('a')?.pathname ?? '')));
  if (!article) return null;
  const texts = [...article.querySelectorAll('[data-testid="tweetText"]')]
    .map(node => node.innerText.trim()).filter(Boolean);
  const hasToggle = [...article.querySelectorAll('button,[role="button"],a,span')].some(node =>
    /^(show original|view original|显示原文|查看原文|原文を表示|顯示原文|translated from|translated by|翻译自|由.+翻译)/iu.test((node.innerText || '').trim()));
  const latest = texts[texts.length - 1] ?? '';
  const changed = Boolean(latest && latest !== beforeText) || texts.length > 1;
  if (!hasToggle && !changed) return null;
  const raw = article.getBoundingClientRect();
  let height = raw.height;
  const actionBar = [...article.querySelectorAll('[role="group"]')].find(group =>
    group.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
  if (actionBar) {
    const trimmed = actionBar.getBoundingClientRect().top - raw.top;
    if (trimmed >= 120 && trimmed < height) height = Math.ceil(trimmed);
  }
  return {
    translatedText: changed ? latest : '',
    box: { x: raw.x + scrollX, y: raw.y + scrollY, width: raw.width, height },
  };
}
export function applyChineseText(id, zhText) {
  if (!zhText || !new RegExp('/status/' + id + '/?$', 'u').test(location.pathname)) return null;
  const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
  const article = articles.find(node => [...node.querySelectorAll('time')].some(time =>
    new RegExp('/status/' + id + '/?$', 'u').test(time.closest('a')?.pathname ?? '')));
  if (!article) return null;
  const textNode = article.querySelector('[data-testid="tweetText"]');
  if (!textNode) return null;
  textNode.innerText = zhText;
  textNode.setAttribute('lang', 'zh-CN');
  const raw = article.getBoundingClientRect();
  let height = raw.height;
  const actionBar = [...article.querySelectorAll('[role="group"]')].find(group =>
    group.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
  if (actionBar) {
    const trimmed = actionBar.getBoundingClientRect().top - raw.top;
    if (trimmed >= 120 && trimmed < height) height = Math.ceil(trimmed);
  }
  return { box: { x: raw.x + scrollX, y: raw.y + scrollY, width: raw.width, height } };
}
export function scrollPost(y) {
  window.scrollTo({top:y,behavior:'instant'});
  return {scrollX,scrollY,width:innerWidth,height:innerHeight};
}
export function screenshotSlices(box,height) {
  const maxViewport = Math.floor(height) - 72;
  const size = Math.min(maxViewport, Math.floor(box.width * 1.6));
  if(size<100) throw new Error('X 页面可用截图区域过小，请放大窗口。');
  const overlap=24;
  const minTailHeight = 200;
  if (box.height>size+29*(size-overlap)) throw new Error('原帖超过 30 张截图的归档上限。');
  const slices=[];
  for(let start=0;start<box.height;start+=size-overlap) {
    // 若已至少截取 1 张，且剩余新增高度小于 minTailHeight，直接舍弃不再切多余的最后一张
    if (slices.length > 0 && (box.height - (start + overlap)) < minTailHeight) {
      break;
    }
    let end = Math.min(box.height, start + size);
    const remaining = box.height - end;
    if (remaining > 0 && remaining < minTailHeight) {
      if ((box.height - start) <= maxViewport) {
        end = box.height;
      } else {
        slices.push({...box,y:box.y+start,height:end-start});
        break;
      }
    }
    slices.push({...box,y:box.y+start,height:end-start});
    if(end===box.height) break;
  }
  return slices;
}
