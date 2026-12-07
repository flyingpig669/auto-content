import OpenCC from 'opencc-js/t2cn';
import type { TranslationRuntimeConfig } from './settings.js';

const simplify = OpenCC.Converter({ from: 't', to: 'cn' });

export function looksChinese(language = '', text = '') {
  const lang = language.trim().toLowerCase();
  if (/^zh(?:[-_]|$)/u.test(lang)) return true;
  if (lang && !['und', 'zxx', 'qme', 'qht', 'art'].includes(lang)) return false;
  const body = text.replace(/https?:\/\/\S+|@\w+|#\S+/gu, '').trim();
  if (!body) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af]/u.test(body)) return false;
  const han = (body.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (body.match(/[A-Za-z]/gu) ?? []).length;
  return han >= 4 && han >= latin;
}

function splitChunks(text: string, maxLen = 1200): string[] {
  const paragraphs = text.split(/\n{2,}/u);
  const chunks: string[] = [];
  let current = '';
  for (const para of paragraphs) {
    if (!current) {
      current = para;
    } else if (current.length + para.length + 2 <= maxLen) {
      current += '\n\n' + para;
    } else {
      chunks.push(current);
      current = para;
    }
  }
  if (current) chunks.push(current);
  return chunks.flatMap(chunk => {
    if (chunk.length <= maxLen) return [chunk];
    const parts: string[] = [];
    for (let i = 0; i < chunk.length; i += maxLen) parts.push(chunk.slice(i, i + maxLen));
    return parts;
  });
}

function resolveConfig(config?: Partial<TranslationRuntimeConfig>): TranslationRuntimeConfig {
  const envKey = (process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)?.trim() || undefined;
  const llmApiKey = config && 'llmApiKey' in config ? config.llmApiKey?.trim() || undefined : envKey;
  const defaultBaseUrl = process.env.LLM_BASE_URL?.trim()
    || (process.env.DEEPSEEK_API_KEY && !config?.llmApiKey ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');
  const llmBaseUrl = (config?.llmBaseUrl?.trim() || defaultBaseUrl).replace(/\/+$/u, '');
  const defaultModel = process.env.LLM_MODEL?.trim()
    || (llmBaseUrl.includes('deepseek') ? 'deepseek-chat' : 'gpt-4o-mini');
  const llmModel = config?.llmModel?.trim() || defaultModel;
  return {
    provider: config?.provider ?? 'auto',
    ...(llmApiKey ? { llmApiKey } : {}),
    llmBaseUrl,
    llmModel,
  };
}

async function translateViaLlm(text: string, config: TranslationRuntimeConfig): Promise<string> {
  if (!config.llmApiKey) throw new Error('尚未配置大模型 API Key。');
  const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llmApiKey}` },
    body: JSON.stringify({
      model: config.llmModel,
      temperature: 0.2,
      messages: [
        { role: 'system', content: '你是专业的科技与金融中文翻译。将用户提供的社交媒体原帖准确、自然地翻译为简体中文，保留段落换行与专业术语（如 BTC、AI、OpenSSH），不要添加多余解释。' },
        { role: 'user', content: text },
      ],
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const snippet = detail.replace(/\s+/gu, ' ').slice(0, 120);
    throw new Error(`大模型接口返回 HTTP ${res.status}${snippet ? `：${snippet}` : ''}`);
  }
  const data = await res.json() as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('大模型未返回有效译文。');
  return simplify(content);
}

async function translateChunkViaGoogle(chunk: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as unknown[];
  const segments = Array.isArray(data[0]) ? data[0] : [];
  const joined = segments.map(item => (Array.isArray(item) && typeof item[0] === 'string' ? item[0] : '')).join('');
  if (!joined.trim()) throw new Error('empty translation');
  return simplify(joined.trim());
}

export async function translateToChinese(
  text: string,
  language = '',
  config?: Partial<TranslationRuntimeConfig>,
): Promise<{ text: string; provider: 'chinese' | 'llm' | 'google'; model?: string }> {
  const trimmed = text.trim();
  if (!trimmed) return { text: '', provider: 'chinese' };
  if (looksChinese(language, trimmed)) {
    return { text: simplify(trimmed), provider: 'chinese' };
  }
  const resolved = resolveConfig(config);
  if (resolved.provider === 'llm') {
    const llm = await translateViaLlm(trimmed, resolved);
    return { text: llm, provider: 'llm', model: resolved.llmModel };
  }
  if (resolved.provider === 'auto' && resolved.llmApiKey) {
    const llm = await translateViaLlm(trimmed, resolved).catch(() => null);
    if (llm) return { text: llm, provider: 'llm', model: resolved.llmModel };
  }

  const chunks = splitChunks(trimmed, 1200);
  const translated: string[] = [];
  for (const chunk of chunks) {
    translated.push(await translateChunkViaGoogle(chunk));
  }
  return { text: translated.join('\n\n'), provider: 'google' };
}
