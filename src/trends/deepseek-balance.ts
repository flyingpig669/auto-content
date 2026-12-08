import { z } from 'zod';
import type { TranslationRuntimeConfig } from './settings.js';
import { UserAction } from '../model.js';

const endpoint = 'https://api.deepseek.com/user/balance';
const balanceSchema = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(z.object({
    currency: z.enum(['CNY', 'USD']),
    total_balance: z.string().regex(/^-?\d+(?:\.\d+)?$/u),
  })),
});

export function balanceProvider(config: TranslationRuntimeConfig) {
  if (config.provider === 'google' || !config.llmApiKey) return null;
  if (URL.parse(config.llmBaseUrl)?.origin === new URL(endpoint).origin) return 'deepseek';
  return /(?:^|\/)deepseek(?:[-/]|$)/iu.test(config.llmModel) ? 'gateway' : null;
}

export async function deepseekBalance(config: TranslationRuntimeConfig, request = fetch) {
  if (balanceProvider(config) !== 'deepseek') return null;
  const response = await request(endpoint, {
    headers: { Authorization: `Bearer ${config.llmApiKey}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  }).catch(() => { throw new UserAction('暂时无法连接 DeepSeek 余额接口。'); });
  if (response.status === 401 || response.status === 403) throw new UserAction('请检查 DeepSeek API Key。');
  if (!response.ok) throw new UserAction('DeepSeek 余额暂时无法查询。');
  const result = balanceSchema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new UserAction('DeepSeek 返回的余额格式无法识别。');
  return result.data;
}
