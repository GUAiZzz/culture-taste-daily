import test from 'node:test';
import assert from 'node:assert/strict';
import { pageGaps, editionGaps } from '../scripts/lib/desk-health.mjs';

const page = n => ({url:'https://example.org/article/'+n});
const at='2026-12-23T12:01:00+08:00';
const review = status => ({status:'REVIEW_REQUIRED',attempts:[{status}]});

test('one probe per exact URL, four at a time, in stable one-based order', async ()=>{
  const urls=Array.from({length:9},(_,i)=>page(i));
  let active=0,peak=0;
  const calls=[];
  const gaps=await pageGaps([...urls,urls[2],page('2?extra=1')],async (target,options)=>{
    calls.push([target,options]);
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,target.url===urls[1].url?8:1));
    active--;
    return target.url===urls[0].url ? {status:'PASS'} : review(403);
  });
  assert.deepEqual(gaps,{blocked:[],needsBrowser:[2,3,4,5,6,7,8,9,11]});
  assert.equal(calls.length,10);
  assert.equal(peak,4);
  assert.ok(calls.every(([target,options])=>target.expect==='page' && options.retries===0 && options.timeoutMs>0));
});

test('review requires time and a substantive observation or reading note on the exact URL', async ()=>{
  const timed={browser_verified_at:at};
  const gaps=await pageGaps([page(0),{...page(1),...timed,observation:' '},
    {...page(2),reading_notes:'read'}, {...page(3),...timed,reading_notes:'read'},
    {...page(0),...timed,observation:'observed'}],async ()=>review(429));
  assert.deepEqual(gaps,{blocked:[],needsBrowser:[2,3]});
});

test('blocks unsafe URLs and failures, defers redirect notices only to exact original browser proof', async ()=>{
  const rows=['http://example.org','https://127.0.0.1/','https://example.org:8000/'].map(url=>({url}));
  const calls=[];
  const gaps=await pageGaps([...rows,page(1),page(2),page(3),page(4)].map(s=>({...s,
    browser_verified_at:at,observation:'read'})),async ({url})=>{
    calls.push(url);
    if (url===page(1).url) return review(301);
    if (url===page(2).url) return {status:'FAIL'};
    if (url===page(3).url) return {status:'REVIEW_REQUIRED',attempts:[{error:'REDIRECT_REVIEW_REQUIRED'}]};
    throw new Error(url);
  });
  assert.equal(calls.length,4);
  assert.deepEqual(gaps,{blocked:[1,2,3,5,7],needsBrowser:[]});
  assert.deepEqual(await pageGaps([page(1)],async()=>review(301)),{blocked:[],needsBrowser:[1]});
});

test('retries transient probes only once and keeps review unresolved on persistent timeout',async ()=>{
  let count=0;
  const gaps=await pageGaps([page(1)],async ()=>++count===1?review(503):{status:'PASS'});
  assert.deepEqual(gaps,{blocked:[],needsBrowser:[]});
  assert.equal(count,2);
  const timeout=await pageGaps([page(2)],async ()=>{count++;return review(null);});
  assert.equal(count,4);
  assert.deepEqual(timeout,{blocked:[],needsBrowser:[1]});
});

test('edition uses current sidecar browser observations, ignores metadata and reports only URL gaps', async ()=>{
  const parts=[{story:{id:'a',sources:[page(1),page(2),page(3)]}},
    {story:{id:'b',sources:[page(1),page(4)]},browser:[
      {...page(1),verified_at:at,observation:'read'}, {...page(4),verified_at:at,observation:' '},
      {...page('4/'),verified_at:at,observation:'read'}]}];
  const gaps=await editionGaps(parts,async ({url})=>url===page(3).url?{status:'FAIL'}:review(401));
  assert.deepEqual(gaps,{blocked:[page(3).url],needsBrowser:[page(2).url,page(4).url]});
  assert.deepEqual(await editionGaps([]),{blocked:[],needsBrowser:[]});
});

import { planHealth,repairRow } from '../scripts/lib/desk-health.mjs';
import { checkObservations } from '../scripts/lib/desk-worker.mjs';
import { sha256,stableJson } from '../scripts/lib/files.mjs';

