import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../dist/agent.js';
import { Store } from '../dist/store.js';
import { tools, VerificationRequired } from '../dist/model.js';

const epoch = Date.parse('2026-12-06T05:00:00Z');
const article = {kind:'article', title:'冬天在上海', body:'正文示例', images:[], topics:[], visibility:'public'};
function work(id, title, status, scheduledAt = null) {
  return {id, title, status, scheduledAt, platformStatus:status, rawSchedule:null, link:`https://www.douyin.com/video/${id}`};
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'douyin-agent-'));
  let store = new Store(join(root, 'agent.sqlite'), () => state.now);
  const state = {now:epoch, handle:'owner1', clicks:0, rows:[], native:true, outcome:'ok'};
  const browser = {
    async open() {},
    async identity() { return state.handle; },
    async prepare(account, expected, content, time) {
      if (expected !== state.handle) throw Error('identity mismatch');
      return {supported:!time || state.native, visibilityLabel:'公开', formSummary:state.formSummary ?? content.title};
    },
    async works(account, expected, page) {
      state.listReads = (state.listReads ?? 0) + 1;
      await state.listGate;
      if (expected !== state.handle) throw Error('identity mismatch');
      return page === 1 ? state.rows : [];
    },
    async submit(account, expected, content, scheduledAt, visibility, beforeClick) {
      beforeClick();
      state.clicks++;
      if (state.outcome === 'before-result') throw Error('network error');
      if (state.outcome === 'receipt-only') return '发布成功';
      state.rows.unshift(work(String(10000+state.clicks), content.title, scheduledAt ? 'scheduled' : 'reviewing', scheduledAt));
      if (state.outcome === 'verify-after-click') throw new VerificationRequired();
      if (state.outcome === 'after-result') throw Error('network error');
      return '提交成功';
    },
    async change(account, expected, target, action, mark) {
      mark();
      if (action.type === 'reschedule') {
        target.scheduledAt = Date.parse(action.scheduledAt);
        return '修改成功';
      }
      state.rows = state.rows.filter(row => row.id !== target.id);
      return '取消成功';
    },
  };
  let agent = new Agent(store, browser, root, () => state.now);
  await agent.douyin_connect({account:'main', expectedHandle:'owner1'});
  const restart = () => {
    store.close();
    store = new Store(join(root, 'agent.sqlite'), () => state.now);
    store.recover();
    agent = new Agent(store, browser, root, () => state.now);
    return agent;
  };
  t.after(async () => { store.close(); await rm(root, {recursive:true, force:true}); });
  return {agent, state, root, restart, currentStore: () => store};
}
async function prepared(agent, content = article, time, mode = 'auto') {
  const draft = await agent.douyin_save_draft({account:'main', content});
  const preview = await agent.douyin_preview({draftId:draft.id, scheduledAt:time, mode});
  const confirm = await agent.douyin_confirm({previewId:preview.previewId});
  return {draft, preview, submissionId:confirm.submissionId};
}
const at = minutes => new Date(epoch + minutes * 60000).toISOString().slice(0,16) + 'Z';

test('工具接受带时区的分钟级排期', () => {
  const schema = tools.douyin_preview.schema;
  const base = {draftId:'cf641285-0c9a-4720-a4e2-3c0426b331de'};
  assert.equal(schema.parse({...base, scheduledAt:'2026-12-06T15:30+08:00'}).mode, 'auto');
  assert.equal(schema.safeParse({...base, scheduledAt:'2026-12-06T15:30'}).success, false);
});

test('草稿版本与账号绑定；并发提交只点击一次', async t => {
  const {agent, state} = await fixture(t);
  await assert.rejects(agent.douyin_connect({account:'second', expectedHandle:'owner1'}), /已绑定/);
  const old = await prepared(agent);
  await agent.douyin_save_draft({account:'main', draftId:old.draft.id, content:{...article, title:'修改后'}});
  await assert.rejects(agent.douyin_submit({submissionId:old.submissionId}), /已修改/);
  assert.equal(state.clicks, 0);
  const preview = await agent.douyin_preview({draftId:old.draft.id, mode:'auto'});
  const {submissionId} = await agent.douyin_confirm({previewId:preview.previewId});
  const [a,b] = await Promise.all([agent.douyin_submit({submissionId}), agent.douyin_submit({submissionId})]);
  assert.equal(a.state, 'reviewing');
  assert.equal(b.work.id, a.work.id);
  assert.equal(state.clicks, 1);
});

