import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRuntime,tenantId,url} from './helpers/miniflare.ts';
import {nativeClient} from './helpers/native.ts';
import {supportsAgentRuntime} from '../packages/harness-runtime/src/revision.ts';
import {migratePresetSpec} from '../packages/control-plane/src/preset-migration.ts';
import upstream from '../upstream.lock.json';
import type {SessionCreateValue,SessionFollowFrame} from '@deepseek-ai/dsh-api-session-controller/types';

/** Sources of DSH 0.2.1 and 0.2.2, which 0.3.0 no longer runs. */
const rc2='3c8592f5417a5cb74e52832ac656260f3a3b58ee';
const rc4='22a53e17f6b4c38096bfa655da76c46f2f9887b3';
const retired=[
  '86a402200d95fecef4529d969836f1fe13c6cb0d','687f282e8625c6b8d11ff58211a90524be2e4317','1f81c047fc48fa190a683e469daa699857e9afe8','504a01a9578abc2c6f1fb896b1dc322c9fe24f66','b830ec950faba0a46dda564be3e2d854afed94f1',
  '66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db','ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c','38a6a5c965aa99ab525161efb7cc5cf1fe62fced','3f321d32bfe382212a8ed8785c1d47a5a300aa23',
];
test('the pinned 0.3.0-rc.5 runtime also runs 0.3.0-rc.4 and 0.3.0-rc.2 revisions, and nothing older',()=>{
  assert.equal(upstream.commit,'42235f1263a2e7bd2e07617d27f498dcbb77a261');
  assert.ok(supportsAgentRuntime(upstream.commit));
  assert.ok(supportsAgentRuntime(rc4),'rc.5 preserves 0.3.0-rc.4 Session, persistence and tool contracts');
  assert.ok(supportsAgentRuntime(rc2),'rc.5 preserves 0.3.0-rc.2 Session, persistence and tool contracts');
  for(const source of retired)assert.equal(supportsAgentRuntime(source),false,source);
  assert.equal(supportsAgentRuntime('an-earlier-upstream'),false);assert.equal(supportsAgentRuntime('future-unreviewed-runtime'),false);
});

test('new Sessions skip blank Sessions retained from an incompatible runtime and keep their history', {timeout:120_000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'weft-upstream-blank-'));
  const options={browser:true,configureModel:false,scriptPath:'dist/environment-storage-worker.js'};
  let runtime=createRuntime(directory,options);const api=nativeClient(()=>runtime);
  const scenarios=[{sessionId:'old-default-blank',agentPreset:undefined},{sessionId:'old-explicit-blank',agentPreset:'minimal'}];
  const snapshot=async(sessionId:string,activate=false)=>{
    const stream=await api.stream<SessionFollowFrame>('session/follow',{request:{address:{kind:'session',sessionId},activate}});
    try{const frame=await stream.next();if(frame.type!=='snapshot')throw new Error('Missing snapshot');return frame;}
    finally{await stream.close();}
  };
  const before=new Map<string,Awaited<ReturnType<typeof snapshot>>>();
  try{
    for(const scenario of scenarios){
      await api.call('session/create',{request:{sessionId:scenario.sessionId}});
      before.set(scenario.sessionId,await snapshot(scenario.sessionId));
      const seeded=await runtime.dispatchFetch(url('alpha','/_fixture/session-revision'),{method:'POST',body:JSON.stringify({scope:{tenantId:tenantId('alpha'),environmentId:'default',sessionId:scenario.sessionId},commit:'b830ec950faba0a46dda564be3e2d854afed94f1'})});
      assert.equal(seeded.status,200);
    }
    await runtime.dispose();runtime=createRuntime(directory,options);
    for(const scenario of scenarios){
      const request={sessionId:scenario.sessionId,...scenario.agentPreset?{agentPreset:scenario.agentPreset}:{}};
      const created=await api.call<SessionCreateValue>('session/create',{request});
      assert.notEqual(created.sessionId,scenario.sessionId,'the client can offer an old blank, but creation must return a new Session');
      assert.equal(created.agentPreset,scenario.agentPreset??'standard');
      await snapshot(created.sessionId,true);
      assert.deepEqual(await api.call('session/create',{request:{...request,sessionId:created.sessionId}}),created,'a blank on the current runtime is still reusable');
      const retained=await snapshot(scenario.sessionId);
      assert.deepEqual(retained.header,before.get(scenario.sessionId)!.header);
      assert.deepEqual(retained.records,before.get(scenario.sessionId)!.records);
    }
  }finally{await runtime.dispose();await rm(directory,{recursive:true,force:true});}
});

