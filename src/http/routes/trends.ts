import { z } from 'zod';
import { UserAction } from '../../model.js';
import { deepseekBalance } from '../../trends/deepseek-balance.js';
import { searchPosts } from '../../trends/search.js';
import { credentialPatch, searchMode, translationPatch } from '../../trends/settings.js';
import { translateToChinese } from '../../trends/translator.js';
import { trendTools } from '../../trends/tools.js';
import type { Trends } from '../../trends/tools.js';
import { collectChromeResults, xBrowserResults, xSearchForm, xSearchPlan } from '../../trends/x-browser.js';
import type { XBrowser } from '../../trends/x-browser.js';
import type { HttpApp } from '../kernel.js';

const providerCheck = z.strictObject({ provider: z.enum(['x', 'brave']) });

export function registerTrendsRoutes(
  app: HttpApp,
  deps: {
    trends: Trends;
    xBrowser?: Pick<XBrowser, 'open' | 'search' | 'status'> & Partial<Pick<XBrowser, 'capture'>>;
  },
) {
  const { trends, xBrowser } = deps;

  app.post('/api/trends/browser', async ctx => {
    if (!xBrowser) throw new UserAction('X 浏览器服务不可用。');
    await ctx.body(z.strictObject({}));
    ctx.json(200, await xBrowser.open());
  });

  app.post('/api/trends/session', async ctx => {
    if (!xBrowser) throw new UserAction('X 浏览器服务不可用。');
    const { verify } = await ctx.body(z.strictObject({ verify: z.boolean().default(false) }));
    ctx.json(200, await xBrowser.status(verify));
  });

  app.post('/api/trends/chrome-plan', async ctx => {
    ctx.json(200, xSearchPlan(await ctx.body(xSearchForm)));
  });

  app.post('/api/trends/chrome-query', async ctx => {
    const plan = xSearchPlan(await ctx.body(xSearchForm));
    if (plan.queries.length > 1) throw new UserAction('当前标签页使用旧版搜索流程。请刷新工作台后再搜索多个关键词。');
    ctx.json(200, { ...plan, url: plan.queries[0]!.url });
  });

  app.post('/api/trends/chrome-results', async ctx => {
    ctx.json(200, collectChromeResults(await ctx.body(xBrowserResults, 4 * 1024 ** 2)));
  });

  app.post('/api/trends/search', async ctx => {
    if (!xBrowser) throw new UserAction('X 浏览器服务不可用。');
    ctx.json(200, await xBrowser.search(await ctx.body(xSearchForm)));
  });

  app.post('/api/trends/library', async ctx => {
    ctx.json(200, trends.trend_library(await ctx.body(trendTools.trend_library.schema)));
  });

  app.post('/api/trends/save', async ctx => {
    ctx.json(200, trends.trend_save(await ctx.body(trendTools.trend_save.schema)));
  });

  app.post('/api/trends/remove', async ctx => {
    ctx.json(200, trends.trend_remove(await ctx.body(trendTools.trend_remove.schema)));
  });

  app.post('/api/trends/library/clear', async ctx => {
    await ctx.body(z.strictObject({}));
    ctx.json(200, { removed: trends.library.clear() });
  });

  app.post('/api/trends/mode', async ctx => {
    const { mode } = await ctx.body(z.strictObject({ mode: searchMode }));
    ctx.json(200, trends.settings.setMode(mode));
  });

  app.post('/api/trends/credentials', async ctx => {
    ctx.json(200, trends.settings.save(await ctx.body(credentialPatch)));
  });

  app.post('/api/trends/translation', async ctx => {
    ctx.json(200, trends.settings.saveTranslation(await ctx.body(translationPatch)));
  });

  app.get('/api/trends/translation/balance', async ctx => {
    ctx.json(200, { balance: await deepseekBalance(trends.settings.getTranslationConfig()) });
  });

  app.post('/api/trends/translation/test', async ctx => {
    const body = await ctx.body(z.strictObject({
      text: z.string().trim().min(1).max(2000).optional(),
    }));
    const sample = body.text ?? 'BREAKING: Bitcoin developers are upgrading the network cryptography to resist future quantum attacks.';
    const cfg = trends.settings.getTranslationConfig();
    try {
      const result = await translateToChinese(sample, 'en', cfg);
      const fellBack = cfg.provider === 'auto' && Boolean(cfg.llmApiKey) && result.provider === 'google';
      const label = result.provider === 'llm'
        ? `大模型 ${result.model ?? cfg.llmModel}`
        : '内置免费翻译';
      ctx.json(200, {
        ok: true,
        provider: result.provider,
        model: result.model ?? null,
        result: result.text,
        message: fellBack
          ? `大模型调用失败，已自动兜底至内置免费翻译：${result.text}`
          : `测试成功（${label}）：${result.text}`,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : '未知错误';
      ctx.json(200, {
        ok: false,
        provider: cfg.provider,
        model: cfg.llmModel,
        result: null,
        message: `测试失败：${detail}`,
      });
    }
  });

  app.post('/api/trends/translate-text', async ctx => {
    const { text, language } = await ctx.body(z.strictObject({
      text: z.string().trim().min(1).max(40_000),
      language: z.string().max(35).optional(),
    }));
    try {
      const result = await translateToChinese(text, language ?? '', trends.settings.getTranslationConfig());
      ctx.json(200, result);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `（${error.message}）` : '';
      throw new UserAction(`自动翻译服务暂时不可用${detail}，请在配置中心检查网络连接或大模型翻译配置。`);
    }
  });

  app.post('/api/trends/test', async ctx => {
    const { provider } = await ctx.body(providerCheck);
    if (trends.settings.mode() === 'free') throw new UserAction('免费模式下无法测试第三方 API。');
    const credentials = trends.settings.getCredentials();
    const selected = provider === 'x' ? { xToken: credentials.xToken } : { braveToken: credentials.braveToken };
    if (!Object.values(selected)[0]) throw new UserAction('请先保存所选来源的凭据。');
    const result = await searchPosts({ keyword: 'AI Agent', days: 7, limit: 1, sampleSize: 10 }, selected);
    ctx.json(200, {
      ok: result.status === 'ok',
      message: 'reason' in result ? result.reason : '已成功收到搜索响应。',
    });
  });
}