test('a missing exact browser page commissions only the matching story, no automatic observation',async()=>{
  const parts=[{story:{id:'one',sources:[page(1)]}},{story:{id:'two',sources:[page(2)]}}];
  const probe=async ({url})=>url===page(1).url?{status:'PASS'}:review(302);
  const seen={...page(2),text:'Rendered detail',verified_at:at};
  assert.deepEqual(await planHealth(parts,probe,async()=>seen),{pages:[seen]});
  for (const result of [undefined,{...seen,url:page(1).url},{...seen,text:''}])
    assert.deepEqual(await planHealth(parts,probe,async()=>result),{repair:'two',replace:[page(2).url]});
});
test('repair retains only unchanged evidence from the accepted operation of the same date and story',async()=>{
  const article={story_id:'one'};
  const operation={operation_id:'o',articles:[article],sources:[{...article,...page(1),actually_read:true,substantive:true,accessed_at:at}]};
  const parts=[{story:{id:'one',sources:[page(1)]},browser:[{...page(1),verified_at:at,observation:'detail'}],media:rowMedia()}];
  function rowMedia(){return {origin_url:page(1).url,external_image_url:'https://example.org/1.jpg'};}
  const op={operation_id:'o',sha256:sha256(stableJson({action:'apply',...operation,packet_digest:sha256(stableJson(parts))}))};
  const accepted=repairRow({operation,parts},op,'one','2026-12-23');
  const restored=structuredClone(accepted),proof={browser:new Map(),sheets:[rowMedia()]};
  await checkObservations(restored,'/missing',proof,accepted);
  restored.sources[0].observation='changed';
  await assert.rejects(checkObservations(restored,'/missing',proof,accepted),/READ_DETAIL_REQUIRED/);
  await assert.rejects(checkObservations(accepted,'/missing',{sheets:[]},accepted),/IMAGE_INSPECTION_MISSING/);
  assert.throws(()=>repairRow({operation,parts},op,'one','2026-12-24'),/READ_DETAIL_REQUIRED/);
  parts[0].browser[0].observation='changed';
  assert.throws(()=>repairRow({operation,parts},op,'one','2026-12-23'),/PACKET_BINDING_FAILED/);
});

import { reviewPlan } from '../scripts/lib/desk-health.mjs';
import { failedWork } from '../scripts/lib/desk-prep.mjs';
import { makeTask } from '../scripts/lib/desk-control.mjs';
test('recovering links proceed to edition without an edit, repeat loss of the same official photo can commission a substitute',async()=>{
  const parts=[{story:{id:'music'},media:{story_id:'music'}},{story:{id:'city'},media:{story_id:'city'}}];
  const s={repair:'music',retry:{revision:3},revision:3,reason:'WORKER_EARLY_EXIT'};
  const pages=async()=>({pages:[]});
  const fail=id=>async()=>{throw Object.assign(new Error('unverified'),{code:'IMAGE_REPLACEMENT_REQUIRED',story_ids:[id]});};
  assert.deepEqual((await reviewPlan(parts,'2026-12-23',s,{pages,art:async review=>({review})})).pages,[]);
  assert.deepEqual(await reviewPlan(parts,'2026-12-23',s,{pages,art:fail('music')}),{repair:'music',replace:[],substitute:'music'});
  assert.deepEqual(await reviewPlan(parts,'2026-12-23',s,{pages,art:fail('city')}),{repair:'city',replace:[]});
  assert.equal((await reviewPlan(parts,'2026-12-23',{...s,revision:4},{pages,art:fail('music')})).substitute,undefined);
  await assert.rejects(reviewPlan(parts,'2026-12-23',s,{pages,art:fail('missing')}),/REPAIR_TARGET/);
});
test('a real repair can switch directions only on supervisor-observed picture failures',async()=>{
  const work={task:'story',repair:'old'},state={repair:'old',retry:{revision:1}};
  const fail=async(failedBatches,sheets)=>failedWork(work,'/missing',{reason:'WORKER_EARLY_EXIT',proof:{failedBatches,sheets}},state);
  await fail(1,[]);await fail(2,[{}]);assert.equal(state.substitute,undefined);
  assert.equal((await fail(2,[])).reason,'REPAIR_MEDIA_UNAVAILABLE');
  assert.equal(state.retry,null);
  const task={batch:[],articles:[{id:'old',category:'objects',level:'major'}],progress:{checked_scan_records:99},...state};
  assert.deepEqual(makeTask(task),{task:'story',categories:['objects'],level:'major',substitute:'old'});
  assert.throws(()=>makeTask({...task,substitute:'unrelated'}),/REPLACEMENT_TARGET_MISMATCH/);
});
