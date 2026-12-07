import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { z } from 'zod';
import { truncateUtf16 } from './automation.js';
import { UserAction } from './model.js';
import type { TranslationRuntimeConfig } from './trends/settings.js';

export const blogThemeSchema = z.enum(['quantum', 'pure_black']);
export type BlogTheme = z.infer<typeof blogThemeSchema>;

export const blogAspectSchema = z.enum(['9:16', '3:4', '1:1']);
export type BlogAspect = z.infer<typeof blogAspectSchema>;

export const blogFontSizeSchema = z.enum(['compact', 'standard', 'large', 'xlarge']);
export type BlogFontSize = z.infer<typeof blogFontSizeSchema>;

const ASPECT_DIMS: Record<BlogAspect, { width: number; height: number }> = {
  '9:16': { width: 1080, height: 1920 },
  '3:4': { width: 1080, height: 1440 },
  '1:1': { width: 1080, height: 1080 },
};

const FONT_SCALE: Record<BlogFontSize, number> = {
  compact: 0.88,
  standard: 1.0,
  large: 1.18,
  xlarge: 1.36,
};

export const blogRenderSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/u).optional(),
  title: z.string().trim().max(120).optional().default(''),
  subtitle: z.string().trim().max(160).optional().default(''),
  authorName: z.string().trim().min(1).max(40).default('PhyAI'),
  theme: blogThemeSchema.default('quantum'),
  aspectRatio: blogAspectSchema.default('9:16'),
  scale: z.union([z.literal(1), z.literal(2)]).default(2),
  fontSize: blogFontSizeSchema.default('large'),
  markdown: z.string().trim().min(1, '请输入 Markdown 正文内容。').max(40_000),
  topics: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
});
export type BlogRenderInput = z.infer<typeof blogRenderSchema>;

export const blogAutofillSchema = z.strictObject({
  markdown: z.string().trim().min(1, '请先输入正文内容。').max(40_000),
  theme: blogThemeSchema.default('quantum'),
  authorName: z.string().trim().max(40).optional().default('PhyAI'),
});

export const blogGenerateStyleSchema = z.enum(['sharp_black', 'points_black', 'quantum_deep', 'rewrite', 'polish', 'collection_edit']);
export type BlogGenerateStyle = z.infer<typeof blogGenerateStyleSchema>;

export const blogGenerateSchema = z.strictObject({
  prompt: z.string().trim().max(4000).optional().default(''),
  style: blogGenerateStyleSchema.default('sharp_black'),
  authorName: z.string().trim().max(40).optional().default('PhyAI'),
  existingMarkdown: z.string().trim().max(40_000).optional().default(''),
  fromTrends: z.boolean().optional().default(false),
});
export type BlogGenerateInput = z.infer<typeof blogGenerateSchema>;

const TOPIC_RULES: Array<[RegExp, string[]]> = [
  [/反重力|antigravity/iu, ['反重力', 'AI工具']],
  [/claude(?:\s*code)?/iu, ['Claude', 'AI编程']],
  [/chatgpt|gpt-?\d|openai/iu, ['ChatGPT', 'AI工具']],
  [/gemini/iu, ['Gemini', 'AI']],
  [/deepseek/iu, ['DeepSeek', '大模型']],
  [/agent|智能体/iu, ['AIAgent', '人工智能']],
  [/\bmcp\b/iu, ['MCP', 'AIAgent']],
  [/cursor|windsurf|copilot|trae/iu, ['AI编程', '程序员']],
  [/限额|额度|重置|白嫖|免费|订阅/u, ['AI工具', '效率神器']],
  [/代码|编程|程序员|工程师|架构|终端|开发/u, ['程序员', 'AI编程']],
  [/量子|物理|芯片|算力/u, ['前沿科技', '量子计算']],
  [/\bbtc\b|\beth\b|比特币|以太坊|加密|资费|空单|多单|web3/iu, ['加密市场', 'Web3']],
  [/模型|大模型|推理|llm|训练|微调/iu, ['大模型', '人工智能']],
  [/效率|自动化|工作流|神器|实战|复盘/u, ['效率工具', '科技分享']],
];

