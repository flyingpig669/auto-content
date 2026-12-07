import type { Agent } from '../agent.js';
import type { AutomationItemLog, AutomationRule, Content } from '../model.js';
import type { Archive } from '../trends/archive.js';

export type AutoPublishJob = Awaited<ReturnType<Agent['douyin_auto_publish']>>;

export type PublishContext = {
  archive: Archive;
  rule: AutomationRule;
  images: string[];
  scheduledAt?: string;
  content?: Extract<Content, { kind: 'gallery' }>;
  skipReason?: string;
  job?: AutoPublishJob;
  workUrl?: string;
  log?: AutomationItemLog;
  state: Record<string, unknown>;
};

export type PublishMiddleware = (ctx: PublishContext, next: () => Promise<void>) => Promise<void> | void;

export class PublishPipeline {
  private readonly middlewares: PublishMiddleware[] = [];

  use(mw: PublishMiddleware) {
    this.middlewares.push(mw);
    return this;
  }

  async run(ctx: PublishContext, tail: PublishMiddleware[]): Promise<PublishContext> {
    const chain = [...this.middlewares, ...tail];
    const dispatch = async (index: number): Promise<void> => {
      if (index >= chain.length) return;
      const mw = chain[index]!;
      let called = false;
      await mw(ctx, async () => {
        if (called) throw new Error('发布管线中间件 next() 被重复调用。');
        called = true;
        await dispatch(index + 1);
      });
    };
    await dispatch(0);
    return ctx;
  }
}
