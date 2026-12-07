import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRoot, loadConfig } from '../dist/config.js';

if (process.platform !== 'darwin') throw new Error('此命令用于 macOS。');
const action = process.argv[2];
if (!['install', 'uninstall', 'restart', 'status'].includes(action ?? '')) {
  throw new Error('用法：launch-agent.mjs install|uninstall|restart|status');
}

const label = 'local.douyin-agent.scheduler';
const domain = `gui/${process.getuid()}`;
const target = `${domain}/${label}`;
const plist = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
const service = fileURLToPath(new URL('../dist/service.js', import.meta.url));
const repoDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function launchctl(args, quiet = false) {
  return spawnSync('/bin/launchctl', args, { stdio: quiet ? 'ignore' : 'inherit' }).status === 0;
}

function isLoaded() {
  return launchctl(['print', target], true);
}

async function fetchHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchHealth(port);
    if (health?.ok) return health;
    await sleep(250);
  }
  return null;
}

async function uninstallService() {
  if (isLoaded()) {
    if (!launchctl(['bootout', target])) throw new Error('停止 LaunchAgent 失败。');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && isLoaded()) {
      await sleep(200);
    }
  }
  if (existsSync(plist)) rmSync(plist);
  console.log('LaunchAgent 已卸载。草稿和账号会话仍保存在本机数据目录。');
}

async function installService() {
  if (isLoaded()) throw new Error('已安装服务，请先卸载或直接使用 npm run service:restart。');
  const cfg = loadConfig();
  ensureRoot(cfg.root);
  const environment = { DOUYIN_AGENT_DATA_DIR: cfg.root };
  for (const key of ['TREND_MCP_DATA_DIR', 'CONTENT_HUB_CONFIG_PORT', 'CONTENT_HUB_DEV']) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  const variables = Object.entries(environment)
    .map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`)
    .join('');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>WorkingDirectory</key><string>${xml(repoDir)}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(service)}</string></array>
<key>EnvironmentVariables</key><dict>${variables}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(join(cfg.root, 'service.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(cfg.root, 'service.log'))}</string>
</dict></plist>
`, { mode: 0o600 });
  chmodSync(plist, 0o600);
  if (!launchctl(['bootstrap', domain, plist])) throw new Error('LaunchAgent 安装失败。请在登录后的 macOS 用户会话运行。');
  if (!isLoaded()) throw new Error('LaunchAgent 尚未注册。');
  const health = await waitForHealth(cfg.port);
  if (health) {
    console.log(`LaunchAgent 已启动并就绪：http://127.0.0.1:${health.port}/ (PID ${health.pid}, 目录 ${health.cwd})`);
  } else {
    console.log('LaunchAgent 已注册（等待服务监听端口就绪）。请稍后用 npm run service:status 检查。');
  }
}

async function printStatus() {
  const cfg = loadConfig();
  const loaded = isLoaded();
  const health = await fetchHealth(cfg.port);
  console.log(`LaunchAgent: ${loaded ? '已注册' : '未注册'}`);
  if (!health) {
    console.log(`HTTP 健康检查 (127.0.0.1:${cfg.port}): 未响应`);
    return;
  }
  console.log(`HTTP 健康检查: 正常 (http://127.0.0.1:${health.port}/)`);
  console.log(`PID: ${health.pid} | 版本: ${health.version} | 运行时长: ${health.uptimeSec}s | 绑定账号: ${health.accounts} | DEV热加载: ${health.dev ? '开启' : '关闭'}`);
  console.log(`运行目录: ${health.cwd}`);
  if (resolve(health.cwd) !== repoDir) {
    console.log(`警告：当前运行目录与本仓库 (${repoDir}) 不一致！可运行 npm run service:restart 切换到本仓库。`);
  }
}

if (action === 'install') {
  await installService();
} else if (action === 'uninstall') {
  await uninstallService();
} else if (action === 'restart') {
  await uninstallService();
  await installService();
} else if (action === 'status') {
  await printStatus();
}