test('点击后断线，重启只回查并发现作品', async t => {
  const {agent, state, restart, currentStore} = await fixture(t);
  state.rows = [work('99999', article.title, 'published')];
  const entry = await prepared(agent);
  state.outcome = 'after-result';
  assert.equal((await agent.douyin_submit(entry)).state, 'unknown');
  const pending = currentStore().job(entry.submissionId,true);
  currentStore().update(pending, 'running');
  const restarted = restart();
  assert.equal((await restarted.douyin_submit(entry)).state, 'unknown');
  const result = await restarted.douyin_job({...entry, refresh:true});
  assert.equal(result.state, 'reviewing');
  assert.equal(result.work.id,'10001');
  assert.equal(state.clicks, 1);
});

test('归档待核实阻止重复提交，人工确认未发后才允许重投', async t => {
  const {agent,state,restart}=await fixture(t);
  state.outcome='before-result';
  const request={account:'main',sourceArchiveId:'12345',content:article,mode:'auto'};
  const pending=await agent.douyin_auto_publish(request);
  assert.equal(pending.state,'unknown');
  const restarted=restart();
  await assert.rejects(restarted.douyin_auto_publish(request),/请先核实原任务/u);
  assert.equal(state.clicks,1);
  await restarted.douyin_record_manual_result(pending.submissionId,{result:'not_published'});
  state.outcome='ok';
  assert.equal((await restarted.douyin_auto_publish(request)).state,'reviewing');
  assert.equal(state.clicks,2);
});

test('评论待核实可恢复为可回复，也可人工确认已发送',async t=>{
  const {agent,currentStore,restart}=await fixture(t);
  const store=currentStore();
  assert.equal(store.claimCommentReply('owner1','comment-one',{workTitle:'作品',author:'读者',comment:'评论',reply:'回复'}),true);
  assert.equal(store.hasCommentReply('owner1','comment-one'),true);
  assert.equal(agent.douyin_pending_comment_replies('main')[0].details.reply,'回复');
  const restored=restart();
  await restored.douyin_review_comment_reply('main','comment-one',false);
  assert.equal(currentStore().hasCommentReply('owner1','comment-one'),false);
  assert.equal(currentStore().claimCommentReply('owner1','comment-one'),true);
  await restored.douyin_review_comment_reply('main','comment-one',true);
  assert.equal(currentStore().hasCommentReply('owner1','comment-one'),true);
  assert.deepEqual(restored.douyin_pending_comment_replies('main'),[]);
});

test('发布回执与作品回查分开记录，平台确认后才显示已发布', async t => {
  const {agent, state} = await fixture(t);
  state.formSummary = `${article.title} 作品正文和话题`;
  const entry = await prepared(agent);
  state.outcome = 'receipt-only';
  const pending = await agent.douyin_submit(entry);
  assert.equal(pending.state, 'submitted');
  assert.equal(pending.receipt, '发布成功');
  assert.match(pending.message, /暂无唯一匹配/);
  state.rows = [work('10001', article.title, 'published')];
  const actual = await agent.douyin_job({submissionId:entry.submissionId, refresh:true});
  assert.equal(actual.state, 'published');
  assert.equal(state.clicks, 1);
});

test('批量核实复用同账号同类型的作品页，并逐条返回结果', async t => {
  const { agent, state } = await fixture(t);
  state.outcome = 'receipt-only';
  const first = await prepared(agent, { ...article, title:'已找到的批量作品' });
  const second = await prepared(agent, { ...article, title:'仍待核实的批量作品' });
  await agent.douyin_submit(first);
  await agent.douyin_submit(second);
  state.rows = [work('10001', '已找到的批量作品', 'published')];
  const readsBefore = state.listReads;
  const results = await agent.douyin_jobs_lookup([first.submissionId, 'missing', second.submissionId, first.submissionId]);
  const byId = new Map(results.map(entry => [entry.submissionId, entry]));
  assert.equal(results.length,3);
  assert.equal(byId.get(first.submissionId).job.state,'published');
  assert.equal(byId.get(second.submissionId).job.state,'submitted');
  assert.match(byId.get('missing').error,/找不到/);
  assert.equal(state.listReads - readsBefore,1);
  assert.equal(state.clicks,2);
});