test('a Session retained from 0.2.2-rc.4 keeps its history but no longer runs, while its custom preset moves to the current runtime',{timeout:120_000},async()=>{
  const previous='3f321d32bfe382212a8ed8785c1d47a5a300aa23';
  const directory=await mkdtemp(join(tmpdir(),'weft-upstream-'));
  const options={browser:true,scriptPath:'dist/environment-storage-worker.js'};
  let runtime=createRuntime(directory,options);const api=nativeClient(()=>runtime);
  const sessionId='retained-session';
  const fixture=(commit:string)=>runtime.dispatchFetch(url('alpha','/_fixture/session-revision'),{method:'POST',body:JSON.stringify({scope:{tenantId:tenantId('alpha'),environmentId:'default',sessionId},commit})});
  const prompt=async(text:string)=>{
    const stream=await api.follow(sessionId);const snapshot=await stream.next();assert.equal(snapshot.type,'snapshot');
    try {
      await api.call('session/prompt',{request:{sessionId,requestId:crypto.randomUUID(),mode:'queue',content:[{type:'text',text}]}});
      for(;;){const frame=await stream.next();if(frame.type==='event'&&frame.event.type==='turn/end'){assert.equal((frame.event.data as {reason?:{kind:string}}).reason?.kind,'completed');break;}}
    }finally{await stream.close();}
  };
  const page=async()=>{const stream=await api.follow(sessionId);try{const frame=await stream.next();if(frame.type!=='snapshot')throw new Error('Missing snapshot');return frame.records.map(record=>record.event);}finally{await stream.close();}};
  try {
    await api.call('session/create',{request:{sessionId}});await prompt('BEFORE_UPGRADE');
    const before=await page();assert.ok(before.length>0);
    assert.equal((await fixture(previous)).status,200);
    const scope={tenantId:tenantId('alpha'),environmentId:'default'};
    const response=await runtime.dispatchFetch(url('alpha',`/v1/tenants/${scope.tenantId}/environments/default/state`));
    const state=await response.json() as {agents:{spec:{id:string;plugins:unknown[]}}[]};
    const spec=state.agents.find(row=>row.spec.id==='minimal')!.spec;
    await runtime.dispatchFetch(url('alpha','/_fixture/environment-storage'),{method:'POST',body:JSON.stringify({scope,operation:'seed-presets',document:JSON.stringify([{revision:2,publishedAt:new Date(0).toISOString(),upstream:previous,spec:{...spec,id:'retained-preset',name:'Retained preset'}}])})});
    await runtime.dispose();runtime=createRuntime(directory,options);
    const rejected=await api.raw('session/prompt',{request:{sessionId,requestId:crypto.randomUUID(),mode:'queue',content:[{type:'text',text:'must reject'}]}});
    assert.equal(rejected.result.ok,false);
    // The environment's own preset is republished for this runtime; only the old Session stays bound to rc.5.
    await api.call('session/create',{request:{sessionId:'custom-preset-session',agentPreset:'retained-preset'}});
    assert.deepEqual((await page()).slice(0,before.length),before);
  }finally{await runtime.dispose();await rm(directory,{recursive:true,force:true});}
});

