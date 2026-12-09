import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { Agent } from '../dist/agent.js';
import { Store } from '../dist/store.js';
import { startDashboard } from '../dist/dashboard.js';
import { TrendSettings } from '../dist/trends/settings.js';
import { Trends } from '../dist/trends/tools.js';

test('一键删除只移除当前筛选内可删除的本机记录，保留发布证据和排期', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'work-records-'));
  const store = new Store(join(root, 'jobs.sqlite'));
  const trends = new Trends(new TrendSettings(join(root, 'trends')));
  const agent = new Agent(store, { works: async () => [] }, root);
  store.addAccount('main');
  store.bind('main', 'owner');
  store.addAccount('other');
  store.bind('other', 'another');
  const future = Date.now() + 3_600_000;
  function create(account, title, state, scheduledAt = null) {
    const draft = store.saveDraft(account, { kind:'article', title, body:'正文', visibility:'public', topics:[], images:[] });
    const job = store.confirm(store.preview(account, {
      type:'publish', draft, identity:store.account(account).handle, mode:scheduledAt ? 'local' : 'now', scheduledAt,
    }));
    return store.update(job, state, { dueAt:state === 'queued' ? scheduledAt : null }).submissionId;
  }
  const pending = create('main', '批量清理 · 待核实', 'unknown');
  const submitted = create('main', '批量清理 · 已提交', 'submitted');
  const queued = create('main', '批量清理 · 排期保留', 'queued', future);
  const confirmed = create('main', '批量清理 · 执行前保留', 'confirmed');
  const succeeded = create('main', '其他关键词 · 发布成功', 'published');
  const foreign = create('other', '其他账号记录', 'failed');
  const dashboard = await startDashboard(agent, trends, 0);
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => dashboard.server.close(resolve));
    trends.close();
    store.close();
    await rm(root, { recursive:true, force:true });
  });
  const page = await browser.newPage();
  await page.goto(dashboard.url + '/#works');
  await page.locator('#works-account').selectOption('main');
  await page.locator('#works-form').getByRole('button', { name:/刷新本机排期|查询作品和任务/ }).click();
  const records = page.locator('.works-section').filter({ has:page.getByRole('heading', { name:/发布与排期任务/ }) });
  await records.getByText('批量清理 · 待核实', { exact:true }).waitFor();
  await page.locator('#works-search').fill('批量清理');
  await records.getByRole('heading', { name:/（4）/ }).waitFor();
  page.once('dialog', dialog => {
    assert.match(dialog.message(), /2 条本机任务/);
    return dialog.accept();
  });
  await records.getByRole('button', { name:'一键删除本机记录' }).click();
  await records.getByRole('heading', { name:/（2）/ }).waitFor();
  assert.equal(await records.getByText('批量清理 · 待核实', { exact:true }).count(), 0);
  assert.equal(await records.getByRole('button', { name:'一键删除本机记录' }).isDisabled(), true);
  assert.deepEqual(new Set(store.jobs('main').map(job => job.submissionId)), new Set([queued, confirmed, succeeded]));
  assert.equal(store.job(pending, true).state, 'unknown');
  assert.equal(store.job(submitted, true).state, 'submitted');
  assert.deepEqual(await agent.douyin_hide_job_records('main', [foreign, queued, pending]), { removed:0, skipped:3 });
  assert.equal(store.jobs('other').length, 1);
});
