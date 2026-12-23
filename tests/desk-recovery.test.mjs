import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { screenImages } from '../scripts/lib/desk-images.mjs';
import { alternateLane, budget, supervise } from '../scripts/lib/desk-control.mjs';
import { editionObservations } from '../scripts/lib/desk-check.mjs';
import { mergeBrowserChecks, requireEditionFields } from '../scripts/lib/daily-packets.mjs';
import { runWorker } from '../scripts/lib/desk-worker.mjs';

const row=i=>({id:'same-untrusted-id',origin_url:'https://example.org/work/'+i,external_image_url:'https://img.example.org/'+i+'.jpg'});
const size=[1280,800];
const probe=async()=>({status:'PASS'});
const decode=async images=>images.map(({id})=>({id,size}));
const render=async rows=>({image:Buffer.from('sheet'),cells:rows.map((r,i)=>({index:i+1,size,review:'INSPECT_PIXELS'}))});

test('partial decode failure, range, dimensions, blank cell and duplicate cannot earn visual proof',async()=>{
  const rows=[1,2,3,4,5,6].map(row);
  const got=await screenImages(rows,{recentlyPublished:[row(2)]},{
    verify:async imgs=>{
      assert.deepEqual(imgs.map(r=>r.id),['cell-1','cell-3','cell-4','cell-5','cell-6']);
      const results=await decode(imgs);
      results[0]={id:'cell-1',failure:'IMAGE_TRANSPORT'};
      results[1].size=[1900,460];
      throw Object.assign(new Error('IMAGE_REPLACEMENT_REQUIRED'),{results:results.reverse()});
    },
    probe:async ({url})=>({status:url.endsWith('4.jpg')?'FAIL':'PASS'}),
    render:async items=>{
      assert.deepEqual(items,rows.slice(4));
      const sheet=await render(items);sheet.cells[0].review='UNAVAILABLE';return sheet;
    }
  });
  assert.deepEqual(got.accepted,[row(6)]);
  assert.equal(got.review[5].cell,2);
  assert.deepEqual(got.review.map(r=>r.reason),['IMAGE_TRANSPORT','DUPLICATE_ORIGIN','SEEK_LARGER','IMAGE_HEALTH_FAILED','SHEET_UNAVAILABLE',null]);
});
test('no picture is rendered when the browser gives no result or the request is unsafe',async()=>{
  const fail=async()=>assert.fail('no request expected');
  for (const bad of ['http://example.org/x','https://127.0.0.1/p','https://example.org:8000/x'])
    await assert.rejects(screenImages([{...row(1),external_image_url:bad}],{},{probe:fail,verify:fail,render:fail}),/INVALID_SHORTLIST/);
  const denied=await screenImages([row(1)],{},{probe,verify:async()=>[],render:fail});
  assert.equal(denied.accepted.length,0);
  assert.equal(denied.review[0].reason,'NO_DECODE_RESULT');
});
test('a supervised successful validation survives exit before local result rename, rejection never does',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23T12:00:00+08:00')});
  for(const ok of [true,false]) {
    const dir=await mkdtemp(path.join(tmpdir(),'desk-recover-'));
    t.after(()=>rm(dir,{force:true,recursive:true}));
    const bin=path.join(dir,'child');
    await writeFile(bin,'#!/bin/sh\ncat >/dev/null\necho \'{"work":"submitted"}\' > check-1.json\nwhile [ ! -f check-1.reply.json ]; do sleep 0.1; done\necho \'{"work":"other"}\' > check-1.json\nexit 1\n',{mode:0o700});
    const got=await runWorker({bin,dir,prompt:'fixture',date:'2026-12-23',minutes:1,task:'story',
      check:async input=>({ok:ok&&input.work==='submitted'})});
    assert.deepEqual(got.packet,ok?{work:'submitted'}:undefined);
  }
});
test('one alternate lane only for a real mix of duplicate and rejected assignments, no spending reset',async()=>{
  const history=['RESELECT_FOR_EVIDENCE','DUPLICATE_CANONICAL_EVENT','RESELECT_FOR_EVIDENCE'].map((reason,i)=>
    ({revision:8,reason,phase:i===1?'CHECKPOINT':'RETRY_EDITOR',task:'story'}));
  const s={revision:8,history,failedUrls:['https://example.org/a'],idle:3,reason:'RESELECT_FOR_EVIDENCE',
    ready:3,fresh:100,output:50,cached:15,turns:9,restarts:3};
  assert.equal(alternateLane(s),true);
  for (const change of [{ready:0},{idle:4},{revision:9},{retry:{}},{failedUrls:[]},{reason:'WORKER_EARLY_EXIT'},
    {history:history.map(h=>({...h,reason:'RESELECT_FOR_EVIDENCE'}))}]) assert.equal(budget({...s,...change}),'NO_EDITORIAL_PROGRESS');
  assert.equal(budget({...s,output:200000}),'EDITOR_BUDGET_LIMIT');
  const stop=await supervise({start:async()=>({state:'EDITORIAL_WORK'}),report:async()=>{},open:()=>true,packaged:async()=>false,
    next:async()=>({task:'story'}),edit:async()=>({reason:s.reason,usage:{input_tokens:100,cached_input_tokens:20,output_tokens:5}})},s);
  assert.equal(stop,'NO_EDITORIAL_PROGRESS');assert.deepEqual([s.idle,s.turns,s.fresh,s.output,s.cached],[4,10,180,55,35]);
});
test('edition observation must match a real, same-session and same-URL review and a published source',()=>{
  const date='2026-12-23',url=row(1).origin_url,stamp=date+'T11:05:00+08:00';
  const proof={browser:new Map([[url,stamp]])};
  const submitted=[{url,observation:'inspected detail',verified_at:'forged'}];
  const observed=editionObservations([url],submitted,proof);
  const parts=[{story:{sources:[{url}]},browser:[]}];
  assert.equal(mergeBrowserChecks(parts,observed,date,new Date(stamp))[0].verified_at,stamp);
  for(const inputs of [[],[{url}],submitted.concat(submitted),[{url:url+'/',observation:'test'}]])
    assert.throws(()=>editionObservations([url],inputs,proof),/EDITION_BROWSER_REQUIRED/);
  assert.throws(()=>editionObservations([url],submitted,{browser:new Map()}),/EDITION_BROWSER_REQUIRED/);
  for(const rows of [observed.concat(observed),[{...observed[0],url:url+'/' }],[{...observed[0],verified_at:'invalid'}]])
    assert.throws(()=>mergeBrowserChecks(parts,rows,date),/INVALID_BROWSER_OBSERVATION/);
  assert.throws(()=>requireEditionFields({title:'Issue'}),/EDITION_TITLEEN/);
});
