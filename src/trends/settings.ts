import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { UserAction } from '../model.js';
import { balanceProvider } from './deepseek-balance.js';

const keys = ['xToken', 'braveToken'] as const;
const envKeys = {xToken:'X_BEARER_TOKEN', braveToken:'BRAVE_SEARCH_API_KEY'} as const;
const secret = z.string().trim().regex(/^[!-~]{1,4096}$/).nullable().optional();
export const credentialPatch = z.strictObject({xToken:secret, braveToken:secret});
export type CredentialPatch = z.infer<typeof credentialPatch>;
export const searchMode = z.enum(['free','api']);
export type SearchMode = z.infer<typeof searchMode>;
export const translationProvider = z.enum(['auto','llm','google']);
export type TranslationProvider = z.infer<typeof translationProvider>;
const optionalUrl = z.union([
  z.string().trim().url('请输入有效的 http(s) 接口地址。').refine(value => /^https?:\/\//iu.test(value), '接口地址仅支持 http 或 https。').max(500),
  z.literal(''),
]).nullable().optional();
export const translationPatch = z.strictObject({
  provider: translationProvider.optional(),
  llmApiKey: secret,
  llmBaseUrl: optionalUrl,
  llmModel: z.string().trim().max(120).nullable().optional(),
});
export type TranslationPatch = z.infer<typeof translationPatch>;
export type TranslationRuntimeConfig = {
  provider: TranslationProvider;
  llmApiKey?: string;
  llmBaseUrl: string;
  llmModel: string;
};
export type TranslationStatus = {
  balanceProvider: ReturnType<typeof balanceProvider>;
  provider: TranslationProvider;
  llmConfigured: boolean;
  llmKeyHint: string | null;
  llmBaseUrl: string;
  llmModel: string;
  source: 'saved' | 'env' | 'none';
};
const storedSettings = credentialPatch.extend({
  mode: searchMode.optional(),
  translation: translationPatch.optional(),
});

function maskKey(key?: string): string | null {
  if (!key) return null;
  if (key.length <= 8) return `${key.slice(0, 2)}***`;
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function privateFile(path: string) {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077)) {
      throw new UserAction('配置文件需由当前用户拥有，文件权限设为 600。');
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export class TrendSettings {
  readonly root: string;
  readonly database: string;
  private readonly settingsFile: string;
  constructor(root = process.env.TREND_MCP_DATA_DIR ?? join(homedir(),'Library','Application Support','TrendMCP')) {
    if (!isAbsolute(root)) throw new Error('趋势数据目录必须是绝对路径。');
    mkdirSync(root,{recursive:true,mode:0o700});
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
      throw new Error('趋势数据目录需要由当前用户拥有并设置为仅本人可访问。');
    }
    this.root = root;
    this.database = join(root, 'library.sqlite');
    this.settingsFile = join(root, 'providers.json');
    const existing = lstatSync(this.database, {throwIfNoEntry:false});
    if (existing && (!existing.isFile() || existing.uid !== process.getuid?.())) {
      throw new Error('趋势资料库需要由当前用户拥有。');
    }
  }
  private overrides() {
    const contents = privateFile(this.settingsFile);
    if (!contents) return {};
    try { return storedSettings.parse(JSON.parse(contents)); }
    catch { throw new UserAction('趋势配置无法读取，请检查本机 providers.json。'); }
  }
  mode(): SearchMode { return this.overrides().mode ?? 'free'; }
  getCredentials() {
    const overrides = this.overrides();
    if (overrides.mode !== 'api') return {};
    const legacy = privateFile(join(this.root, '.env'));
    const vars = legacy ? parseEnv(legacy) : {};
    return Object.fromEntries(keys.map(key => {
      const name = envKeys[key];
      const configured = overrides[key] === undefined ? (process.env[name] ?? vars[name]) : overrides[key];
      return [key, configured?.trim() || undefined];
    })) as {xToken?: string; braveToken?: string};
  }
  status() {
    const {xToken, braveToken} = this.getCredentials();
    return {platform:'x' as const, mode:this.mode(), xApi:Boolean(xToken), braveIndex:Boolean(braveToken), hostWebFallback:true};
  }
  save(patch: CredentialPatch) {
    return this.write(credentialPatch.parse(patch));
  }
  setMode(mode: SearchMode) {
    return this.write({mode:searchMode.parse(mode)});
  }
  getTranslationConfig(): TranslationRuntimeConfig {
    const saved = this.overrides().translation ?? {};
    const provider: TranslationProvider = saved.provider ?? 'auto';
    const envKey = (process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)?.trim() || undefined;
    const llmApiKey = saved.llmApiKey === undefined ? envKey : (saved.llmApiKey?.trim() || undefined);
    const defaultBaseUrl = process.env.LLM_BASE_URL?.trim()
      || (process.env.DEEPSEEK_API_KEY && !saved.llmApiKey ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');
    const llmBaseUrl = (saved.llmBaseUrl?.trim() || defaultBaseUrl).replace(/\/+$/u, '');
    const defaultModel = process.env.LLM_MODEL?.trim()
      || (llmBaseUrl.includes('deepseek') ? 'deepseek-chat' : 'gpt-4o-mini');
    const llmModel = saved.llmModel?.trim() || defaultModel;
    return { provider, ...(llmApiKey ? { llmApiKey } : {}), llmBaseUrl, llmModel };
  }
  translationStatus(): TranslationStatus {
    const saved = this.overrides().translation ?? {};
    const cfg = this.getTranslationConfig();
    const hasSavedKey = typeof saved.llmApiKey === 'string' && saved.llmApiKey.trim().length > 0;
    const source = hasSavedKey ? 'saved' : cfg.llmApiKey ? 'env' : 'none';
    return {
      provider: cfg.provider,
      balanceProvider: balanceProvider(cfg),
      llmConfigured: Boolean(cfg.llmApiKey),
      llmKeyHint: maskKey(cfg.llmApiKey),
      llmBaseUrl: cfg.llmBaseUrl,
      llmModel: cfg.llmModel,
      source,
    };
  }
  saveTranslation(patch: TranslationPatch): TranslationStatus {
    const parsed = translationPatch.parse(patch);
    const current = this.overrides().translation ?? {};
    const next = { ...current, ...parsed };
    if (next.llmBaseUrl === '') next.llmBaseUrl = null;
    if (next.llmModel === '') next.llmModel = null;
    this.write({ translation: next });
    return this.translationStatus();
  }
  private write(patch: z.infer<typeof storedSettings>) {
    const next = {...this.overrides(), ...patch};
    const pending = join(this.root, `.providers-${randomUUID()}.tmp`);
    try {
      writeFileSync(pending, JSON.stringify(next), {mode:0o600,flag:'wx'});
      renameSync(pending,this.settingsFile);
    } finally {
      rmSync(pending, {force:true});
    }
    return this.status();
  }
}
