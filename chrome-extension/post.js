// Self-contained because Chrome and Playwright serialize this function into the X page.
export function postDocument({id, action, value=''}) {
  const notFound = action === 'translate' ? {clicked:false,beforeText:''} : null;
  if (!/^\d{1,19}$/u.test(id) || !location.pathname.replace(/\/$/u,'').endsWith('/status/'+id)) return notFound;
  const own = (article, selector) => [...article.querySelectorAll(selector)]
    .filter(node => node.closest('article,[role="article"]') === article);
  const statusPath = new RegExp('^/(?:[a-zA-Z0-9_]{1,15}/status|i/web/status)/'+id+'/?$','u');
  const historyPath = new RegExp('^/(?:[a-zA-Z0-9_]{1,15}/status|i/web/status)/'+id+'/history/?$','u');
  const matches = [...document.querySelectorAll('article,[role="article"]')].flatMap(article =>
    own(article,'a[href]').filter(link => link.origin === location.origin &&
      (statusPath.test(link.pathname) || historyPath.test(link.pathname)))
      .map(link => {
        const clock = link.querySelector('time,[datetime]');
        const label = (link.getAttribute('title') || link.innerText || '').trim();
        const dated = /\d{1,2}:\d{2}|\d{4}年/u.test(label);
        const history = historyPath.test(link.pathname);
        const rank = history ? (clock || dated ? 1 : 0)
          : clock ? 4 : link.getAttribute('aria-current') === 'page' ? 3 : dated ? 2 : 0;
        return {article,link,clock,label,history,rank};
      }).filter(match => match.rank > 0));
  matches.sort((a,b) => b.rank-a.rank);
  const target=matches[0];
  if (!target || matches.some(match => match.rank===target.rank && match.article!==target.article)) return notFound;
  const {article,link,clock,label,history}=target;
  const classic=own(article,'[data-testid="tweetText"]');
  const texts=classic.length ? classic : own(article,'[dir="auto"][lang], [data-post-text][lang]');
  const textNode=texts[0];
  const text=textNode?.innerText.trim() ?? '';
  const buttons=own(article,'button,[role="button"],a');
  const originalPattern=/^(show original|view original|显示原文|查看原文|原文を表示|原文を読む|顯示原文)$/iu;
  const original=buttons.find(node=>originalPattern.test(node.innerText.trim()));
  const raw=article.getBoundingClientRect();
  const box=()=>{
    const bounds=article.getBoundingClientRect();
    const actionBar=own(article,'[role="group"]').find(group=>
      group.querySelector('[data-testid="reply"], [data-testid="like"], [data-testid="retweet"]'));
    const reply=buttons.find(node=>/(?:^|[.。]\s*)(?:Reply|回复|回覆|返信)$/iu.test(node.getAttribute('aria-label') ?? ''));
    const cutoff=(actionBar ?? reply)?.getBoundingClientRect().top-bounds.top;
    const height=cutoff>=120 && cutoff<bounds.height ? Math.ceil(cutoff) : bounds.height;
    return {x:bounds.x+scrollX,y:bounds.y+scrollY,width:bounds.width,height};
  };
  if (!raw.width || !raw.height) return notFound;

  if (action === 'translate') {
    const pattern=/(translate\s+(?:post|tweet|with\s+grok)|翻译帖子|翻译推文|翻译此帖|查看翻译|翻譯貼文|翻譯推文|ポストを翻訳|由\s*grok\s*翻译)/iu;
    const button=buttons.find(node=>{
      if(node.tagName==='A' && /^https?:/i.test(node.getAttribute('href') || '')) return false;
      const label=(node.innerText || node.getAttribute('aria-label') || '').replace(/\s+/gu,' ').trim();
      return Boolean(label && label.length<=28 && pattern.test(label));
    });
    button?.click();
    return {clicked:Boolean(button),beforeText:text};
  }
  if (action === 'translated') {
    const latest=texts.at(-1)?.innerText.trim() ?? '';
    const changed=Boolean(latest && latest!==value);
    if (!original && !changed) return null;
    return {translatedText:changed ? latest : '',box:box()};
  }
  if (action === 'apply-chinese') {
    if (!value || !textNode) return null;
    textNode.innerText=value;
    textNode.setAttribute('lang','zh-CN');
    return {box:box()};
  }

  const more=buttons.find(node=>{
    const samePost=!node.getAttribute('href') || statusPath.test(node.pathname ?? '');
    return samePost && (node.matches('[data-testid="tweet-text-show-more-link"]') ||
      (textNode?.contains(node) && /^(show more|read more|显示更多|展开更多|顯示更多|もっと見る)$/iu.test(node.innerText.trim())));
  });
  if (original || more) {
    if (action === 'prepare') (original || more).click();
    return null;
  }

  const media=own(article,'[data-testid="tweetPhoto"] img, [data-testid="videoPlayer"], a[href*="/photo/"] img, img[src*="pbs.twimg.com/media/"], video');
  if (!text && !media.length) return null;
  const visibleDate=label.split(/\s*[·・]\s*/u).reverse().join(' ');
  // An edit-history link displays the last edit, not when the post was created.
  const timestamp=history ? NaN : Date.parse(clock?.getAttribute('datetime') || visibleDate);
  // Snowflake IDs encode creation time. Older, short IDs need an actual page timestamp.
  const snowflake=id.length>=17 ? Number((BigInt(id)>>22n)+1288834974657n) : NaN;
  const date=Number.isFinite(timestamp) ? timestamp : snowflake;
  if (!Number.isFinite(date)) return null;
  const authorPath='/'+link.pathname.split('/')[1];
  const author=own(article,'[data-testid="User-Name"] a').find(node=>node.innerText.trim()) ??
    own(article,'a[href]').find(node=>node.pathname===authorPath && /^[^@]/u.test(node.innerText.trim()));
  if (action==='prepare') {
    const media=classic.length ? own(article,'[data-testid="tweetPhoto"] img') :
      own(article,'a[href*="/photo/"] img, img[src*="pbs.twimg.com/media/"]');
    for (const image of media) if(image.loading==='lazy') image.loading='eager';
  }
  return {text,language:textNode?.getAttribute('lang') ?? '',authorName:author?.innerText.trim() ?? '',
    publishedAt:new Date(date).toISOString(),box:box()};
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
