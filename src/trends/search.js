const xHosts = new Set(['x.com', 'www.x.com', 'lite.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
export const postId = /^\d{1,19}$/;
const username = /^[a-zA-Z0-9_]{1,15}$/;

export function canonicalPost(input) {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || !xHosts.has(url.hostname) || url.username || url.password || url.port) return null;
  const match = /^\/(?:([a-zA-Z0-9_]{1,15})\/status|i\/(?:web\/)?status)\/(\d{1,19})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname);
  return match ? {platform:'x', id:match[2], url:`https://x.com/${match[1] ?? 'i'}/status/${match[2]}`} : null;
}

function clip(value, length) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/gu,' ').trim().slice(0,length) : null;
}

export function siteQuery(keyword) {
  const terms = keyword.replace(/["\\]/gu, ' ').replace(/\s+/gu,' ').trim();
  return `"${terms}" (site:x.com OR site:twitter.com)`;
}

export function publicWebSearch(input, reason) {
  return {
    status:'host_search_needed',
    provider:'host_web',
    reason,
    results:[],
    webQuery:siteQuery(input.keyword),
    since:new Date(Date.now() - input.days * 86400_000).toISOString().slice(0,10),
    instruction:'若客户端提供网页搜索，请用 webQuery 搜索近似时间范围，并把经过核对的 X 直帖链接展示给用户。只有用户要求收藏时才保存。网页索引的顺序代表相关性；互动量缺失时保留未知。',
  };
}
class ProviderError extends Error {}
async function request(url, headers, transport, signal) {
  const timeout=AbortSignal.timeout(10_000);
  const response = await transport(url, {headers, redirect:'error', signal:signal ? AbortSignal.any([timeout,signal]) : timeout});
  if (!response.ok) {
    const messages = {
      400:'请求参数或搜索条件未被接受。', 401:'凭据无效或已失效。', 402:'账户额度不足。',
      403:'应用或凭据没有搜索权限。', 429:'达到请求速率限制。',
    };
    throw new ProviderError(`HTTP ${response.status}。 ${messages[response.status] ?? '搜索服务暂不可用。'}`);
  }
  return response.json();
}

function counters(raw) {
  const pick = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    likes:pick(raw?.like_count), reposts:pick(raw?.repost_count ?? raw?.retweet_count),
    replies:pick(raw?.reply_count), quotes:pick(raw?.quote_count),
    bookmarks:pick(raw?.bookmark_count), impressions:pick(raw?.impression_count),
  };
}
function engagement(metrics) {
  const items = [metrics.likes, metrics.reposts, metrics.replies, metrics.quotes];
  return items.every(item => item === null) ? null : items.reduce((total,item) => total + (item ?? 0),0);
}

async function xSearch(input, token, transport, signal) {
  const term = input.keyword.replace(/["\\]/gu,' ').replace(/\s+/gu, ' ').trim();
  const query = [`"${term}"`, '-is:retweet', input.language ? `lang:${input.language}` : null].filter(Boolean).join(' ');
  const url = new URL('https://api.x.com/2/tweets/search/recent');
  url.search = new URLSearchParams({
    query, sort_order:'relevancy', max_results:String(input.sampleSize),
    start_time:new Date(Date.now() - input.days * 86400_000 + (input.days === 7 ? 120_000 : 0)).toISOString().replace(/\.\d{3}Z$/u,'Z'),
    'tweet.fields':'created_at,public_metrics,author_id,lang', expansions:'author_id', 'user.fields':'username',
  });
  const response = await request(url, {authorization:`Bearer ${token}`,accept:'application/json'}, transport, signal);
  if (!Array.isArray(response?.data) && response?.meta?.result_count !== 0) throw new ProviderError('X 搜索响应没有可识别的帖子列表。');
  const users = new Map(Array.isArray(response.includes?.users) ? response.includes.users.map(user => [user.id,user.username]) : []);
  const posts = new Map();
  for (const raw of response.data ?? []) {
    if (typeof raw.id !== 'string' || !postId.test(raw.id)) continue;
    const author = users.get(raw.author_id);
    const handle = typeof author === 'string' && username.test(author) ? author : null;
    const metrics = counters(raw.public_metrics);
    posts.set(raw.id, {
      platform:'x', id:raw.id, url:`https://x.com/${handle ?? 'i'}/status/${raw.id}`,
      author:handle, snippet:clip(raw.text,500), publishedAt:clip(raw.created_at,40),
      language:clip(raw.lang,12), source:'x_api', metrics, engagement:engagement(metrics),
    });
  }
  const results = [...posts.values()].sort((a,b) => (b.engagement ?? -1) - (a.engagement ?? -1)
    || (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '')).slice(0,input.limit);
  return {status:'ok',provider:'x_api',basis:'本次样本按点赞、转发、回复和引用数之和排序。',sampled:posts.size,
    moreAvailable:Boolean(response.meta?.next_token), incomplete:Boolean(response.errors?.length), results};
}

async function braveSearch(input, token, transport, signal) {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  const format = ms => new Date(ms).toISOString().slice(0,10);
  const q = siteQuery(input.keyword);
  url.search = new URLSearchParams({q, count:String(Math.min(20,input.sampleSize)), country:'ALL',
    freshness:`${format(Date.now()-input.days*86400_000)}to${format(Date.now())}`,
    spellcheck:'false', text_decorations:'false',
    ...(input.language ? {search_lang:input.language} : {}),
  });
  const response = await request(url, {'x-subscription-token':token,accept:'application/json'}, transport, signal);
  if (!response || typeof response !== 'object' || (response.web?.results != null && !Array.isArray(response.web.results))) {
    throw new ProviderError('网页索引响应没有可识别的搜索结果。');
  }
  const results = new Map();
  for (const raw of response.web?.results ?? []) {
    const canonical = canonicalPost(raw.url);
    if (!canonical || results.has(canonical.id)) continue;
    results.set(canonical.id, {
      ...canonical, snippet:clip(raw.description ?? raw.title,500), publishedAt:null, language:null,
      source:'brave_index', metrics:null, engagement:null,
    });
  }
  return {status:'ok', provider:'brave_index', basis:'网页索引相关性顺序。时间筛选基于索引，帖子发布时间和互动数未知。',
    sampled:results.size, results:[...results.values()].slice(0,input.limit)};
}

export async function searchPosts(input, settings, {transport=fetch,signal}={}) {
  const failures = [];
  if (settings.xToken) {
    try { return await xSearch(input, settings.xToken, transport, signal); }
    catch(error) {
      if (signal?.aborted) throw error;
      failures.push(`X API: ${error instanceof ProviderError ? error.message : '连接失败或响应无法解析。'}`);
    }
  }
  if (settings.braveToken) {
    try { return {...await braveSearch(input, settings.braveToken, transport, signal), warnings:failures}; }
    catch(error) {
      if (signal?.aborted) throw error;
      failures.push(`Brave Search: ${error instanceof ProviderError ? error.message : '连接失败或响应无法解析。'}`);
    }
  }
  return publicWebSearch(input, failures.join(' ') || '本机尚未配置 X API 或 Brave Search 凭据。');
}