function stripMarkdownLine(line: string): string {
  return line
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^>\s?/u, '')
    .replace(/^[-*+•]\s+/u, '')
    .replace(/^\d+[.)]\s+/u, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*_`~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function extractBlogMetaLocal(params: {
  markdown: string;
  theme?: BlogTheme;
  authorName?: string;
}): { title: string; subtitle: string; topics: string[] } {
  const theme = params.theme ?? 'quantum';
  const author = (params.authorName ?? 'PhyAI').trim();
  const cleanMd = params.markdown
    .replace(/```[\s\S]*?```/gu, '\n')
    .replace(/---\s*page\s*---/giu, '\n');

  const lines = cleanMd
    .split(/\r?\n/u)
    .map(l => l.trim())
    .filter(l => l && !/^(?:---+|\*\*\*+|___+)$/u.test(l));

  // 优先取首个 # 标题，否则取第一行正文
  const headingLine = lines.find(l => /^#{1,3}\s+/u.test(l));
  const firstCandidate = stripMarkdownLine(headingLine ?? lines[0] ?? '原创分享');
  // 若第一句太长，优先按句号/问号/叹号截取自然短句
  const firstClause = firstCandidate.split(/[。！？!?；;]/u).find(s => s.trim().length >= 4)?.trim() || firstCandidate;
  const rawTitle = firstCandidate.length <= 20 ? firstCandidate : (firstClause.length <= 20 ? firstClause : firstCandidate);
  const title = truncateUtf16(rawTitle.replace(/^[“"「『]+|[”"」』，,、]+$/gu, ''), 20) || 'PhyAI 原创图文';

  // 极简纯黑模式默认不填副标题；量子深蓝模式取第二条有效短句
  let subtitle = '';
  if (theme !== 'pure_black') {
    const secondLine = lines.find(l => l !== (headingLine ?? lines[0]) && stripMarkdownLine(l).length >= 6);
    if (secondLine) {
      subtitle = truncateUtf16(stripMarkdownLine(secondLine), 36);
    }
  }

  // 话题提取：先提取正文已有 #标签，再按领域词典匹配
  const found: string[] = [];
  for (const m of cleanMd.matchAll(/#([\p{L}\p{N}_-]{2,20})/gu)) {
    if (m[1]) found.push(m[1]);
  }
  for (const [re, tags] of TOPIC_RULES) {
    if (re.test(cleanMd)) found.push(...tags);
  }
  if (!found.length) {
    found.push('AI科技', '日常分享', '深度观察');
  }
  const topics = [...new Set(found.map(t => t.replace(/[#\s]+/gu, '').trim()).filter(t => t && t.toLowerCase() !== author.toLowerCase()))].slice(0, 5);

  return { title, subtitle, topics };
}

export async function suggestBlogMeta(params: {
  markdown: string;
  theme?: BlogTheme;
  authorName?: string;
  llmConfig?: Partial<TranslationRuntimeConfig>;
}): Promise<{ title: string; subtitle: string; topics: string[]; source: 'llm' | 'local'; model?: string }> {
  const local = extractBlogMetaLocal(params);
  const envKey = (process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)?.trim() || undefined;
  const llmApiKey = params.llmConfig && 'llmApiKey' in params.llmConfig
    ? params.llmConfig.llmApiKey?.trim() || undefined
    : envKey;
  if (!llmApiKey || params.llmConfig?.provider === 'google') {
    return { ...local, source: 'local' };
  }

  const defaultBaseUrl = process.env.LLM_BASE_URL?.trim()
    || (process.env.DEEPSEEK_API_KEY && !params.llmConfig?.llmApiKey ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');
  const llmBaseUrl = (params.llmConfig?.llmBaseUrl?.trim() || defaultBaseUrl).replace(/\/+$/u, '');
  const defaultModel = process.env.LLM_MODEL?.trim()
    || (llmBaseUrl.includes('deepseek') ? 'deepseek-chat' : 'gpt-4o-mini');
  const llmModel = params.llmConfig?.llmModel?.trim() || defaultModel;
  const isPureBlack = params.theme === 'pure_black';

  try {
    const res = await fetch(`${llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${llmApiKey}` },
      body: JSON.stringify({
        model: llmModel,
        temperature: 0.4,
        messages: [
          {
            role: 'system',
            content: '你是抖音科技与AI自媒体编辑。根据用户正文，仅输出严格 JSON（不要 markdown 代码块和多余解释）：{"title":"不超过18字的抖音吸引人标题，不要引号和#","subtitle":"' + (isPureBlack ? '必须为空字符串""' : '不超过30字的简短副标题') + '","topics":["3到5个简体中文相关话题词，不带#"]}',
          },
          { role: 'user', content: params.markdown.slice(0, 2500) },
        ],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return { ...local, source: 'local' };
    const data = await res.json() as { choices?: { message?: { content?: string } }[] };
    const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
    const jsonMatch = raw.match(/\{[\s\S]*\}/u);
    if (!jsonMatch) return { ...local, source: 'local' };
    const parsed = JSON.parse(jsonMatch[0]) as { title?: unknown; subtitle?: unknown; topics?: unknown };
    const aiTitle = typeof parsed.title === 'string' && parsed.title.trim()
      ? truncateUtf16(parsed.title.trim().replace(/^["'“”#]+|["'“”]+$/gu, ''), 20)
      : local.title;
    const aiSubtitle = isPureBlack
      ? ''
      : (typeof parsed.subtitle === 'string' ? truncateUtf16(parsed.subtitle.trim(), 40) : local.subtitle);
    const author = (params.authorName ?? 'PhyAI').trim().toLowerCase();
    const aiTopics = Array.isArray(parsed.topics)
      ? [...new Set(parsed.topics
          .filter((t): t is string => typeof t === 'string')
          .map(t => t.replace(/[#\s]+/gu, '').trim().slice(0, 24))
          .filter(t => t && t.toLowerCase() !== author))]
          .slice(0, 5)
      : local.topics;
    return {
      title: aiTitle || local.title,
      subtitle: aiSubtitle,
      topics: aiTopics.length ? aiTopics : local.topics,
      source: 'llm',
      model: llmModel,
    };
  } catch {
    return { ...local, source: 'local' };
  }
}

export async function generateBlogDraft(params: {
  prompt?: string;
  style: BlogGenerateStyle;
  authorName?: string;
  existingMarkdown?: string;
  trendHints?: string[];
  llmConfig?: Partial<TranslationRuntimeConfig>;
}): Promise<{
  title: string;
  subtitle: string;
  topics: string[];
  markdown: string;
  recommendedTheme: BlogTheme;
  recommendedAspect: BlogAspect;
  recommendedFontSize: BlogFontSize;
  model: string;
}> {
  const envKey = (process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)?.trim() || undefined;
  const llmApiKey = params.llmConfig && 'llmApiKey' in params.llmConfig
    ? params.llmConfig.llmApiKey?.trim() || undefined
    : envKey;
  if (!llmApiKey) {
    throw new UserAction('尚未配置大模型 API Key，请先到「4. 系统设置 → 翻译与大模型引擎」中填写（支持 DeepSeek / OpenAI / OpenRouter / Ollama）。');
  }
  const defaultBaseUrl = process.env.LLM_BASE_URL?.trim()
    || (process.env.DEEPSEEK_API_KEY && !params.llmConfig?.llmApiKey ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');
  const llmBaseUrl = (params.llmConfig?.llmBaseUrl?.trim() || defaultBaseUrl).replace(/\/+$/u, '');
  const defaultModel = process.env.LLM_MODEL?.trim()
    || (llmBaseUrl.includes('deepseek') ? 'deepseek-chat' : 'gpt-4o-mini');
  const llmModel = params.llmConfig?.llmModel?.trim() || defaultModel;

  const author = (params.authorName || 'PhyAI').trim();
  const isQuantum = params.style === 'quantum_deep';
  const styleGuide: Record<BlogGenerateStyle, string> = {
    sharp_black: '风格要求：抖音「极简纯黑白字」爆款锐评口吻。写 3~5 段口语化短句（总计 80~160 中文字），段落间空一行，有真实观察、反差感或犀利吐槽，最后自然抛出一个能引发评论区讨论的问题。严禁官话套话（如“随着科技的发展”“综上所述”），严禁使用 Markdown 标题符号 # 和无序列表符号。subtitle 必须为空字符串 ""。',
    points_black: '风格要求：抖音「极简纯黑白字」深度观点三点体。写出 3 条层层递进的核心观点，严格以 "1) "、"2) "、"3) " 开头各占一段（总计 260~340 中文字），逻辑锋利、基于事实与工程视角，适合单张 9:16 竖屏从上到下充实呈现。严禁官话套话。subtitle 必须为空字符串 ""。',
    quantum_deep: `风格要求：${author} 硬核科技专栏多页图文（Markdown）。包含 3~4 个 "## 01 · ..." 小标题、1 条 "> " 金句引用、精炼的 "- " 要点列表，并在合适位置插入一次 "---page---" 分成 2 页，结尾附一句 ${author} 观察结语。总计 380~600 字，提供简短有力的 subtitle（不超过 28 字）。`,
    polish: '仅润色用户给出的 Markdown 正文。改善措辞、标点和段落衔接，保留原意、事实、语气、长度和原语言。保留标题层级、列表、引用、链接、代码块和 ---page--- 分页符。不要虚构数据、加营销话术或省略段落。按原文完整返回润色结果。',
    collection_edit: '根据给出的原稿编辑抖音图文。提供准确简洁的标题、可直接粘贴的纯文本正文和切题的话题词。保留事实、数字、时间、人物、归属和原意，不编造来源或添加未经证实的观点。正文使用自然段落，保留必要链接，不使用 Markdown 标题或装饰符号。',
    rewrite: '风格要求：保留用户已有草稿的核心观点和事实，将其改写得更有网感、节奏更利落、钩子更强，去除翻译腔和冗余词，分段清晰，适合发抖音图文。若偏短评则保持口语分段，若偏多条观点则整理成清晰的 1) 2) 3) 结构。',
  };

  const editing = params.style === 'rewrite' || params.style === 'polish' || params.style === 'collection_edit';
  const original = params.existingMarkdown?.trim();
  if (editing && !original) {
    throw new UserAction('请先在正文框输入要润色改写的草稿内容。');
  }

  const userParts: string[] = [];
  if (params.prompt?.trim()) userParts.push(`用户主题 / 要求：\n${params.prompt.trim()}`);
  if (editing && original) {
    const source = params.style === 'rewrite' ? original.slice(0, 6000) : original;
    userParts.push(`待编辑的 Markdown 原文：\n${source}`);
  }
  if (params.trendHints?.length) {
    userParts.push(`近期 X 平台 AI/科技热点参考（请提炼其中最有讨论价值的角度写一篇全新原创观点，不要照搬）：\n${params.trendHints.map((h, i) => `${i + 1}. ${h}`).join('\n')}`);
  }
  if (!userParts.length) {
    userParts.push('用户未指定具体主题。请从当前 AI Agent、编程模型对比（GPT/Claude/Gemini/DeepSeek）、算力与工程落地、或程序员真实体验中自选一个最容易在抖音引发热议的切入点，创作一篇高质量原创内容。');
  }

  const res = await fetch(`${llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${llmApiKey}` },
    body: JSON.stringify({
      model: llmModel,
      temperature: editing && params.style !== 'rewrite' ? 0.25 : 0.75,
      messages: [
        {
          role: 'system',
          content: `你是科技自媒体账号「${author}」的主笔编辑，擅长创作高互动、高转发的抖音 AI/科技原创图文。\n${styleGuide[params.style]}\n\n请只输出严格 JSON（不要 markdown 代码块围栏，不要额外解释）：\n{"title":"不超过18字的抖音吸引人标题，不要引号和#","subtitle":"${isQuantum ? '不超过28字的副标题' : '空字符串'}","topics":["3到5个简体中文话题词，不带#"],"markdown":"完整正文内容（换行用 \\n）"}`,
        },
        { role: 'user', content: userParts.join('\n\n') },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const snippet = detail.replace(/\s+/gu, ' ').slice(0, 120);
    throw new UserAction(`大模型生成失败（HTTP ${res.status}${snippet ? `：${snippet}` : ''}）`);
  }

  const data = await res.json() as { choices?: { message?: { content?: string } }[] };
  const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
  const jsonMatch = raw.match(/\{[\s\S]*\}/u);
  if (!jsonMatch) throw new UserAction('大模型未返回有效 JSON 文案，请重试一次。');

  let parsed: { title?: unknown; subtitle?: unknown; topics?: unknown; markdown?: unknown };
  try {
    parsed = JSON.parse(jsonMatch[0]) as typeof parsed;
  } catch {
    throw new UserAction('解析大模型生成的文案格式失败，请重试一次。');
  }

  const markdown = typeof parsed.markdown === 'string' ? parsed.markdown.trim() : '';
  if (!markdown) throw new UserAction('大模型未生成正文内容，请重试一次。');
  const bodyLimit = params.style === 'collection_edit' ? 20_000 : 40_000;
  if (editing && params.style !== 'rewrite' && markdown.length > bodyLimit) {
    throw new UserAction('润色结果超过正文长度上限，请分段润色。');
  }

  const recommendedTheme: BlogTheme = isQuantum ? 'quantum' : 'pure_black';
  const recommendedAspect: BlogAspect = isQuantum ? '3:4' : '9:16';
  const recommendedFontSize: BlogFontSize = params.style === 'sharp_black' ? 'large' : 'standard';
  const fallbackMeta = extractBlogMetaLocal({ markdown, theme: recommendedTheme, authorName: author });

  const title = typeof parsed.title === 'string' && parsed.title.trim()
    ? truncateUtf16(parsed.title.trim().replace(/^["'“”#]+|["'“”]+$/gu, ''), 20)
    : fallbackMeta.title;
  const subtitle = isQuantum && typeof parsed.subtitle === 'string'
    ? truncateUtf16(parsed.subtitle.trim(), 40)
    : '';
  const authorLower = author.toLowerCase();
  const topics = Array.isArray(parsed.topics)
    ? [...new Set(parsed.topics
        .filter((t): t is string => typeof t === 'string')
        .map(t => t.replace(/[#\s]+/gu, '').trim().slice(0, 24))
        .filter(t => t && t.toLowerCase() !== authorLower))]
        .slice(0, 5)
    : fallbackMeta.topics;

  return {
    title: title || fallbackMeta.title,
    subtitle,
    topics: topics.length ? topics : fallbackMeta.topics,
    markdown,
    recommendedTheme,
    recommendedAspect,
    recommendedFontSize,
    model: llmModel,
  };
}

export type BlogPost = {
  id: string;
  title: string;
  subtitle: string;
  authorName: string;
  theme: BlogTheme;
  aspectRatio?: BlogAspect;
  scale?: 1 | 2;
  fontSize?: BlogFontSize;
  pixelWidth?: number;
  pixelHeight?: number;
  markdown: string;
  topics: string[];
  slides: string[];
  createdAt: number;
  updatedAt: number;
};

type MdBlock =
  | { type: 'h1' | 'h2' | 'h3'; text: string }
  | { type: 'p'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'ul' | 'ol'; items: string[] }
  | { type: 'hr' }
  | { type: 'pagebreak' };

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderInline(raw: string): string {
  let out = escapeHtml(raw);
  // Inline code first
  out = out.replace(/`([^`\n]+)`/gu, '<code>$1</code>');
  // Bold + italic
  out = out.replace(/\*\*([^*\n]+)\*\*/gu, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/gu, '<strong>$1</strong>');
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/gu, '<em>$1</em>');
  // Links [label](url) -> highlighted label
  out = out.replace(/\[([^\]]+)\]\([^)]+\)/gu, '<span class="md-link">$1</span>');
  return out;
}

