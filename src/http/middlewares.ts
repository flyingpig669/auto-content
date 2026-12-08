import { readFile } from 'node:fs/promises';
import { UserAction } from '../model.js';
import type { HttpMiddleware } from './kernel.js';

export function securityHeaders(): HttpMiddleware {
  return async (ctx, next) => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff');
    ctx.res.setHeader('Referrer-Policy', 'no-referrer');
    ctx.res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    await next();
  };
}

export function errorHandler(): HttpMiddleware {
  return async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof UserAction) {
        ctx.json(400, { error: error.message });
      } else {
        ctx.state.error = error instanceof Error ? error.message : String(error);
        ctx.json(500, { error: '操作失败，请检查本机服务。' });
      }
    }
  };
}

export function requestLogger(options: { verbose?: boolean; log?: (line: string) => void } = {}): HttpMiddleware {
  const log = options.log ?? (line => console.error(line));
  return async (ctx, next) => {
    const start = Date.now();
    await next();
    const ms = Date.now() - start;
    const isError = ctx.statusCode >= 400;
    const isApi = ctx.path.startsWith('/api/');
    if (options.verbose || (isApi && (isError || ctx.method === 'POST' || ms >= 1500))) {
      const suffix = ctx.state.error ? ` err=${String(ctx.state.error).slice(0, 120)}` : '';
      log(`[http] ${ctx.method} ${ctx.path} -> ${ctx.statusCode} (${ms}ms)${suffix}`);
    }
  };
}

export function localOriginGuard(): HttpMiddleware {
  return async (ctx, next) => {
    if (!ctx.authority || ctx.req.headers.host !== ctx.authority) {
      ctx.json(403, { error: '仅支持本机地址。' });
      return;
    }
    if (ctx.method === 'POST' && ctx.req.headers.origin !== `http://${ctx.authority}`) {
      ctx.json(403, { error: '请从本机配置中心页面操作。' });
      return;
    }
    await next();
  };
}

export type StaticResourceTable = ReadonlyMap<string, readonly [file: string, contentType: string]>;

export async function createStaticAssetsMiddleware(
  webRoot: URL,
  resources: StaticResourceTable,
  options: { dev?: boolean; load?: (file: string, webRoot: URL) => Promise<Buffer> } = {},
): Promise<HttpMiddleware> {
  const load = (file: string) => options.load ? options.load(file, webRoot) : readFile(new URL(file, webRoot));
  const cached = options.dev
    ? null
    : new Map(
      await Promise.all(
        [...resources].map(async ([routePath, [file, type]]) =>
          [routePath, { type, content: await load(file) }] as const,
        ),
      ),
    );

  return async (ctx, next) => {
    if (ctx.method === 'GET' && resources.has(ctx.path)) {
      if (cached) {
        const hit = cached.get(ctx.path);
        if (hit) {
          ctx.send(200, hit.type, hit.content);
          return;
        }
      } else {
        const entry = resources.get(ctx.path);
        if (entry) {
          const [file, type] = entry;
          const content = await load(file);
          ctx.send(200, type, content);
          return;
        }
      }
    }
    await next();
  };
}
