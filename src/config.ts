import { chmodSync, mkdirSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 43877;
export const APP_VERSION = '0.2.0';

export type AppConfig = {
  root: string;
  socket: string;
  host: string;
  port: number;
  dev: boolean;
  cwd: string;
  version: string;
  startedAt: number;
};

export function loadConfig(): AppConfig {
  const root = process.env.DOUYIN_AGENT_DATA_DIR ?? join(homedir(), 'Library', 'Application Support', 'DouyinAgent');
  if (!isAbsolute(root)) throw new Error('DOUYIN_AGENT_DATA_DIR 必须是绝对路径。');
  const socket = join(root, 'agent.sock');
  if (Buffer.byteLength(socket) > 103) throw new Error('数据目录路径过长，请设置较短的 DOUYIN_AGENT_DATA_DIR。');
  const rawPort = process.env.CONTENT_HUB_CONFIG_PORT;
  const port = rawPort !== undefined ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('CONTENT_HUB_CONFIG_PORT 必须是 0–65535 之间的整数。');
  }
  const dev = process.env.CONTENT_HUB_DEV === '1' || process.env.NODE_ENV === 'development';
  return {
    root,
    socket,
    host: DEFAULT_HOST,
    port,
    dev,
    cwd: process.cwd(),
    version: APP_VERSION,
    startedAt: Date.now(),
  };
}

export function config() {
  const { root, socket } = loadConfig();
  return { root, socket };
}

export function ensureRoot(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error('数据目录必须是当前用户拥有的真实目录。');
  chmodSync(root, 0o700);
}
