import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import { HubStore } from '../src/store.js';
import { openBridge } from '../src/mcp/server.js';

function fixture(t:TestContext) {
  const store=new HubStore(':memory:');
  t.after(()=>store.close());
  for(const chatId of ['r','other']) store.getOrCreateRoomState(chatId,{cwd:'.',mode:'discuss',maxAutoTurns:5});
  const append=(chatId:string,content:string)=>store.appendMessage({chatId,content,senderRole:'boss',senderName:'boss',epochId:0});
  append('r','old');
  store.advanceAllCursorsToLatest('r',[]);
  const root=append('r','验证中文检索');
  store.rememberUserRequest('r',root.id);
  append('other','中文 another chat');
  const reply=append('r','reply');
  store.handoffs.add(reply,'discuss',[{target:'codex',instruction:'inspect',explicit:true}],root.id);
  store.board.edit('r','decision freeze');
  const trace:string[]=[];
  const scope={chat:'r',task:root.id,bot:'codex',through:reply.id,epoch:0,turn:'test',revision:1,trace};
  store.handoffs.start(scope.turn,'r','codex',0,'discuss',reply.id,1,[]);
  append('r','中文 future');
  return {store,scope,service:store.queries(scope),trace};
}

test('history scope rejects cross-room, reset, future and expired queries, including cached hits',t=>{
  const {store,service,trace}=fixture(t);
  assert.equal(service.call('get_message',{messageId:1}),'[]');
  assert.equal(service.call('get_message',{messageId:3}),'[]');
  assert.equal(service.call('get_message',{messageId:5}),'[]');
  assert.equal(service.call('get_message',{messageId:5}),'[]');
  assert.equal(trace.length,3);
  assert.match(service.call('get_board',{}),/预算/);
  store.bumpEpoch('r');
  assert.match(service.call('get_message',{messageId:3}),/失效/);
});

test('history searches Chinese and resolves reply chain, rejects forged scope',t=>{
  const {service}=fixture(t);
  assert.match(service.call('get_board',{chat:'other'}),/参数/);
  const results=JSON.parse(service.call('search_messages',{query:'中文'}));
  assert.deepEqual(results.map((r:any)=>r.id),[2]);
  assert.deepEqual(JSON.parse(service.call('get_thread',{messageId:4})).map((r:any)=>r.id),[2,4]);
  assert.match(service.call('get_handoff',{handoffId:1}),/inspect/);
});

test('MCP subprocess initializes, lists tools and returns scoped content over stdio', {timeout:10000},async t=>{
  const {service}=fixture(t);
  const bridge=await openBridge(service);
  const child=spawn(bridge.config.command,bridge.config.args);
  t.after(()=>{child.kill();bridge.close();});
  const out=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function request(id:number,method:string,params={}) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    return JSON.parse((await out.next()).value).result;
  }
  assert.ok((await request(1,'initialize')).capabilities.tools);
  assert.equal((await request(2,'tools/list')).tools.length,6);
  const response=await request(3,'tools/call',{name:'get_board',arguments:{}});
  assert.match(response.content[0].text,/freeze/);
});

test('recover an interrupted publication without re-running a possibly completed write',t=>{
  const {store}=fixture(t);
  const h=store.handoffs;
  h.start('late','r','codex',0,'discuss',4,1,h.list('r'));
  h.publishing('late','draft','card-42');
  h.recover();
  assert.equal(h.list('r')[0].status,'blocked');
  assert.equal(h.list('r')[0].reason,'发布状态未知');
  assert.equal(h.unknown('r')[0].external_id,'card-42');
  assert.equal(h.unknown('other').length,0);
  assert.throws(()=>store.transaction(()=>h.start('invalid','other','codex',0,'discuss',4,1,h.list('r'))));
});

test('Chinese lookup replay: ten terms, duplicate hits and isolated snapshots', t => {
  const {store, scope}=fixture(t);
  const terms=['游标','消息','恢复','预算','评审','上限','问题','发布','历史','约束'];
  for(const [i,query] of terms.entries()) {
    const msg=store.appendMessage({chatId:'r',senderRole:'codex',senderName:'Codex',content:query+'报告',epochId:0});
    const turn='query-'+i;
    store.handoffs.start(turn,'r','codex',0,'discuss',msg.id,1,[]);
    const service=store.queries({...scope,turn,through:msg.id,trace:[]});
    const rows=JSON.parse(service.call('search_messages',{query,sender:'codex'}));
    assert.deepEqual(rows.map((x:{id:number})=>x.id),[msg.id]);
    store.handoffs.finish(turn,'pass');
    assert.equal(service.call('search_messages',{query,sender:'codex'}),'查询已失效');
  }
});
