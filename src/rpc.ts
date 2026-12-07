import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Tool } from './model.js';
import type { TrendTool } from './trends/tools.js';

const maxBody = 1024 * 1024;

export async function readJson(input: IncomingMessage, limit=maxBody) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) throw new Error('请求或响应超过大小限制。');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
export function call(socketPath: string, method: Tool | TrendTool, params: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    const body = JSON.stringify({method, params});
    const req = request({socketPath, path: '/rpc', method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    }}, response => {
      void readJson(response).then(value => {
        const result = value as {error?: string; result?: unknown};
        if (response.statusCode !== 200) reject(new Error(result.error || '抖音本机服务请求失败。'));
        else resolve(result.result);
      }, reject);
    });
    req.setTimeout(10 * 60_000, () => req.destroy(new Error('本机请求超时，请查询原任务确认结果。')));
    req.on('error', (error: NodeJS.ErrnoException) => {
      reject(['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '')
        ? new Error('抖音本机服务未运行。请启动 npm run service 或安装 LaunchAgent。')
        : error);
    });
    req.end(body);
  });
}
