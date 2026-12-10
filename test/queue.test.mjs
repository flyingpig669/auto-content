import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  assert.throws(() => queue.retry(t3.id), /已有重试任务/);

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
  assert.equal(queue.clearFinished().removed, 0);
  assert.equal(queue.snapshot().items.length, 1);
});

test('服务重启保留暂停中的收藏任务，恢复时可退回待发而不会执行', async t => {
  const root=await mkdtemp(join(tmpdir(),'hub-paused-restart-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const old=new PublishQueue({root});
  old.setPaused(true);
  const job=old.enqueue({kind:'direct_publish',title:'未执行',account:'main',collectionId:'paused-source'},async()=>assert.fail());
  const restored=new PublishQueue({root});
  assert.equal(restored.snapshot().items[0].status,'failed');
  assert.match(restored.snapshot().items[0].error,/尚未执行/u);
  restored.returnFailedCollection(job.id,id=>assert.equal(id,'paused-source'));
});

test('本机排期入队后保留关联，失败后可退回待发台', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-local-schedule-history-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const queue = new PublishQueue({ root });
  const task = queue.enqueue({kind:'direct_publish',title:'待执行排期',account:'main',collectionId:'scheduled-item'},async()=>({
    submissionId:'local-schedule',
    publication:{state:'queued',mode:'local',scheduledAtBeijing:'2026-12-10 23:00',message:null},
  }));
  for (let i=0; i<30 && queue.snapshot().counts.active; i++) await sleep(10);
  const restarted=new PublishQueue({root});
  assert.equal(restarted.clearFinished().removed,0);
  assert.equal(restarted.hasActiveCollectionTask('scheduled-item'),true);
  restarted.recordPublicationLookup('local-schedule',
    {state:'blocked',mode:'local',scheduledAtBeijing:'2026-12-10 23:00',message:'账号需要重新登录'},null);
  assert.equal(restarted.snapshot().items[0].status,'failed');
  restarted.returnFailedCollection(task.id,id=>assert.equal(id,'scheduled-item'));
});

test('发布成功回执仍待核实的收藏任务在重启后保留', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-pending-receipt-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const queue = new PublishQueue({ root });
  const task = queue.enqueue({ kind:'direct_publish', title:'回执待核实', account:'main', collectionId:'item-1' }, async () => ({
    submissionId:'original-receipt',
    publication:{state:'submitted',mode:'now',scheduledAtBeijing:null,message:null,receipt:'发布成功'},
  }));
  for (let i=0; i<30 && queue.snapshot().counts.active; i++) await sleep(10);
  const restarted = new PublishQueue({ root });
  const restored = restarted.snapshot().items[0];
  assert.equal(restored.requiresReview,true);
  assert.equal(restored.publication.receipt,'发布成功');
  assert.throws(() => restarted.retry(task.id), /回查原发布记录/);
  assert.equal(restarted.clearFinished().removed,0);
  restarted.recordPublicationLookup('original-receipt',
    {state:'published',mode:'now',scheduledAtBeijing:null,message:null,receipt:'发布成功'},null);
  assert.equal(restarted.snapshot().items[0].requiresReview,false);
  assert.equal(new PublishQueue({ root }).snapshot().items.length,0);
});

test('确定性配置失败只执行一次，重启后可退回待发或清理单条记录', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-failed-queue-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const queue = new PublishQueue({ root, maxAutoRetries:2 });
  let attempts = 0;
  const created = queue.enqueue({ kind:'direct_publish', title:'超长文案', account:'main', collectionId:'item-1' }, async () => {
    attempts++;
    throw new Error('页面未完整保留填写内容（写入 1731 字，页面保留 1001 字）');
  });
  for (let i=0; i<30 && queue.snapshot().counts.active; i++) await sleep(10);
  assert.equal(attempts,1);
  assert.equal(queue.snapshot().items[0].failureAction,'caption');
  assert.throws(()=>queue.retry(created.id),/修正配置/);
  const restarted = new PublishQueue({ root });
  assert.equal(restarted.snapshot().items[0].restored,true);
  restarted.returnFailedCollection(created.id,id=>assert.equal(id,'item-1'));
  assert.throws(()=>restarted.returnFailedCollection(created.id,()=>assert.fail()),/无法退回待发/);
  assert.equal(new PublishQueue({ root }).snapshot().items[0].returnedToStaging,true);
  restarted.removeFailed(created.id);
  assert.equal(new PublishQueue({ root }).snapshot().items.length,0);
});

test('可删除暂停的排队任务和已在检查点暂停的任务', async () => {
  const queue = new PublishQueue({ maxAutoRetries: 2, retryDelayMs: 20 });
  queue.setPaused(true);
  let removedTaskRan = false;
  const held = queue.enqueue({ kind: 'direct_publish', title: '暂停中的排队任务', account: 'main' }, async () => {
    removedTaskRan = true;
    return {};
  });
  queue.deletePaused(held.id);
  const verifying = queue.enqueue({ kind: 'direct_publish', title: '等待验证码', account: 'main' }, async ctx => {
    await ctx.checkpoint('请完成验证码', 'main');
    removedTaskRan = true;
    return {};
  });
  let nextTaskRan = false;
  const next = queue.enqueue({ kind: 'direct_publish', title: '后续任务', account: 'main' }, async () => {
    nextTaskRan = true;
    return {};
  });
  queue.setPaused(false);
  assert.throws(() => queue.deletePaused(next.id), /仅可删除已暂停/);
  assert.equal(queue.snapshot().items.find(item => item.id === verifying.id).waitingForResume, true);
  queue.deletePaused(verifying.id);
  for (let i = 0; i < 30 && queue.snapshot().counts.active; i++) await sleep(10);
  assert.equal(removedTaskRan, false);
  assert.equal(nextTaskRan, true);
  assert.deepEqual(queue.snapshot().items.map(item => item.id), [next.id]);
});