export function parseMarkdownBlocks(markdown: string): MdBlock[] {
  const lines = markdown.replace(/\r\n/gu, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    if (/^---\s*page\s*---$/iu.test(trimmed)) {
      blocks.push({ type: 'pagebreak' });
      i++;
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)$/u.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const fence = /^```([a-zA-Z0-9_+-]*)\s*$/u.exec(trimmed);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/u.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    const heading = /^(#{1,3})\s+(.+)$/u.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3;
      blocks.push({ type: `h${level}`, text: heading[2]!.trim() });
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/u, ''));
        i++;
      }
      blocks.push({ type: 'quote', text: quoteLines.join('\n') });
      continue;
    }

    if (/^[-*+•]\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+•]\s+/u.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+•]\s+/u, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+[.)）]\s*/u.test(trimmed) && /^\d+[.)）](?:\s+|\S)/u.test(trimmed)) {
      const items: string[] = [];
      const numberedRe = /^(\d+)[.)）]\s*(.+)$/u;
      // 如果作者写的是 1) / 2) / 3) 连续段落（如观点清单），拆成独立段落保留序号并赋予清晰段间距
      while (i < lines.length && numberedRe.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim());
        i++;
      }
      if (items.length >= 2) {
        for (const item of items) blocks.push({ type: 'p', text: item });
        continue;
      }
      // 只有 1 条时走正常段落
      if (items.length === 1) {
        blocks.push({ type: 'p', text: items[0]! });
        continue;
      }
    }

    const paraLines: string[] = [];
    while (
      i < lines.length
      && lines[i]!.trim()
      && !/^(?:#{1,3}\s|```|>|[-*+•]\s|\d+[.)）]\s*|---+\s*$|\*\*\*+\s*$|---\s*page\s*---$)/iu.test(lines[i]!.trim())
    ) {
      paraLines.push(lines[i]!.trim());
      i++;
    }
    if (paraLines.length) {
      blocks.push({ type: 'p', text: paraLines.join('\n') });
    }
  }

  return blocks;
}

