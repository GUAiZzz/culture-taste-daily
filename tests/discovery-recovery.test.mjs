import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRoute, discoverWithRecovery, discoveryHealth, resumable } from '../scripts/lib/daily-discovery.mjs';

const start = Date.parse('2026-12-20T11:00:00+08:00');
const stamp = ms => new Date(ms).toISOString();
const subject = (id, routes=[id]) => ({ id, routes:routes.map(name=>({url:'https://example.org/'+name})) });
function clock() {
  let ms = start;
  const delays = [];
  return { now:()=>ms, sleep:async delay=>{delays.push(delay); ms+=delay;}, delays };
}
const result = (url,ms,code) => ({url,checked_at:stamp(ms),attempts:1,discovery_only:true,
  ...(code ? {status:'UNKNOWN',code} : {status:'OK',value:{links:[]}})});

test('one scan batches 2s/8s retries while preserving access limits, alternatives and each checkpoint',async()=>{
  const timing=clock(), snapshots=[], calls={};
  const queue=[subject('lost'),subject('recovered'),subject('denied'),subject('unresolved',[]),
    subject('alternative',['first','second']),subject('limits',['private','challenge','rate']),subject('normal')];
  const read=async url=>{
    const id=url.split('/').at(-1);
    const count=calls[id]=(calls[id]??0)+1;
    return result(url,timing.now(),{
      lost:'SOURCE_TRANSPORT',recovered:count===1?'SOURCE_TRANSPORT':null,denied:'HTTP_403',
      first:'SOURCE_TRANSPORT',private:'SOURCE_UNAVAILABLE',challenge:'SOURCE_UNAVAILABLE',rate:'HTTP_429'
    }[id]);
  };
  const rows=await discoverWithRecovery(queue,[],snapshot=>snapshots.push(snapshot),read,undefined,timing);
  assert.deepEqual(timing.delays,[2000,8000]);
  assert.deepEqual(calls,{lost:3,recovered:2,denied:1,first:1,second:1,private:1,challenge:1,rate:1,normal:1});
  assert.equal(snapshots.length,queue.length+3);
  assert.deepEqual(snapshots.at(-1),rows);
  assert.equal(snapshots[queue.length-1].find(s=>s.id==='lost').attempts[0].attempts,1);
  assert.deepEqual(discoveryHealth(queue,rows),{recorded:7,pending:0,exhausted:1,readable:3,unresolved:1,limited:2});
  assert.deepEqual(await discoverWithRecovery(queue,rows,assert.fail,assert.fail,undefined,timing),rows);
});

test('only a proven legacy outage recovers, with previously spent attempts charged to the same budget',async()=>{
  const timing=clock();
  const queue=Array.from({length:4},(_,i)=>({...subject('old'+i),scan_status:'ACCESS_LIMITED'}));
  const masked=queue.map(({id,routes},i)=>({id,attempts:[{
    ...result(routes[0].url,start-1000,'ONLINE_FAILURE_UNCLASSIFIED'),attempts:i===0?2:1
  }]}));
  const unknown={status:'UNKNOWN'};
  const outage={started_at:stamp(start-2000),finished_at:stamp(start),discovery:{records:4,readable:0},
    observed:{github:unknown,pages:unknown},probes:{pin:unknown,origin:unknown}};
  await discoverWithRecovery(queue,resumable(masked,[]),assert.fail,assert.fail,undefined,timing);
  const previous=resumable(masked,[outage]);
  assert.equal(discoveryHealth(queue,previous).pending,4);
  const rows=await discoverWithRecovery(queue,previous,()=>{},url=>result(url,timing.now(),
    url.endsWith('old0')?'SOURCE_TRANSPORT':undefined),undefined,timing);
  assert.deepEqual(timing.delays,[7000]);
  assert.deepEqual(rows.map(r=>r.attempts[0].attempts),[3,2,2,2]);
  assert.equal(rows[0].attempts[0].previous_code,'ONLINE_FAILURE_UNCLASSIFIED');
  assert.equal(discoveryHealth(queue,rows).readable,3);
  assert.equal(discoveryHealth(queue,rows).exhausted,1);
});

test('a cutoff during backoff starts no request and preserves honest pending status',async()=>{
  const timing=clock(), queue=[subject('artist')];
  let reads=0;
  const rows=await discoverWithRecovery(queue,[],()=>{},url=>{
    reads++;
    return result(url,timing.now(),'SOURCE_TRANSPORT');
  },()=>timing.now()<start+1000,timing);
  assert.equal(reads,1);
  assert.equal(discoveryHealth(queue,rows).pending,1);
  assert.equal(discoveryHealth(queue,rows).exhausted,0);
});

test('a cutoff between alternatives preserves the just-finished request',async()=>{
  const queue=[subject('studio',['a','b'])];
  let open=true, saved;
  const rows=await discoverWithRecovery(queue,[],snapshot=>{saved=snapshot;},url=>{
    open=false;
    return result(url,start,'HTTP_403');
  },()=>open,clock());
  assert.deepEqual(saved,rows);
  assert.deepEqual(rows[0].attempts.map(t=>t.url),[queue[0].routes[0].url]);
});

test('a request abort remains retryable when its cause has a numeric timeout code',async()=>{
  const timeout=Object.assign(new Error('aborted'),{code:'ABORT_ERR',cause:new DOMException('Timeout','TimeoutError')});
  const hit=await collectRoute('https://example.org/news',async()=>{throw timeout;});
  assert.equal(hit.code,'SOURCE_TRANSPORT');
});
