import { z } from 'zod';
import type { AutomationEngine } from '../../automation.js';
import { automationRuleSchema, savedSearchProfileSchema, UserAction } from '../../model.js';
import type { PublishQueue } from '../../queue.js';
import type { HttpApp } from '../kernel.js';

export function registerAutomationRoutes(app: HttpApp, deps: { automation?: AutomationEngine; queue?: PublishQueue }) {
  const { automation, queue } = deps;

  app.get('/api/trends/search-profile', ctx => {
    if (!automation) {
      ctx.json(200, { available: false, profile: savedSearchProfileSchema.parse({}) });
      return;
    }
    ctx.json(200, { available: true, profile: automation.getSearchProfile() });
  });

  app.post('/api/trends/search-profile', async ctx => {
    const incoming = await ctx.body(savedSearchProfileSchema);
    if (!automation) {
      ctx.json(200, { available: false, profile: incoming });
      return;
    }
    ctx.json(200, { available: true, profile: automation.saveSearchProfile(incoming) });
  });

  app.get('/api/automation/status', ctx => {
    if (!automation) {
      ctx.json(200, {
        available: false,
        rule: automationRuleSchema.parse({}),
        running: false,
        lastRunAt: null,
        lastRunAtBeijing: null,
        nextRunAt: null,
        nextRunAtBeijing: null,
        publishedCount: 0,
        totalPublishedCount: 0,
        runs: [],
      });
      return;
    }
    ctx.json(200, { available: true, ...automation.status() });
  });

  app.post('/api/automation/config', async ctx => {
    if (!automation) throw new UserAction('全自动发布服务不可用。');
    const body = await ctx.body(automationRuleSchema);
    ctx.json(200, { available: true, ...automation.saveConfig(body) });
  });

  app.post('/api/automation/run', async ctx => {
    if (!automation) throw new UserAction('全自动发布服务不可用。');
    const body = await ctx.body(z.strictObject({ skipSearch: z.boolean().optional() }));
    const execute = async () => automation.run('manual', { skipSearch: body.skipSearch });
    const run = queue
      ? await queue.track(
        { kind: 'automation_run', title: '全自动流水线执行', account: automation.status().rule.account || '' },
        async qctx => {
          qctx.setStage('正在执行全自动筛选、翻译、配乐与提交…', 45);
          const result = await automation.run('manual', { skipSearch: body.skipSearch, checkpoint: qctx.checkpoint });
          const unresolved = result.items.find(item => item.status === 'failed' && item.submissionId);
          const first = unresolved ?? result.items.find(item => item.workUrl || item.submissionId);
          return {
            value: result,
            summary: {
              title: `全自动流水线（${result.items.length} 条）`,
              musicLabel: first?.musicLabel ?? null,
              workUrl: first?.workUrl ?? null,
              submissionId: first?.submissionId ?? null,
              message: unresolved?.message ?? result.summary,
              failed: result.status === 'failed' || Boolean(unresolved),
              requiresReview: Boolean(unresolved),
            },
          };
        },
      )
      : await execute();
    ctx.json(200, { run, status: { available: true, ...automation.status() } });
  });
}