function renderBlockHtml(block: MdBlock): string {
  switch (block.type) {
    case 'h1':
      return `<h1 class="md-h1">${renderInline(block.text)}</h1>`;
    case 'h2':
      return `<h2 class="md-h2"><span class="h2-bar"></span>${renderInline(block.text)}</h2>`;
    case 'h3':
      return `<h3 class="md-h3">${renderInline(block.text)}</h3>`;
    case 'p':
      return `<p class="md-p">${block.text.split('\n').map(renderInline).join('<br>')}</p>`;
    case 'quote':
      return `<blockquote class="md-quote">${block.text.split('\n').map(renderInline).join('<br>')}</blockquote>`;
    case 'code':
      return `<div class="md-code-wrap">${block.lang ? `<div class="md-code-lang">${escapeHtml(block.lang)}</div>` : ''}<pre class="md-code"><code>${escapeHtml(block.code)}</code></pre></div>`;
    case 'ul':
      return `<ul class="md-ul">${block.items.map(it => `<li>${renderInline(it)}</li>`).join('')}</ul>`;
    case 'ol':
      return `<ol class="md-ol">${block.items.map(it => `<li>${renderInline(it)}</li>`).join('')}</ol>`;
    case 'hr':
      return `<hr class="md-hr">`;
    case 'pagebreak':
      return '';
  }
}

const THEME_TOKENS: Record<BlogTheme, {
  bg: string;
  accent: string;
  accent2: string;
  grid: string;
  cardBg: string;
  badge: string;
}> = {
  quantum: {
    bg: 'radial-gradient(circle at 82% 14%, rgba(139, 92, 246, 0.24) 0%, transparent 44%), radial-gradient(circle at 16% 84%, rgba(0, 229, 255, 0.2) 0%, transparent 48%), linear-gradient(155deg, #040915 0%, #091529 52%, #050b18 100%)',
    accent: '#00e5ff',
    accent2: '#a78bfa',
    grid: 'rgba(0, 229, 255, 0.065)',
    cardBg: 'rgba(9, 20, 38, 0.72)',
    badge: 'QUANTUM BRIEF',
  },
  pure_black: {
    bg: '#000000',
    accent: '#ffffff',
    accent2: '#d4d4d8',
    grid: 'transparent',
    cardBg: 'transparent',
    badge: 'MINIMAL',
  },
};

