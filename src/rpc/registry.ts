import type { z } from 'zod';
import { UserAction } from '../model.js';

export type RpcContext = {
  method: string;
  rawParams: unknown;
  params: unknown;
  result?: unknown;
  state: Record<string, unknown>;
};

export type RpcMiddleware = (ctx: RpcContext, next: () => Promise<void>) => Promise<void> | void;
type ToolEntry = {
  schema: z.ZodType;
  handler: (params: unknown) => Promise<unknown> | unknown;
  formatError?: (issues: z.ZodIssue[]) => string;
};

export function rpcAuditLogger(options: { verbose?: boolean; log?: (line: string) => void } = {}): RpcMiddleware {
  const log = options.log ?? (line => console.error(line));
  return async (ctx, next) => {
    const start = Date.now();
    try {
      await next();
      const ms = Date.now() - start;
      if (options.verbose || ms >= 2000) {
        log(`[rpc] ${ctx.method} ok (${ms}ms)`);
      }
    } catch (error) {
      const ms = Date.now() - start;
      const msg = error instanceof Error ? error.message : 'unknown';
      log(`[rpc] ${ctx.method} fail (${ms}ms): ${msg.slice(0, 140)}`);
      throw error;
    }
  };
}

export class RpcDispatcher {
  private readonly middlewares: RpcMiddleware[] = [];
  private readonly tools = new Map<string, ToolEntry>();

  use(mw: RpcMiddleware) {
    this.middlewares.push(mw);
    return this;
  }

  register<T>(
    method: string,
    schema: z.ZodType<T>,
    handler: (params: T) => Promise<unknown> | unknown,
    formatError?: (issues: z.ZodIssue[]) => string,
  ) {
    this.tools.set(method, {
      schema,
      handler: params => handler(params as T),
      formatError,
    });
    return this;
  }

  has(method: string) {
    return this.tools.has(method);
  }

  async dispatch(method: unknown, rawParams: unknown): Promise<unknown> {
    if (typeof method !== 'string' || !this.tools.has(method)) {
      throw new UserAction('未知 MCP 操作。');
    }
    const entry = this.tools.get(method)!;
    const ctx: RpcContext = { method, rawParams, params: rawParams, state: {} };

    const validateAndRun: RpcMiddleware = async c => {
      const parsed = entry.schema.safeParse(c.rawParams);
      if (!parsed.success) {
        const message = entry.formatError
          ? entry.formatError(parsed.error.issues)
          : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n');
        throw new UserAction(message);
      }
      c.params = parsed.data;
      c.result = await entry.handler(parsed.data);
    };

    const chain = [...this.middlewares, validateAndRun];
    const step = async (index: number): Promise<void> => {
      if (index >= chain.length) return;
      const mw = chain[index]!;
      let called = false;
      await mw(ctx, async () => {
        if (called) throw new Error('RPC 中间件 next() 被重复调用。');
        called = true;
        await step(index + 1);
      });
    };
    await step(0);
    return ctx.result;
  }
}
