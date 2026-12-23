import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readOutput,runWorker } from '../scripts/lib/desk-worker.mjs';
import { lastPacket,shouldCollect,makeTask,makePacket,supervise,budget,limits,allowance } from '../scripts/lib/desk-control.mjs';

function fake() {
  const events=[];
  const s={turns:0,idle:0,restarts:0,fresh:0,cached:0,output:0};
  const io={start:async()=>({state:'EDITORIAL_WORK'}),report:async label=>events.push(label),
    next:async()=>({task:'scan'}),open:()=>true,pause:async()=>{},verify:async()=>true,
    packaged:async()=>false,stage:async()=>({revision:3,hash:'saved'}),
    submit:async()=>({state:'DELIVERED'}),edit:async()=>({packet:{}})};
  return {io,s,events};
}
test('late start, continuation and existing discovery never request another scan',()=>{
  assert.equal(shouldCollect([],false),true);
  assert.equal(shouldCollect([{collection_requested:true}],false),false);
  assert.equal(shouldCollect([],true),false);
  assert.equal(shouldCollect([{outcome:{state:'DELIVERED'}}],false),false);
  const actual=lastPacket('{\n "delayed": true\n}\n{\n "state":"EDITORIAL_WORK",\n "next":{\n  "action":"DISCOVER_NEXT_ARTICLE"\n }\n}\n');
  assert.equal(actual.state,'EDITORIAL_WORK');
  assert.throws(()=>lastPacket('{"delayed":true}\n'));
});
test('early successful editor exit and a thrown error both continue the SAME job until a new revision',async()=>{
  const {io,s,events}=fake();let edits=0,starts=0,saves=0;
  io.start=async()=>{starts++;return {state:'EDITORIAL_WORK'};};
  io.edit=async()=>{
    edits++;
    if(edits===1)return {usage:{input_tokens:50,cached_input_tokens:35,output_tokens:3}};
    if(edits===2)throw new Error('WORKER_EXIT');
    return {packet:{expected_revision:3}};
  };
  io.submit=async()=>++saves===1?{state:'EDITORIAL_WORK',revision:4}:{state:'DELIVERED'};
  assert.equal(await supervise(io,s),'DELIVERED');
  assert.deepEqual([starts,s.restarts,s.revision,edits,saves],[1,2,4,4,2]);
  assert.deepEqual([s.fresh,s.cached,s.output],[15,35,3]);
  assert.equal(events.filter(e=>e==='RETRY_EDITOR').length,2);
});
test('a real short-lived worker process cannot claim delivery by writing text',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23T12:00:00+08:00')});
  const dir=await mkdtemp(path.join(tmpdir(),'ct-worker-test-'));
  try {
    const file=path.join(dir,'fixture');
    await writeFile(file,'#!/bin/sh\ncat >/dev/null\necho DELIVERED\n',{mode:0o700});
    const {io,s}=fake();
    let runs=0;
    // Use a real child independent of whether the test clock is in the editorial window.
    io.edit=async()=>{
      if (++runs>1) return {packet:{}};
      const result=await runWorker({task:'scan',dir,prompt:'only a fixture',date:'2026-12-23',minutes:1,bin:file});
      assert.equal(result.reason,'WORKER_EARLY_EXIT');
      return result;
    };
    assert.equal(await supervise(io,s),'DELIVERED'); assert.equal(runs,2);
    await symlink(file,path.join(dir,'result.json'));
    await assert.rejects(readOutput(dir,'result.json'));
  } finally {await rm(dir,{recursive:true,force:true});}
});
test('pending immutable edit is replayed before inviting an editor, even after restart',async()=>{
  const {io,s}=fake();
  s.pending={hash:'prior',revision:8};
  io.edit=async()=>{throw new Error('UNEXPECTED_EDITOR');};
  io.submit=async p=>{assert.equal(p.hash,'prior');return {state:'EDITORIAL_WORK',revision:12};};
  assert.equal(await supervise(io,s),'REVISION_DRIFT');
  assert.equal(s.turns,0);
});
test('network, CI and dispatch waits consume no editor turns, unverified release is never success',async()=>{
  const {io,s}=fake();
  const results=['ACCESS_UNCONFIRMED','CI_PENDING','AWAITING_DEPLOYMENT','DELIVERED'];
  io.start=io.continue=async()=>({state:results.shift()});io.verify=async()=>false;
  assert.equal(await supervise(io,s),'UNVERIFIED_DELIVERY');assert.equal(s.turns,0);assert.equal(results.length,0);
});
test('no new worker after busy, cutoff, an existing issue, budget or repeated stalls',async()=>{
  for(const reason of ['BUSY','PUBLICATION_WINDOW_CLOSED','PROTECT_EXISTING_PACKAGE','EDITOR_BUDGET_LIMIT','NO_EDITORIAL_PROGRESS']) {
    const {io,s}=fake();
    if(reason==='BUSY') io.start=async()=>({state:reason});
    if(reason==='PUBLICATION_WINDOW_CLOSED') io.open=()=>false;
    if(reason==='PROTECT_EXISTING_PACKAGE') io.packaged=async()=>true;
    if(reason==='EDITOR_BUDGET_LIMIT') s.fresh=limits.fresh;
    io.edit=async()=>({reason:'WORKER_EARLY_EXIT'});
    assert.equal(await supervise(io,s),reason);assert.equal(s.turns,reason==='NO_EDITORIAL_PROGRESS'?limits.idle:0);
  }
});
test('failed artwork sends back only the affected story and leaves the edition unpublished',async()=>{
  const {io,s}=fake();
  io.start=async()=>({state:'BLOCKED',code:'IMAGE_REPLACEMENT_REQUIRED',stories:['one']});
  io.edit=async()=>({reason:'WORKER_ACCOUNT_LIMIT'});
  assert.equal(await supervise(io,s),'WORKER_ACCOUNT_LIMIT'); assert.equal(s.repair,'one');
});
test('scan, coverage, replacement and review are different tasks',()=>{
  const articles=Array.from({length:10},(_,i)=>({id:'s'+i,category:['city','fashion','objects','music'][i%4],level:i?'major':'cover'}));
  const x={articles,batch:[],progress:{checked_scan_records:99,issue_source_ready_for_package:true,stories:[],required_articles:10}};
  assert.equal(makeTask(x).task,'edition');
  assert.equal(makeTask({...x,batch:[{}]}).task,'scan');
  assert.equal(makeTask({...x,repair:'s7'}).category,'music');
  assert.equal(makeTask({...x,articles:articles.slice(0,1)}).task,'story');
  assert.throws(()=>makePacket({task:'story'},{stories:[]},{state:{}}),/ONE_STORY/);
  assert.throws(()=>makePacket({task:'edition'},{edition:{}},{state:{},commit:'required'}),/EDITION_REVIEW/);
  assert.equal(budget({turns:limits.turns}), 'EDITOR_BUDGET_LIMIT');
});

