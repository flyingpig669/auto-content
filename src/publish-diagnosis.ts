import type { TranslationRuntimeConfig } from './trends/settings.js';

type Stage = '准备发布预览' | '提交前检查' | '回查提交结果';

export type PublishDiagnosis = (stage: Stage, reason: string) => Promise<string>;

export function createPublishDiagnosis(getConfig: () => TranslationRuntimeConfig): PublishDiagnosis {
  return async (stage, reason) => {
    try {
      const { llmApiKey, llmBaseUrl, llmModel } = getConfig();
      if (!llmApiKey) return '未配置大模型 API Key，请在工作台设置后使用故障分析。';
      const response = await fetch(`${llmBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${llmApiKey}` },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          model: llmModel,
          max_tokens: 300,
          messages: [
            { role: 'system', content: '你负责诊断抖音创作者中心发布异常。用简短中文给出人工检查建议。仅依据给定阶段和故障类型，不宣称已看到页面或查明原因。若已进入回查阶段，先核对原任务和作品列表，不建议再次提交。' },
            { role: 'user', content: JSON.stringify({ stage, reason }) },
          ],
        }),
      });
      if (!response.ok) return `大模型诊断暂不可用（HTTP ${response.status}）。`;
      const data = await response.json() as { choices?: { message?: { content?: unknown } }[] };
      const advice = data.choices?.[0]?.message?.content;
      return typeof advice === 'string' && advice.trim()
        ? `大模型建议：${advice.trim().slice(0, 500)}`
        : '大模型未返回可用诊断。';
    } catch {
      return '大模型诊断暂不可用。';
    }
  };
}