test('presets published under 0.2.1 drop the merged list_agents row and keep subagent model selection',()=>{
  const spec={id:'custom',name:'Custom',persona:'',workspaceId:'default',allowClientPlugins:false,plugins:[
    {id:'tool-subagent-list-agents',config:{}},
    {id:'tool-subagent',config:{provider:'spawn',toolName:'subagent',modelSelectionSettings:true}},
    {id:'tool-subagent-fork',config:{provider:'fork',toolName:'subagent_fork',modelSelectionSettings:false}},
    {id:'tool-todo',config:{}},
  ]};
  assert.deepEqual(migratePresetSpec(spec).plugins,[
    {id:'tool-subagent',config:{provider:'spawn',toolName:'subagent',modelSelection:true,modelDiscovery:true}},
    {id:'tool-subagent-fork',config:{provider:'fork',toolName:'subagent_fork'}},
    {id:'tool-todo',config:{}},
  ]);
  assert.equal(spec.plugins.length,4,'the published revision is not modified');
});

test('presets published under 0.2.2 rename tool-executor-ptc and tool-office to their 0.3.0 ids',()=>{
  const spec={id:'custom',name:'Custom',persona:'',workspaceId:'default',allowClientPlugins:false,plugins:[
    {id:'tool-executor-ptc',config:{}},
    {id:'tool-office',config:{},disabled:true},
    {id:'tool-todo',config:{}},
  ]};
  assert.deepEqual(migratePresetSpec(spec).plugins,[
    {id:'tool-registry-ptc',config:{}},
    {id:'tool-document',config:{},disabled:true},
    {id:'tool-todo',config:{}},
  ]);
});

test('presets composed with the former optional Team bundle drop its rows; Teams is a root composition in rc.2',()=>{
  const spec={id:'custom',name:'Custom',persona:'',workspaceId:'default',allowClientPlugins:false,plugins:[
    {id:'agent-team',config:{maxTasks:256}},
    {id:'tool-agent-team',config:{freshProvider:'spawn',forkProvider:'fork'}},
    {id:'ui-agent-team',config:{}},
    {id:'tool-todo',config:{}},
  ]};
  assert.deepEqual(migratePresetSpec(spec).plugins,[{id:'tool-todo',config:{}}]);
});

test('Sessions created under 0.3.0-rc.2 and 0.3.0-rc.4 keep running on 0.3.0-rc.5',{timeout:120_000},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'weft-upstream-rc5-'));
  const options={browser:true,scriptPath:'dist/environment-storage-worker.js'};
  let runtime=createRuntime(directory,options);const api=nativeClient(()=>runtime);
  const prompt=async(sessionId:string,text:string)=>{
    const stream=await api.follow(sessionId);const snapshot=await stream.next();assert.equal(snapshot.type,'snapshot');
    try {
      await api.call('session/prompt',{request:{sessionId,requestId:crypto.randomUUID(),mode:'queue',content:[{type:'text',text}]}});
      for(;;){const frame=await stream.next();if(frame.type==='event'&&frame.event.type==='turn/end'){assert.equal((frame.event.data as {reason?:{kind:string}}).reason?.kind,'completed');break;}}
    }finally{await stream.close();}
  };
  try {
    for(const [sessionId,commit] of [['rc2-session',rc2],['rc4-session',rc4]] as const){
      await api.call('session/create',{request:{sessionId}});await prompt(sessionId,'BEFORE_RC5');
      const seeded=await runtime.dispatchFetch(url('alpha','/_fixture/session-revision'),{method:'POST',body:JSON.stringify({scope:{tenantId:tenantId('alpha'),environmentId:'default',sessionId},commit})});
      assert.equal(seeded.status,200);
    }
    await runtime.dispose();runtime=createRuntime(directory,options);
    await prompt('rc2-session','AFTER_RC5');
    await prompt('rc4-session','AFTER_RC5');
  }finally{await runtime.dispose();await rm(directory,{recursive:true,force:true});}
});
