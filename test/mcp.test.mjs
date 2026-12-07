import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('通过 stdio MCP 列出工具并调用本机 Unix socket 服务', {timeout:15000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dy-'));
  const env = {...process.env, DOUYIN_AGENT_DATA_DIR:root, TREND_MCP_DATA_DIR:join(root,'trends'),
    CONTENT_HUB_CONFIG_PORT:'0', X_BEARER_TOKEN:'', BRAVE_SEARCH_API_KEY:''};
  const service = spawn(process.execPath,['dist/service.js'],{env,stdio:['ignore','ignore','pipe']});
  const exited = once(service,'exit');
  const client = new Client({name:'stdio-test',version:'1.0.0'});
  t.after(async () => {
    await client.close();
    service.kill();
    await exited;
    await rm(root,{recursive:true,force:true});
  });
  await Promise.race([once(service.stderr,'data'),exited.then(() => {throw new Error('后台服务提前退出');})]);
  assert.equal((await stat(join(root,'agent.sock'))).mode & 0o777,0o600);
  await client.connect(new StdioClientTransport({command:process.execPath,args:['dist/mcp.js'],env,stderr:'pipe'}));
  const {tools} = await client.listTools();
  assert.equal(tools.length,23);
  assert.ok(tools.some(tool => tool.name === 'douyin_submit'));
  assert.ok(tools.some(tool => tool.name === 'trend_archives'));
  assert.ok(tools.some(tool => tool.name === 'trend_archive_translate'));
  assert.ok(tools.some(tool => tool.name === 'douyin_auto_publish'));
  assert.ok(tools.some(tool => tool.name === 'automation_run'));
  assert.ok(tools.some(tool => tool.name === 'music_library_list'));
  assert.ok(tools.some(tool => tool.name === 'music_library_sync'));
  assert.ok(tools.some(tool => tool.name === 'music_library_add'));
  assert.deepEqual((await client.callTool({name:'douyin_accounts',arguments:{}})).content,
    [{type:'text',text:'[]'}]);
  const addedMusic = await client.callTool({name:'music_library_add',arguments:{titles:['MCP 测试纯音乐'],tags:['科技感']}});
  assert.equal(JSON.parse(addedMusic.content[0].text).added,1);
  const musicList = await client.callTool({name:'music_library_list',arguments:{onlyEnabled:true}});
  assert.ok(JSON.parse(musicList.content[0].text).enabledTitles.includes('MCP 测试纯音乐'));
  const trend = await client.callTool({name:'trend_search',arguments:{keyword:'AI Agent'}});
  assert.equal(JSON.parse(trend.content[0].text).status,'host_search_needed');
  assert.match(JSON.parse(trend.content[0].text).reason,/免费模式/);
  const saved = await client.callTool({name:'trend_save',arguments:{
    url:'https://twitter.com/fixture/status/1987654321123456789', tags:['agent'],
  }});
  assert.equal(JSON.parse(saved.content[0].text).tags[0],'agent');
  const bad = await client.callTool({name:'douyin_works',arguments:{account:'unbound'}});
  assert.equal(bad.isError,true);
  assert.match(bad.content[0].text,/先连接/);
});
