import { z } from 'zod';
import { UserAction } from './model.js';

export const wechatSettingsSchema = z.strictObject({
  name: z.string().trim().min(1).max(40),
  appId: z.string().trim().regex(/^wx[a-zA-Z0-9]{16}$/u, '请输入公众号 AppID。'),
  appSecret: z.string().trim().min(1).max(128).optional(),
  allowPublish: z.boolean().default(false),
});

export type WechatSettings = Omit<z.output<typeof wechatSettingsSchema>, 'appSecret'> & { appSecret: string };

export class WechatError extends UserAction {
  constructor(readonly code: number) {
    const messages: Record<number, string> = {
      40001: '请检查公众号 AppID 和 AppSecret。',
      40007: '微信草稿或图片素材已不存在，请到公众号后台核对。',
      40125: '请检查公众号 AppSecret。',
      40164: '请在微信开发者平台将本机公网出口 IP 加入 API 白名单。',
      42001: '微信访问令牌已过期。',
      45009: '公众号接口已达到调用限额。',
      48001: '当前公众号没有这个接口的权限，请在微信开发者平台核对。',
      50002: '公众号接口权限受限，请检查账号状态。',
    };
    super(`微信接口错误 ${code}。 ${messages[code] ?? '请在公众号后台检查接口权限和提交内容。'}`);
  }
}

type WechatResponse = Record<string, unknown>;

export function requiredField(data: WechatResponse, key: string) {
  if (typeof data[key] !== 'string' || !data[key]) throw new UserAction('微信返回的数据不完整，请到公众号后台核对。');
  return data[key];
}

export class WechatApi {
  private tokens = new WeakMap<WechatSettings, { value: string; expiresAt: number }>();
  private refreshing = new WeakMap<WechatSettings, Promise<string>>();

  constructor(private readonly transport: typeof fetch = fetch) {}

  private async request(path: string, body: object | FormData, query: Record<string, string> = {}) {
    const url = new URL(path, 'https://api.weixin.qq.com');
    url.search = new URLSearchParams(query).toString();
    let data: WechatResponse | null = null;
    try {
      const response = await this.transport(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
        ...(body instanceof FormData
          ? { body }
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (response.ok) data = await response.json();
    } catch {
      throw new UserAction('未收到微信接口的有效响应，请检查网络。');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new UserAction('未收到微信接口的有效响应，请检查网络。');
    }
    if (typeof data.errcode === 'number' && data.errcode !== 0) throw new WechatError(data.errcode);
    return data;
  }

  private async token(account: WechatSettings) {
    const cached = this.tokens.get(account);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = this.refreshing.get(account);
    if (pending) return pending;
    const refresh = this.request('/cgi-bin/stable_token', {
      grant_type: 'client_credential', appid: account.appId, secret: account.appSecret, force_refresh: false,
    }).then(data => {
      const value = requiredField(data, 'access_token');
      const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 7200;
      this.tokens.set(account, { value, expiresAt: Date.now() + Math.max(0, expiresIn - 120) * 1000 });
      return value;
    });
    this.refreshing.set(account, refresh);
    try {
      return await refresh;
    } finally {
      this.refreshing.delete(account);
    }
  }

  async invoke(account: WechatSettings, path: string, body: object | FormData, query: Record<string, string> = {}) {
    const token = await this.token(account);
    try {
      return await this.request(path, body, { ...query, access_token: token });
    } catch (error) {
      if (!(error instanceof WechatError) || ![40001, 42001].includes(error.code)) throw error;
      if (this.tokens.get(account)?.value === token) this.tokens.delete(account);
      return this.request(path, body, { ...query, access_token: await this.token(account) });
    }
  }

  async check(account: WechatSettings) {
    await this.invoke(account, '/cgi-bin/draft/count', {});
    let canPublish = false;
    if (account.allowPublish) {
      try {
        await this.invoke(account, '/cgi-bin/freepublish/batchget', { offset: 0, count: 1, no_content: 1 });
        canPublish = true;
      } catch (error) {
        if (!(error instanceof WechatError) || ![48001, 50002].includes(error.code)) throw error;
      }
    }
    return { canPublish };
  }
}