test('待核实任务支持回填人工发布结果，记录跨重启保留且不会再次提交', async t => {
  const {agent, state, restart} = await fixture(t);
  const known = await prepared(agent);
  state.outcome = 'receipt-only';
  const pending = await agent.douyin_submit(known);
  assert.equal(pending.canManuallyReview,true);
  const confirmed = await agent.douyin_record_manual_result(known.submissionId, {
    result:'published',note:'后台已看到作品',workUrl:'https://www.douyin.com/video/10001',
  });
  assert.equal(confirmed.state,'published');
  assert.equal(confirmed.canManuallyReview,false);
  assert.equal(confirmed.manualReview.note,'后台已看到作品');
  const restored=restart();
  assert.deepEqual((await restored.douyin_job({submissionId:known.submissionId,refresh:true})).manualReview,confirmed.manualReview);
  await assert.rejects(restored.douyin_record_manual_result(known.submissionId,{result:'not_published'}),/只有发布结果待核实/);
  assert.equal(state.clicks,1);

  const missing = await prepared(restored,{...article,title:'核实后未发布'});
  state.outcome='before-result';
  const uncertain = await restored.douyin_submit(missing);
  assert.equal(uncertain.state,'unknown');
  const notPublished = await restored.douyin_record_manual_result(missing.submissionId,{result:'not_published'});
  assert.equal(notPublished.state,'failed');
  assert.equal(notPublished.manualReview.result,'not_published');
  assert.equal(state.clicks,2);
});

test('本机排期回退、改期、持久化、同账号重复调度以及错过窗口', async t => {
  const {agent, state, restart} = await fixture(t);
  state.native = false;
  const entry = await prepared(agent, article, at(5));
  assert.equal(entry.preview.mode, 'local');
  assert.equal((await agent.douyin_submit(entry)).state, 'queued');
  const request = {account:'main', target:{type:'local',id:entry.submissionId},
    action:{type:'reschedule', scheduledAt:at(16)}};
  const change = await agent.douyin_schedule_change(request);
  const confirm = await agent.douyin_confirm(change);
  assert.equal((await agent.douyin_submit(confirm)).state, 'updated');
  const second = await prepared(agent, {...article,title:'会错过的一条'}, at(3));
  await agent.douyin_submit(second);
  const restarted = restart();
  state.now += 16 * 60000;
  await Promise.all([restarted.tick(), restarted.tick()]);
  assert.equal((await restarted.douyin_job({...entry, refresh:true})).state,'reviewing');
  assert.equal((await restarted.douyin_job({...second, refresh:false})).state,'missed');
  assert.equal(state.clicks, 1);
});

test('待执行本机排期保护关联草稿，取消后可修改或删除', async t => {
  const {agent} = await fixture(t);
  const scheduled = await prepared(agent, article, at(15), 'local');
  await agent.douyin_submit(scheduled);
  const spare = await agent.douyin_save_draft({account:'main', content:{...article, title:'未排期草稿'}});
  await assert.rejects(agent.douyin_save_draft({account:'main', draftId:scheduled.draft.id, content:article}), /取消原排期/u);
  await assert.rejects(agent.douyin_delete_draft({account:'main', draftId:scheduled.draft.id}), /取消原排期/u);
  assert.deepEqual(await agent.douyin_delete_draft({account:'main'}), {removed:1, skipped:1});
  assert.equal(agent.douyin_drafts({account:'main'}).some(draft=>draft.id===spare.id),false);
  const cancel = await agent.douyin_schedule_change({
    account:'main',target:{type:'local',id:scheduled.submissionId},action:{type:'cancel'},
  });
  assert.equal((await agent.douyin_submit(await agent.douyin_confirm(cancel))).state,'cancelled');
  assert.deepEqual(await agent.douyin_delete_draft({account:'main',draftId:scheduled.draft.id}), {removed:1,skipped:0});
});

test('原生排期用作品 ID 核对改期与取消', async t => {
  const {agent} = await fixture(t);
  const entry = await prepared(agent, article, at(120));
  const publication = await agent.douyin_submit(entry);
  assert.equal(publication.state, 'scheduled');
  const target = {type:'native', id:publication.work.id};
  const change = await agent.douyin_schedule_change({account:'main', target,
    action:{type:'reschedule', scheduledAt:at(180)}});
  const changed = await agent.douyin_submit(await agent.douyin_confirm(change));
  assert.equal(changed.state,'updated');
  assert.equal(changed.work.scheduledAt, Date.parse(at(180)));
  const checked = await agent.douyin_job({submissionId:entry.submissionId, refresh:true});
  assert.equal(checked.scheduledAt, Date.parse(at(180)));
  assert.equal(checked.scheduledAtBeijing, '2026-12-06 16:00');
  const cancel = await agent.douyin_schedule_change({account:'main', target, action:{type:'cancel'}});
  assert.equal((await agent.douyin_submit(await agent.douyin_confirm(cancel))).state, 'cancelled');
  assert.equal((await agent.douyin_job({submissionId:entry.submissionId,refresh:true})).state,'cancelled');
});

