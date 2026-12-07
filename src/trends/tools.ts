import { z } from 'zod';
import { canonicalPost, postId, publicWebSearch, searchPosts } from './search.js';
import { Library } from './library.js';
import { TrendSettings } from './settings.js';

const state = z.enum(['unread','reviewed','archived']);
const tag = z.string().trim().min(1).max(40);
const keyword = z.string().trim().min(1).max(160).refine(text => /[^"\\\s]/u.test(text),'请输入有效关键词。');
export const trendTools = {
  trend_search: {
    description:'按关键词搜索最近 1–7 天的 X 帖子。优先使用 X API，或者返回网页搜索结果或 Codex 可用的网页搜索指令。',
    schema:z.strictObject({
      keyword, days:z.number().int().min(1).max(7).default(7),
      language:z.string().regex(/^[a-z]{2}$/).optional(),
      limit:z.number().int().min(1).max(50).default(10),
      sampleSize:z.number().int().min(10).max(100).default(50),
    }).refine(input=>input.limit<=input.sampleSize,'返回条数不能超过样本数。'),
  },
  trend_sources: {description:'查看本机启用的搜索方式。', schema:z.strictObject({})},
  trend_save: {
    description:'按 X 帖子链接收藏或更新。用标签归类，支持备注和处理状态。省略的字段保留原值。',
    schema:z.strictObject({
      url:z.string().url().max(500).refine(url=>Boolean(canonicalPost(url)),'请提供 X 帖子链接。'),
      label:z.string().trim().max(160).optional(), notes:z.string().trim().max(2000).optional(),
      tags:z.array(tag).max(20).optional(), state:state.optional(),
    }),
  },
  trend_library: {
    description:'按关键词、标签和状态查询本地收藏。',
    schema:z.strictObject({
      keyword:keyword.optional(), tag:tag.optional(), state:state.optional(),
      limit:z.number().int().min(1).max(50).default(20), offset:z.number().int().min(0).default(0),
    }),
  },
  trend_remove: {
    description:'删除一条本地收藏。只在用户明确指定要移除的帖子后调用。',
    schema:z.strictObject({id:z.string().regex(postId)}),
  },
} as const;

export type TrendTool = keyof typeof trendTools;
export type TrendInput<N extends TrendTool> = z.output<(typeof trendTools)[N]['schema']>;
export const trendSearchInstructions = 'Search X with trend_search. If it returns host_search_needed and web search is available, use the suggested query and date range. Verify X original-post links and clearly report unknown dates or engagement. Save or remove bookmarks only when asked.';

export class Trends {
  readonly library: Library;
  constructor(readonly settings: TrendSettings) {
    this.library = new Library(settings.database);
  }
  trend_search(input: TrendInput<'trend_search'>) {
    if (this.settings.mode() === 'free') return publicWebSearch(input, '免费模式已开启，使用 Codex 网页搜索。');
    return searchPosts(input,this.settings.getCredentials());
  }
  trend_sources() { return this.settings.status(); }
  trend_save(input: TrendInput<'trend_save'>) { return this.library.save(input); }
  trend_library(input: TrendInput<'trend_library'>) { return this.library.list(input); }
  trend_remove({id}: TrendInput<'trend_remove'>) { return {removed:this.library.remove(id)}; }
  close() { this.library.close(); }
}
