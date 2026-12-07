import { startServiceApp } from './bootstrap.js';

async function main() {
  const app = await startServiceApp();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void app.stop().catch(() => { process.exitCode = 1; });
    });
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : '本机服务启动失败。');
  process.exit(1);
});