function buildHtmlDocument(params: {
  title: string;
  subtitle: string;
  authorName: string;
  theme: BlogTheme;
  aspectRatio: BlogAspect;
  fontSize: BlogFontSize;
  topics: string[];
  logoDataUrl: string | null;
  blockHtmls: Array<{ html: string; pagebreak?: boolean }>;
  dateLabel: string;
}) {
  const t = THEME_TOKENS[params.theme] ?? THEME_TOKENS.quantum;
  const dims = ASPECT_DIMS[params.aspectRatio] ?? ASPECT_DIMS['9:16'];
  const fs = FONT_SCALE[params.fontSize] ?? FONT_SCALE.large;
  const px = (base: number) => `${Math.round(base * fs)}px`;
  const isPureBlack = params.theme === 'pure_black';
  // 审美留白原则：上下充分利用画幅空间，左右保持优雅对称留白（绝不贴边）
  const padTop = isPureBlack
    ? (params.aspectRatio === '9:16' ? 84 : 60)
    : (params.aspectRatio === '9:16' ? 68 : 54);
  const padBottom = isPureBlack
    ? (params.aspectRatio === '9:16' ? 96 : 68)
    : (params.aspectRatio === '9:16' ? 78 : 52);
  const padLeft = isPureBlack ? 112 : 92;
  const padRight = isPureBlack ? 112 : 92;
  const measureWidth = dims.width - padLeft - padRight;
  const maxBodyHeight = dims.height - padTop - padBottom - (isPureBlack ? 82 : 164);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #040915;
    color: #e8f3ff;
    font-family: "PingFang SC", "SF Pro Display", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  .slide {
    position: relative;
    width: ${dims.width}px;
    height: ${dims.height}px;
    overflow: hidden;
    background: ${t.bg};
    padding: ${padTop}px ${padRight}px ${padBottom}px ${padLeft}px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .slide::before {
    content: "";
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(${t.grid} 1px, transparent 1px),
      linear-gradient(90deg, ${t.grid} 1px, transparent 1px);
    background-size: 44px 44px;
    pointer-events: none;
  }
  .slide::after {
    content: "";
    position: absolute;
    inset: 24px;
    border: 1px solid rgba(0, 229, 255, 0.18);
    border-radius: 16px;
    pointer-events: none;
  }
  .orb {
    position: absolute;
    width: 440px;
    height: 440px;
    border-radius: 50%;
    border: 1px solid rgba(0, 229, 255, 0.12);
    top: -150px;
    right: -130px;
    pointer-events: none;
  }
  .orb::after {
    content: "";
    position: absolute;
    inset: 46px;
    border-radius: 50%;
    border: 1px dashed rgba(167, 139, 250, 0.18);
  }
  .slide-header {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 24px;
    border-bottom: 1px solid rgba(0, 229, 255, 0.22);
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 18px;
  }
  .brand-logo {
    width: 68px;
    height: 68px;
    border-radius: 16px;
    object-fit: cover;
    border: 2px solid rgba(0, 229, 255, 0.55);
    box-shadow: 0 0 24px rgba(0, 229, 255, 0.32);
    background: #071326;
  }
  .brand-fallback {
    width: 68px;
    height: 68px;
    border-radius: 16px;
    display: grid;
    place-items: center;
    font-weight: 800;
    font-size: 24px;
    color: ${t.accent};
    border: 2px solid rgba(0, 229, 255, 0.55);
    background: rgba(0, 229, 255, 0.1);
  }
  .brand-meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .brand-name {
    font-size: 30px;
    font-weight: 800;
    letter-spacing: 0.04em;
    background: linear-gradient(90deg, #ffffff 0%, ${t.accent} 65%, ${t.accent2} 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }
  .brand-sub {
    font-family: "SF Mono", Menlo, monospace;
    font-size: 16px;
    letter-spacing: 0.14em;
    color: rgba(186, 219, 245, 0.78);
    text-transform: uppercase;
  }
  .header-right {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
  }
  .tech-pill {
    font-family: "SF Mono", Menlo, monospace;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.14em;
    color: ${t.accent};
    padding: 6px 14px;
    border: 1px solid rgba(0, 229, 255, 0.42);
    border-radius: 999px;
    background: rgba(0, 229, 255, 0.08);
  }
  .page-num {
    font-family: "SF Mono", Menlo, monospace;
    font-size: 18px;
    font-weight: 600;
    color: rgba(186, 219, 245, 0.75);
  }
  .slide-body {
    position: relative;
    z-index: 2;
    flex: 1;
    display: flex;
    flex-direction: column;
    padding: 32px 0 24px;
    overflow: hidden;
  }
  .cover-hero {
    margin-bottom: 28px;
    padding: 30px 34px;
    border-radius: 18px;
    background: linear-gradient(135deg, rgba(0, 229, 255, 0.12) 0%, rgba(139, 92, 246, 0.12) 100%);
    border: 1px solid rgba(0, 229, 255, 0.3);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  .cover-title {
    margin: 0;
    font-size: ${px(56)};
    line-height: 1.24;
    font-weight: 850;
    letter-spacing: -0.01em;
    color: #ffffff;
    text-shadow: 0 2px 20px rgba(0, 229, 255, 0.22);
  }
  .cover-subtitle {
    margin: 14px 0 0;
    font-size: ${px(28)};
    line-height: 1.5;
    color: #b7d7f4;
    font-weight: 450;
  }
  .cover-topics {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 18px;
  }
  .cover-topic {
    font-size: ${px(21)};
    font-weight: 600;
    color: ${t.accent};
    padding: 5px 14px;
    border-radius: 8px;
    background: rgba(0, 229, 255, 0.1);
    border: 1px solid rgba(0, 229, 255, 0.28);
  }
  .content-flow {
    display: flex;
    flex-direction: column;
    gap: 22px;
  }
  .md-h1 {
    margin: 6px 0 2px;
    font-size: ${px(44)};
    line-height: 1.3;
    font-weight: 800;
    color: #ffffff;
  }
  .md-h2 {
    margin: 10px 0 2px;
    font-size: ${px(38)};
    line-height: 1.32;
    font-weight: 780;
    color: ${t.accent};
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .h2-bar {
    display: inline-block;
    width: 6px;
    height: ${px(34)};
    border-radius: 3px;
    background: linear-gradient(180deg, ${t.accent} 0%, ${t.accent2} 100%);
    flex-shrink: 0;
  }
  .md-h3 {
    margin: 6px 0 0;
    font-size: ${px(33)};
    line-height: 1.38;
    font-weight: 720;
    color: #d7eaff;
  }
  .md-p {
    margin: 0;
    font-size: ${px(32)};
    line-height: 1.66;
    color: #dcebf9;
    word-break: break-word;
  }
  .md-p strong, .md-ul strong, .md-ol strong, .md-quote strong {
    color: #ffffff;
    font-weight: 760;
    background: linear-gradient(180deg, transparent 62%, rgba(0, 229, 255, 0.24) 62%);
    padding: 0 3px;
  }
  .md-p code, .md-ul code, .md-ol code, .md-quote code {
    font-family: "SF Mono", Menlo, monospace;
    font-size: ${px(27)};
    color: ${t.accent};
    background: rgba(0, 229, 255, 0.12);
    border: 1px solid rgba(0, 229, 255, 0.25);
    padding: 2px 9px;
    border-radius: 6px;
  }
  .md-link {
    color: ${t.accent};
    border-bottom: 1px dashed ${t.accent};
  }
  .md-quote {
    margin: 0;
    padding: 20px 26px;
    border-left: 5px solid ${t.accent2};
    background: ${t.cardBg};
    border-radius: 0 14px 14px 0;
    font-size: ${px(29)};
    line-height: 1.62;
    color: #cde3f8;
  }
  .md-ul, .md-ol {
    margin: 0;
    padding: 18px 26px 18px 54px;
    background: ${t.cardBg};
    border: 1px solid rgba(0, 229, 255, 0.16);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    font-size: ${px(30)};
    line-height: 1.58;
    color: #deeeff;
  }
  .md-ul li::marker { color: ${t.accent}; }
  .md-ol li::marker { color: ${t.accent2}; font-weight: 700; }
  .md-code-wrap {
    border-radius: 14px;
    overflow: hidden;
    border: 1px solid rgba(0, 229, 255, 0.28);
    background: rgba(3, 8, 18, 0.92);
  }
  .md-code-lang {
    font-family: "SF Mono", Menlo, monospace;
    font-size: ${px(18)};
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: ${t.accent};
    padding: 8px 18px;
    background: rgba(0, 229, 255, 0.08);
    border-bottom: 1px solid rgba(0, 229, 255, 0.18);
  }
  .md-code {
    margin: 0;
    padding: 18px 22px;
    font-family: "SF Mono", Menlo, monospace;
    font-size: ${px(24)};
    line-height: 1.55;
    color: #c8f1ff;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .md-hr {
    border: 0;
    height: 1px;
    background: linear-gradient(90deg, transparent, rgba(0, 229, 255, 0.5), transparent);
    margin: 6px 0;
  }
  .slide-footer {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 20px;
    border-top: 1px solid rgba(0, 229, 255, 0.18);
    font-family: "SF Mono", Menlo, monospace;
    font-size: 18px;
    color: rgba(173, 206, 236, 0.72);
  }
  .dots { display: flex; gap: 8px; align-items: center; }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    background: rgba(0, 229, 255, 0.24);
  }
  .dot.active {
    width: 30px;
    background: linear-gradient(90deg, ${t.accent} 0%, ${t.accent2} 100%);
    box-shadow: 0 0 12px rgba(0, 229, 255, 0.45);
  }
  #measure-root {
    position: absolute;
    left: -9999px;
    top: 0;
    width: ${measureWidth}px;
  }
  /* 极简纯黑白字主题：无网格、无边框、垂直居中、避让抖音右侧图标与底部文案区 */
  body.theme-pure_black, body.theme-pure_black .slide {
    background: #000000;
    color: #f5f5f5;
  }
  body.theme-pure_black .slide {
    padding: ${padTop}px ${padRight}px ${padBottom}px ${padLeft}px;
  }
  body.theme-pure_black .slide::before,
  body.theme-pure_black .slide::after,
  body.theme-pure_black .orb {
    display: none;
  }
  body.theme-pure_black .slide-header {
    border-bottom: 0;
    padding-bottom: 0;
    opacity: 0.78;
  }
  body.theme-pure_black .brand-logo {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.22);
    box-shadow: none;
  }
  body.theme-pure_black .brand-fallback {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    font-size: 16px;
    border: 1px solid rgba(255, 255, 255, 0.25);
    background: transparent;
    color: #ffffff;
  }
  body.theme-pure_black .brand-name {
    font-size: 22px;
    font-weight: 600;
    background: none;
    -webkit-text-fill-color: rgba(255, 255, 255, 0.82);
    color: rgba(255, 255, 255, 0.82);
  }
  body.theme-pure_black .brand-sub,
  body.theme-pure_black .tech-pill {
    display: none;
  }
  body.theme-pure_black .page-num {
    font-size: 17px;
    color: rgba(255, 255, 255, 0.42);
  }
  body.theme-pure_black .slide-body {
    justify-content: center;
    padding: 28px 0 20px;
  }
  body.theme-pure_black .slide.is-filled .slide-body {
    justify-content: center;
    padding: 28px 0 18px;
  }
  body.theme-pure_black .is-fit-1 .md-p { font-size: ${px(39)}; line-height: 1.66; }
  body.theme-pure_black .is-fit-1 .content-flow { gap: 28px; }
  body.theme-pure_black .is-fit-2 .md-p { font-size: ${px(35)}; line-height: 1.62; }
  body.theme-pure_black .is-fit-2 .content-flow { gap: 24px; }
  body.theme-pure_black .is-fit-2 .cover-hero { padding-bottom: 20px; margin-bottom: 26px; }
  body.theme-pure_black .is-fit-2 .cover-title { font-size: ${px(50)}; }
  body.theme-pure_black .cover-hero {
    padding: 0 0 26px;
    margin-bottom: 34px;
    background: none;
    border: 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: none;
  }
  body.theme-pure_black .cover-title {
    font-size: ${px(56)};
    line-height: 1.34;
    font-weight: 760;
    letter-spacing: 0.015em;
    text-shadow: none;
    color: #ffffff;
  }
  body.theme-pure_black .cover-subtitle {
    font-size: ${px(31)};
    line-height: 1.5;
    color: rgba(255, 255, 255, 0.62);
    margin-top: 14px;
  }
  body.theme-pure_black .cover-topics { display: none; }
  body.theme-pure_black .content-flow { gap: 36px; }
  body.theme-pure_black .md-h1 { font-size: ${px(50)}; font-weight: 700; color: #ffffff; }
  body.theme-pure_black .md-h2 { font-size: ${px(44)}; font-weight: 660; color: #ffffff; gap: 0; }
  body.theme-pure_black .h2-bar { display: none; }
  body.theme-pure_black .md-h3 { font-size: ${px(38)}; font-weight: 620; color: #ececec; }
  body.theme-pure_black .md-p {
    font-size: ${px(43)};
    line-height: 1.72;
    font-weight: 430;
    color: #f3f3f3;
    letter-spacing: 0.015em;
    text-align: justify;
  }
  body.theme-pure_black .slide.is-short .md-p {
    font-size: ${px(50)};
    line-height: 1.64;
    text-align: left;
  }
  body.theme-pure_black .slide.is-dense .md-p { font-size: ${px(37)}; line-height: 1.66; }
  body.theme-pure_black .md-p strong,
  body.theme-pure_black .md-ul strong,
  body.theme-pure_black .md-ol strong {
    background: none;
    color: #ffffff;
    font-weight: 700;
  }
  body.theme-pure_black .md-p code,
  body.theme-pure_black .md-ul code {
    color: #ffffff;
    background: rgba(255, 255, 255, 0.12);
    border-color: rgba(255, 255, 255, 0.22);
    font-size: 0.88em;
  }
  body.theme-pure_black .md-quote {
    background: none;
    border-left: 4px solid rgba(255, 255, 255, 0.45);
    padding: 6px 0 6px 24px;
    border-radius: 0;
    font-size: ${px(40)};
    color: rgba(255, 255, 255, 0.86);
  }
  body.theme-pure_black .md-ul,
  body.theme-pure_black .md-ol {
    background: none;
    border: 0;
    padding: 0 0 0 42px;
    font-size: ${px(40)};
    color: #f0f0f0;
  }
  body.theme-pure_black .md-code-wrap {
    background: #111111;
    border: 1px solid rgba(255, 255, 255, 0.16);
  }
  body.theme-pure_black .md-code-lang {
    color: rgba(255, 255, 255, 0.6);
    background: rgba(255, 255, 255, 0.05);
    border-bottom-color: rgba(255, 255, 255, 0.12);
  }
  body.theme-pure_black .md-code { color: #eaeaea; }
  body.theme-pure_black .slide-footer {
    border-top: 0;
    padding-top: 0;
    color: rgba(255, 255, 255, 0.34);
    font-size: 16px;
  }
  body.theme-pure_black .dot { background: rgba(255, 255, 255, 0.22); }
  body.theme-pure_black .dot.active { background: #ffffff; box-shadow: none; }
</style>
</head>
<body class="theme-${params.theme}">
<div id="measure-root"></div>
<div id="slides-root"></div>
<script>
const SPEC = ${JSON.stringify({
    title: params.title,
    subtitle: params.subtitle,
    authorName: params.authorName,
    theme: params.theme,
    topics: params.topics,
    logoDataUrl: params.logoDataUrl,
    badge: t.badge,
    dateLabel: params.dateLabel,
    blockHtmls: params.blockHtmls,
  })};

function heroHtml() {
  if (SPEC.theme === 'pure_black') {
    const plainFirst = (SPEC.blockHtmls[0]?.html || '').replace(/<[^>]+>/gu, '').trim();
    const rawTitle = SPEC.title.replace(/<[^>]+>/gu, '').trim();
    // 纯黑白字风：若正文第一句已经包含标题（短文案模式），不重复渲染大标题，保持极简观感
    if (!rawTitle || (plainFirst && (plainFirst.startsWith(rawTitle) || rawTitle.startsWith(plainFirst.slice(0, 12))))) {
      return '';
    }
    const sub = SPEC.subtitle ? '<p class="cover-subtitle">' + SPEC.subtitle + '</p>' : '';
    return '<div class="cover-hero"><h1 class="cover-title">' + SPEC.title + '</h1>' + sub + '</div>';
  }
  const topics = (SPEC.topics || []).length
    ? '<div class="cover-topics">' + SPEC.topics.slice(0, 6).map(t => '<span class="cover-topic">#' + t + '</span>').join('') + '</div>'
    : '';
  const sub = SPEC.subtitle ? '<p class="cover-subtitle">' + SPEC.subtitle + '</p>' : '';
  return '<div class="cover-hero"><h1 class="cover-title">' + SPEC.title + '</h1>' + sub + topics + '</div>';
}

function paginate() {
  const measure = document.getElementById('measure-root');
  const maxBodyHeight = ${maxBodyHeight};
  const pages = [];
  let current = [];
  let autoFitClass = '';

  const measureHeight = (isFirst, list, extraClass = '') => {
    measure.className = extraClass;
    measure.innerHTML = (isFirst ? heroHtml() : '') + '<div class="content-flow">' + list.join('') + '</div>';
    return measure.getBoundingClientRect().height;
  };

  const hasManualBreak = SPEC.blockHtmls.some(item => item.pagebreak);
  const allBlocks = SPEC.blockHtmls.filter(item => !item.pagebreak).map(item => item.html);

  // 智能单页贴合：无手动分页时，若整篇仅略微超出单页高度，微调字号与段距让上下充实填满单页，避免半页大留白
  if (SPEC.theme === 'pure_black' && !hasManualBreak && allBlocks.length > 0) {
    const h0 = measureHeight(true, allBlocks, '');
    if (h0 <= maxBodyHeight) {
      pages.push(allBlocks);
    } else if (measureHeight(true, allBlocks, 'is-fit-1') <= maxBodyHeight) {
      autoFitClass = ' is-fit-1';
      pages.push(allBlocks);
    } else if (measureHeight(true, allBlocks, 'is-fit-2') <= maxBodyHeight) {
      autoFitClass = ' is-fit-2';
      pages.push(allBlocks);
    }
  }

  if (pages.length === 0) {
    measure.className = '';
    for (const item of SPEC.blockHtmls) {
      if (item.pagebreak) {
        if (current.length || pages.length === 0) {
          pages.push(current);
          current = [];
        }
        continue;
      }
      const isFirst = pages.length === 0;
      const candidate = [...current, item.html];
      if (current.length > 0 && measureHeight(isFirst, candidate) > maxBodyHeight) {
        pages.push(current);
        current = [item.html];
      } else {
        current = candidate;
      }
    }
    if (current.length || pages.length === 0) pages.push(current);
  }

  const root = document.getElementById('slides-root');
  const total = pages.length;
  root.innerHTML = pages.map((blocks, idx) => {
    const pageNo = String(idx + 1).padStart(2, '0');
    const totalNo = String(total).padStart(2, '0');
    const logo = SPEC.logoDataUrl
      ? '<img class="brand-logo" src="' + SPEC.logoDataUrl + '" alt="logo">'
      : '<div class="brand-fallback">' + SPEC.authorName.slice(0, 2) + '</div>';
    const dots = total > 1 ? pages.map((_, d) => '<span class="dot' + (d === idx ? ' active' : '') + '"></span>').join('') : '';
    const plainLen = blocks.join('').replace(/<[^>]+>/gu, '').length;
    const denseThreshold = ${params.aspectRatio === '9:16' ? 520 : 320};
    const fillThreshold = ${params.aspectRatio === '9:16' ? 160 : 120};
    const layoutClass = SPEC.theme === 'pure_black'
      ? (autoFitClass
          ? ' is-filled' + autoFitClass
          : (plainLen > denseThreshold ? ' is-filled is-dense' : plainLen >= fillThreshold ? ' is-filled' : plainLen <= 95 ? ' is-short' : ''))
      : '';
    const pageIndicator = (SPEC.theme === 'pure_black' && total === 1) ? '' : '<span class="page-num">' + pageNo + ' / ' + totalNo + '</span>';
    return '<section class="slide' + layoutClass + '" data-slide="' + (idx + 1) + '">'
      + '<div class="orb"></div>'
      + '<header class="slide-header">'
      +   '<div class="brand-row">' + logo + '<div class="brand-meta"><span class="brand-name">' + SPEC.authorName + '</span><span class="brand-sub">' + SPEC.badge + ' · ' + SPEC.dateLabel + '</span></div></div>'
      +   '<div class="header-right"><span class="tech-pill">ORIGINAL</span>' + pageIndicator + '</div>'
      + '</header>'
      + '<div class="slide-body">'
      +   (idx === 0 ? heroHtml() : '')
      +   '<div class="content-flow">' + blocks.join('') + '</div>'
      + '</div>'
      + '<footer class="slide-footer">'
      +   '<span>' + (SPEC.theme === 'pure_black' ? '' : SPEC.authorName + ' · 原创科技图文') + '</span>'
      +   '<div class="dots">' + dots + '</div>'
      + '</footer>'
      + '</section>';
  }).join('');
  return total;
}

window.__totalSlides = paginate();
</script>
</body>
</html>`;
}

export class BlogStudio {
  private readonly dir: string;
  private readonly defaultLogoPath: string;

  constructor(private readonly root: string, defaultLogoPath?: string) {
    this.dir = join(root, 'blogs');
    this.defaultLogoPath = defaultLogoPath ?? new URL('../web/assets/phyai-logo.jpg', import.meta.url).pathname;
  }

  private postDir(id: string) {
    if (!/^[a-zA-Z0-9_-]{4,64}$/u.test(id)) throw new UserAction('无效的 Blog ID。');
    return join(this.dir, id);
  }

  async list(): Promise<BlogPost[]> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.dir, { withFileTypes: true }).catch(() => []);
    const posts = await Promise.all(
      entries.filter(e => e.isDirectory()).map(async e => {
        try {
          return JSON.parse(await readFile(join(this.dir, e.name, 'blog.json'), 'utf8')) as BlogPost;
        } catch {
          return null;
        }
      }),
    );
    return posts.filter((p): p is BlogPost => p !== null).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(id: string): Promise<BlogPost | null> {
    try {
      return JSON.parse(await readFile(join(this.postDir(id), 'blog.json'), 'utf8')) as BlogPost;
    } catch {
      return null;
    }
  }

  async readSlide(id: string, name: string): Promise<Buffer | null> {
    if (!/^slide-\d{2}\.png$/u.test(name)) return null;
    return readFile(join(this.postDir(id), name)).catch(() => null);
  }

  slidePaths(post: BlogPost): string[] {
    const dir = this.postDir(post.id);
    return post.slides.map(name => join(dir, name));
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    const target = this.postDir(id);
    if (!existsSync(target)) throw new UserAction('找不到该原创 Blog。');
    await rm(target, { recursive: true, force: true });
    return { removed: true };
  }

  async render(raw: BlogRenderInput): Promise<BlogPost> {
    const parsed = blogRenderSchema.parse(raw);
    const autoMeta = (!parsed.title || !parsed.topics.length)
      ? extractBlogMetaLocal({ markdown: parsed.markdown, theme: parsed.theme, authorName: parsed.authorName })
      : null;
    const input = {
      ...parsed,
      title: parsed.title || autoMeta!.title,
      subtitle: parsed.subtitle || (parsed.theme !== 'pure_black' && !parsed.title ? autoMeta!.subtitle : ''),
      topics: parsed.topics.length ? parsed.topics : (autoMeta?.topics ?? []),
    };
    const id = input.id || `blog-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const existing = input.id ? await this.get(input.id) : null;

    let logoDataUrl: string | null = null;
    if (existsSync(this.defaultLogoPath)) {
      const buf = await readFile(this.defaultLogoPath).catch(() => null);
      if (buf) logoDataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
    }

    const blocks = parseMarkdownBlocks(input.markdown);
    const blockHtmls = blocks.map(b => (
      b.type === 'pagebreak' ? { html: '', pagebreak: true } : { html: renderBlockHtml(b) }
    ));

    const now = new Date();
    const dateLabel = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
    const dims = ASPECT_DIMS[input.aspectRatio] ?? ASPECT_DIMS['9:16'];
    const scale = input.scale ?? 2;
    const html = buildHtmlDocument({
      title: escapeHtml(input.title),
      subtitle: escapeHtml(input.subtitle || ''),
      authorName: escapeHtml(input.authorName || 'PhyAI'),
      theme: input.theme,
      aspectRatio: input.aspectRatio,
      fontSize: input.fontSize,
      topics: input.topics.map(t => escapeHtml(t.replace(/^#/u, ''))),
      logoDataUrl,
      blockHtmls,
      dateLabel,
    });

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const pngs: Buffer[] = [];
    try {
      const page = await browser.newPage({
        viewport: { width: dims.width, height: dims.height },
        deviceScaleFactor: scale,
      });
      await page.setContent(html, { waitUntil: 'load' });
      const slideLocators = page.locator('section.slide');
      const count = Math.min(await slideLocators.count(), 20);
      if (count < 1) throw new UserAction('未能生成有效的图文卡片，请检查 Markdown 内容。');
      for (let i = 0; i < count; i++) {
        const buf = await slideLocators.nth(i).screenshot({ type: 'png' });
        pngs.push(buf);
      }
    } finally {
      await browser.close();
    }

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const targetDir = this.postDir(id);
    const tempDir = join(this.dir, `.render-${randomUUID()}`);
    await mkdir(tempDir, { mode: 0o700 });
    const slides = pngs.map((_, i) => `slide-${String(i + 1).padStart(2, '0')}.png`);
    const post: BlogPost = {
      id,
      title: input.title,
      subtitle: input.subtitle || '',
      authorName: input.authorName || 'PhyAI',
      theme: input.theme,
      aspectRatio: input.aspectRatio,
      scale,
      fontSize: input.fontSize,
      pixelWidth: dims.width * scale,
      pixelHeight: dims.height * scale,
      markdown: input.markdown,
      topics: input.topics.map(t => t.replace(/^#/u, '').trim()).filter(Boolean),
      slides,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
    try {
      for (let i = 0; i < slides.length; i++) {
        await writeFile(join(tempDir, slides[i]!), pngs[i]!, { mode: 0o600 });
      }
      await writeFile(join(tempDir, 'blog.json'), JSON.stringify(post, null, 2), { mode: 0o600 });
      await rm(targetDir, { recursive: true, force: true });
      await rename(tempDir, targetDir);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    return post;
  }
}
