import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import { UserAction } from '../model.js';
import { readJson } from '../rpc.js';

export type HttpContext = {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  authority: string;
  params: Record<string, string>;
  state: Record<string, unknown>;
  responded: boolean;
  statusCode: number;
  json: (code: number, value: unknown) => void;
  send: (code: number, contentType: string, content: Buffer | string) => void;
  body: <T>(schema: z.ZodType<T>, limit?: number) => Promise<T>;
};

export type HttpMiddleware = (ctx: HttpContext, next: () => Promise<void>) => Promise<void> | void;
export type RouteHandler = (ctx: HttpContext) => Promise<void> | void;

type Route = {
  method: string;
  exact?: string;
  pattern?: RegExp;
  paramNames?: string[];
  handler: RouteHandler;
};

export class HttpApp {
  private readonly middlewares: HttpMiddleware[] = [];
  private readonly routes: Route[] = [];

  use(mw: HttpMiddleware) {
    this.middlewares.push(mw);
    return this;
  }

  route(method: string, pathOrPattern: string | RegExp, handler: RouteHandler, paramNames?: string[]) {
    if (typeof pathOrPattern === 'string') {
      this.routes.push({ method: method.toUpperCase(), exact: pathOrPattern, handler });
    } else {
      this.routes.push({ method: method.toUpperCase(), pattern: pathOrPattern, paramNames, handler });
    }
    return this;
  }

  get(pathOrPattern: string | RegExp, handler: RouteHandler, paramNames?: string[]) {
    return this.route('GET', pathOrPattern, handler, paramNames);
  }

  post(pathOrPattern: string | RegExp, handler: RouteHandler, paramNames?: string[]) {
    return this.route('POST', pathOrPattern, handler, paramNames);
  }

  private matchRoute(method: string, path: string): { handler: RouteHandler; params: Record<string, string> } | null {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      if (route.exact !== undefined) {
        if (route.exact === path) return { handler: route.handler, params: {} };
        continue;
      }
      if (route.pattern) {
        const m = route.pattern.exec(path);
        if (!m) continue;
        const params: Record<string, string> = {};
        for (let i = 1; i < m.length; i++) {
          const key = route.paramNames?.[i - 1] ?? String(i);
          if (m[i] !== undefined) params[key] = m[i]!;
        }
        return { handler: route.handler, params };
      }
    }
    return null;
  }

  handle(req: IncomingMessage, res: ServerResponse, authority: string): Promise<void> {
    const rawUrl = req.url ?? '';
    const qIndex = rawUrl.indexOf('?');
    const ctx: HttpContext = {
      req,
      res,
      method: (req.method ?? 'GET').toUpperCase(),
      path: qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl,
      authority,
      params: {},
      state: {},
      responded: false,
      statusCode: 404,
      json(code, value) {
        if (ctx.responded || res.writableEnded) return;
        ctx.responded = true;
        ctx.statusCode = code;
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
      },
      send(code, contentType, content) {
        if (ctx.responded || res.writableEnded) return;
        ctx.responded = true;
        ctx.statusCode = code;
        res.writeHead(code, { 'content-type': contentType });
        res.end(content);
      },
      async body<T>(schema: z.ZodType<T>, limit?: number) {
        if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
          throw new UserAction('需要 JSON 请求。');
        }
        const value = await readJson(req, limit).catch(() => undefined);
        const parsed = schema.safeParse(value);
        if (!parsed.success) {
          throw new UserAction(parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('，'));
        }
        return parsed.data;
      },
    };

    const dispatch = async (index: number): Promise<void> => {
      if (index < this.middlewares.length) {
        const mw = this.middlewares[index]!;
        let called = false;
        await mw(ctx, async () => {
          if (called) throw new Error('中间件 next() 被重复调用。');
          called = true;
          await dispatch(index + 1);
        });
        return;
      }
      const matched = this.matchRoute(ctx.method, ctx.path);
      if (matched) {
        ctx.params = matched.params;
        await matched.handler(ctx);
      }
      if (!ctx.responded && !res.writableEnded) {
        ctx.json(404, { error: '找不到此页面。' });
      }
    };

    return dispatch(0);
  }
}