test('确认后检测素材被修改、账号切换及跨账号草稿访问', async t => {
  const {agent, state, root} = await fixture(t);
  const image = join(root, '素材.png');
  await writeFile(image, 'original asset');
  const entry = await prepared(agent, {kind:'gallery',title:'周末散步',visibility:'public',images:[image],topics:[]});
  await writeFile(entry.preview.content.images[0], 'changed asset');
  assert.equal((await agent.douyin_submit(entry)).state,'blocked');
  const next = await prepared(agent);
  state.handle = 'someone-else';
  await agent.douyin_connect({account:'other', expectedHandle:'someone-else'});
  await assert.rejects(agent.douyin_save_draft({account:'other', draftId:next.draft.id, content:article}), /归属不符/);
  assert.equal((await agent.douyin_submit(next)).state,'failed');
  assert.equal(state.clicks, 0);
});

test('提交后遇到人工验证，恢复时只回查原作品', async t => {
  const { agent, state } = await fixture(t);
  state.outcome = 'verify-after-click';
  const { submissionId } = await prepared(agent);
  let entered;
  const verification = new Promise(resolve => { entered = resolve; });
  let resume;
  const resumed = new Promise(resolve => { resume = resolve; });
  const publishing = agent.douyin_submit({ submissionId }, (message, account) => {
    if (!message) return Promise.resolve();
    entered({ message, account });
    return resumed;
  });
  assert.deepEqual(await verification, { message: new VerificationRequired().message, account: 'main' });
  assert.equal(state.clicks, 1);
  resume();
  assert.equal((await publishing).state, 'reviewing');
  assert.equal(state.clicks, 1);
});

test('未知发布故障向模型提交诊断类型，并在错误里显示建议', async t => {
  const { createPublishDiagnosis } = await import('../dist/publish-diagnosis.js');
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    assert.deepEqual(JSON.parse(request.messages[1].content), { stage: '提交前检查', reason: '页面控件异常' });
    return new Response(JSON.stringify({ choices: [{ message: { content: '请检查发布控件是否可见。' } }] }));
  });
  const diagnose = createPublishDiagnosis(() => ({
    provider: 'llm', llmBaseUrl: 'https://example.test/v1', llmApiKey: 'test-key', llmModel: 'test-model',
  }));
  assert.match(await diagnose('提交前检查', '页面控件异常'), /检查发布控件/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('抖音新草稿限制五个话题，历史草稿保留前五个', async t => {
  const topics = ['一', '二', '三', '四', '五', '六'];
  const schema = tools.douyin_save_draft.schema;
  assert.equal(schema.safeParse({account:'main',content:{...article,topics}}).success, false);
  assert.equal(schema.safeParse({account:'main',content:{...article,topics:topics.slice(0,5)}}).success, true);
  const {agent,currentStore} = await fixture(t);
  const draft = await agent.douyin_save_draft({account:'main',content:article});
  currentStore().db.prepare('UPDATE drafts SET content=? WHERE id=?').run(JSON.stringify({...article,topics}),draft.id);
  const preview = await agent.douyin_preview({draftId:draft.id,mode:'auto'});
  assert.deepEqual(preview.content.topics,topics.slice(0,5));
});

test('网页查询等待时，本机排期仍能独立返回', {timeout:2000}, async t => {
  const {agent,state} = await fixture(t);
  const {submissionId} = await prepared(agent,article,at(15),'local');
  await agent.douyin_submit({submissionId});
  const gate=Promise.withResolvers();
  state.listGate=gate.promise;
  const platform=agent.douyin_works({account:'main',page:1,source:'platform'});
  try {
    const local=await agent.douyin_works({account:'main',page:1,source:'local'});
    assert.equal(local.jobs[0].submissionId,submissionId);
    assert.equal(local.jobs[0].scheduledAt,Date.parse(at(15)));
    assert.equal(local.works,null);
  } finally {
    gate.resolve();
  }
  assert.deepEqual((await platform).jobs,[]);
});
