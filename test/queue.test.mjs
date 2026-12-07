import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PublishQueue } from '../dist/queue.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('发布队列：FIFO 串行防冲突、支持取消排队、失败重试与清理已结束任务', async () => {
  const queue = new PublishQueue({ maxAutoRetries: 0 });
  const order = [];
  let failOnce = true;

  const t1 = queue.enqueue({ kind: 'archive_publish', title: '任务1', account: 'main', archiveId: '101' }, async ctx => {
    order.push('start-1');
    ctx.setStage('正在上传图文', 50);
    await sleep(40);
    order.push('end-1');
    return { message: '已发布', musicLabel: '已配乐 · 心想事成', workUrl: 'https://www.douyin.com/video/101' };
  });
  const t2 = queue.enqueue({ kind: 'archive_publish', title: '任务2', account: 'main', archiveId: '102' }, async () => {
    order.push('start-2');
    return { message: '会被取消' };
  });
  const t3 = queue.enqueue({ kind: 'direct_publish', title: '任务3', account: 'main' }, async () => {
    order.push('start-3');
    if (failOnce) {
      failOnce = false;
      throw new Error('模拟网络超时');
    }
    return { message: '重试后成功' };
  });

  // t2 尚在排队时可立即取消
  const cancelled = queue.cancel(t2.id);
  assert.equal(cancelled.status, 'cancelled');

  // 等待 t1 与 t3 串行结束
  for (let i = 0; i < 40 && queue.snapshot().counts.active > 0; i++) await sleep(20);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-3']);

  const snap1 = queue.snapshot();
  assert.equal(snap1.counts.completed, 1);
  assert.equal(snap1.counts.failed, 1);
  const done1 = snap1.items.find(item => item.id === t1.id);
  assert.equal(done1.musicLabel, '已配乐 · 心想事成');
  assert.equal(done1.workUrl, 'https://www.douyin.com/video/101');
  const failed3 = snap1.items.find(item => item.id === t3.id);
  assert.equal(failed3.status, 'failed');
  assert.match(failed3.error, /模拟网络超时/);

  // 重试失败的 t3
  const retried = queue.retry(t3.id);
  for (let i = 0; i < 40 && queue.snapshot().counts.active > 0; i++) await sleep(20);
  const snap2 = queue.snapshot();
  const retriedItem = snap2.items.find(item => item.id === retried.id);
  assert.equal(retriedItem.status, 'completed');
  assert.equal(retriedItem.message, '重试后成功');

  // 清理全部已结束任务
  const cleared = queue.clearFinished();
  assert.equal(cleared.removed, 4);
  assert.equal(queue.snapshot().items.length, 0);
});

test('发布队列：失败自动重试，支持最多尝试次数上限与配置持久化', async () => {
  const queue = new PublishQueue({ maxAutoRetries: 2, retryDelayMs: 30 });
  let flakyCount = 0;
  const okTask = queue.enqueue({ kind: 'direct_publish', title: '抖动任务', account: 'main' }, async () => {
    flakyCount++;
    if (flakyCount < 3) throw new Error(`第 ${flakyCount} 次网络抖动`);
    return { message: '第 3 次成功' };
  });

  let alwaysFailCount = 0;
  const failTask = queue.enqueue({ kind: 'direct_publish', title: '必败任务', account: 'main' }, async () => {
    alwaysFailCount++;
    throw new Error('永久失败');
  });

  for (let i = 0; i < 60 && queue.snapshot().counts.active > 0; i++) await sleep(20);
  const snap = queue.snapshot();
  assert.equal(flakyCount, 3);
  assert.equal(alwaysFailCount, 3);
  const okRow = snap.items.find(i => i.id === okTask.id);
  assert.equal(okRow.status, 'completed');
  assert.equal(okRow.attempts, 3);
  assert.equal(okRow.maxAttempts, 3);
  const failRow = snap.items.find(i => i.id === failTask.id);
  assert.equal(failRow.status, 'failed');
  assert.equal(failRow.attempts, 3);
  assert.equal(failRow.maxAttempts, 3);

  // 动态调整最大重试次数为 1（共 2 次尝试）
  queue.updateConfig({ maxAutoRetries: 1 });
  let cappedCount = 0;
  const capped = queue.enqueue({ kind: 'direct_publish', title: '上限2次', account: 'main' }, async () => {
    cappedCount++;
    return { failed: true, message: '提交受阻' };
  });
  for (let i = 0; i < 40 && queue.snapshot().counts.active > 0; i++) await sleep(20);
  assert.equal(cappedCount, 2);
  const cappedRow = queue.snapshot().items.find(i => i.id === capped.id);
  assert.equal(cappedRow.status, 'failed');
  assert.equal(cappedRow.attempts, 2);
  assert.equal(cappedRow.maxAttempts, 2);
});

test('全部暂停与单项暂停独立，等待验证的任务必须单独恢复', async () => {
  const queue = new PublishQueue({ maxAutoRetries: 0 });
  queue.setPaused(true);
  const order = [];
  const first = queue.enqueue({ kind: 'direct_publish', title: '验证任务', account: 'main' }, async ctx => {
    order.push('first');
    await ctx.checkpoint('请输入验证码', 'main');
    order.push('verified');
    return {};
  });
  const second = queue.enqueue({ kind: 'direct_publish', title: '下一个任务', account: 'main' }, async () => {
    order.push('second');
    return {};
  });
  queue.setPaused(true, second.id);
  assert.deepEqual(order, []);
  queue.setPaused(false);
  const waiting = queue.snapshot().items.find(item => item.id === first.id);
  assert.equal(waiting.waitingForResume, true);
  assert.equal(waiting.verificationMessage, '请输入验证码');
  queue.setPaused(true);
  queue.setPaused(false);
  assert.deepEqual(order, ['first']);
  queue.setPaused(false, first.id);
  for (let i = 0; i < 30 && order.length < 2; i++) await sleep(10);
  assert.deepEqual(order, ['first', 'verified']);
  queue.setPaused(false, second.id);
  assert.deepEqual(order, ['first', 'verified', 'second']);
});

test('提交结果待核对时，禁止队列自动与手动重发', async () => {
  const queue = new PublishQueue({ maxAutoRetries: 2, retryDelayMs: 20 });
  let attempts = 0;
  const task = queue.enqueue({ kind: 'direct_publish', title: '待核对', account: 'main' }, async () => {
    attempts++;
    return { failed: true, requiresReview: true, submissionId: 'original' };
  });
  for (let i = 0; i < 30 && queue.snapshot().counts.active; i++) await sleep(10);
  assert.equal(attempts, 1);
  assert.equal(queue.snapshot().items[0].submissionId, 'original');
  assert.throws(() => queue.retry(task.id), /回查原发布记录/);
});