test('an ambiguous submission is retained through access recovery and reuses its original packet',async()=>{
  const {io,s}=fake();let submits=0;
  s.pending={hash:'preserved',revision:4};
  io.submit=async p=>{assert.equal(p.hash,'preserved');return {state:++submits===1?'ACCESS_UNCONFIRMED':'DELIVERED'};};
  io.continue=async()=>({state:'EDITORIAL_WORK'});
  assert.equal(await supervise(io,s),'DELIVERED');
  assert.equal(s.turns,0);assert.equal(submits,2);assert.equal(s.pending,null);
});
test('a lost publication response is reconciled using the existing execution receipt',async()=>{
  const {io,s}=fake();
  io.start=async()=>({state:'BLOCKED',code:'STEP_FAILED'});
  io.authorized=async()=>true;
  io.continue=async()=>({state:'DELIVERED'});
  assert.equal(await supervise(io,s),'DELIVERED');assert.equal(s.turns,0);
});

test('only verified progress unlocks a limited finishing allowance, never retries or a duplicate packet',()=>{
  const s={ready:4,revision:15,turns:20,fresh:1400000,output:200000,restarts:12};
  assert.equal(budget(s),'EDITOR_BUDGET_LIMIT');
  assert.equal(budget({...s,ready:5}),null);
  assert.equal(budget({...s,ready:5,output:240000}),'EDITOR_BUDGET_LIMIT');
  assert.equal(budget({...s,ready:10,turns:40}),'EDITOR_BUDGET_LIMIT');
  assert.equal(allowance({ready:11}).fresh,2240000);
  assert.equal(allowance({ready:1000}).output,340000);
  assert.equal(budget({...s,ready:10,idle:3}),'NO_EDITORIAL_PROGRESS');
});
