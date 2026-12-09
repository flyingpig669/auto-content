import { chromeBridge } from './chrome-x.js';

export async function sampleChromeSearch(api, input, { onProgress } = {}) {
  const plan = await api('/api/trends/chrome-plan', input);
  const total = plan.queries.length;
  // Extensions without search-tabs can still search in the default authorized tab.
  const connections = input.concurrency > 1 && total > 1
    ? await chromeBridge('search-tabs').catch(() => null)
    : null;
  const tabIds = connections?.tabs?.length
    ? connections.tabs.slice(0, Math.min(input.concurrency, total)).map(tab => tab.id)
    : [undefined];
  const batches = [];
  const failures = [];
  const active = new Set();
  let next = 0;
  let finished = 0;
  const report = () => onProgress?.({ finished, total, active: [...active] });
  const start = plan.asOf - input.hours * 3600_000;
  await Promise.all(tabIds.map(async tabId => {
    while (next < total) {
      const index = next++;
      const { keyword, url, retryUrl } = plan.queries[index];
      active.add(keyword);
      report();
      try {
        let { rows } = await chromeBridge('search', { url, tabId });
        if (!rows.some(row => Date.parse(row.date) >= start && Date.parse(row.date) <= plan.asOf)) {
          const retried = await chromeBridge('search', { url: retryUrl, tabId });
          if (retried.rows.length) rows = retried.rows;
        }
        batches[index] = { keyword, rows };
      } catch (error) {
        failures[index] = { keyword, message: error.message };
      } finally {
        active.delete(keyword);
        finished++;
        report();
      }
    }
  }));
  if (!batches.some(Boolean)) throw new Error(failures.find(Boolean)?.message ?? 'X 搜索失败。');
  return {
    sample: { input, asOf: plan.asOf, batches: batches.filter(Boolean) },
    failures: failures.filter(Boolean),
    total,
    concurrency: tabIds.length,
  };
}
