import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { nextScanBatch, validateScanBatch } from '../scripts/lib/scan-decisions.mjs';
import { initEditorialWorkspace, readEditorialWorkspace } from '../scripts/lib/editorial-workspace.mjs';
import { applyPacket } from '../scripts/lib/daily-packets.mjs';
import { readJson } from '../scripts/lib/files.mjs';
import { claim } from '../scripts/lib/daily-session.mjs';

const date = '2026-12-23', at = date+'T11:13:00+08:00', now = new Date(at);
const url = 'https://example.org/', story = url+'stories/paper';
const make = id => ({id,attempts:[{status:'OK',url,checked_at:at,value:{
  title:'Indexes',links:[[story,'Paper Process'],[url+'about','About us']]}}]});
const empty = {target_date:date,source_scan:[]};
const negative = id => ({subject_id:id,result:'NO_NEW_SIGNAL',notes:id+' lists Paper Process in the archive.'});
const match = id => ({subject_id:id,result:'FOUND',notes:id+' lists the Paper Process exhibition. Check its dates.',detail_urls:[story]});

test('reopens bulk observations, resumes by subject, and does not count discovery as reading',async()=>{
  const rows = Array.from({length:18},(_,i) => make('studio-'+i));
  const inbox = rows.map(({id})=>({id})).reverse();
  const original = inbox.map(({id})=>({...negative(id),route_url:url,checked_at:at,
    notes:'Limited machine-captured index/title observation only: Paper Process'}));
  const workspace = await mkdtemp(path.join(os.tmpdir(),'scan-decision-'));
  try {
    const c = {workspace,repoRoot:process.cwd(),date};
    await initEditorialWorkspace({...c,now});
    c.owner = (await claim(c,null,now.getTime())).owner;
    const policy = await readJson('automation/daily-policy.json');
    const save = (source_scan,n) => applyPacket(c,{source_scan,target_date:date,expected_revision:n,
      operation_id:'scan-'+n},policy,now);
    await save(original,0);
    const pending = async () => nextScanBatch(inbox,(await readEditorialWorkspace(c)).state,rows,now);
    const batch = await pending();
    assert.equal(batch.length,15);
    assert.equal(batch[0].subject_id,'studio-17');
    const decisions = batch.map(({subject_id},i)=>i?negative(subject_id):match(subject_id)).reverse();
    const verified = validateScanBatch(batch,decisions);
    assert.equal(verified[0].result,'FOUND');
    const progress = await save(verified,1);
    assert.equal(progress.reads,0);
    const rest = await pending();
    assert.equal(rest.length,3);
    await save(validateScanBatch(rest,rest.map(s=>match(s.subject_id))),2);
    assert.deepEqual(await pending(),[]);
    assert.equal((await readEditorialWorkspace(c)).state.source_scan_history.length,18);
  } finally {await rm(workspace,{recursive:true,force:true});}
});

test('requires observed detail URLs, scoped negatives, and one decision per pending subject',()=>{
  const rows = [make('a'),make('b')];
  rows[0].attempts[0].value.links.push(['https://evil.example/other','Unrelated'],['https://127.0.0.1/','Private']);
  const batch = nextScanBatch(rows,empty,rows,now);
  assert.equal(batch[0].links.length,2);
  const verify = (d,b=match('b'))=>validateScanBatch(batch,[d,b]);
  assert.throws(()=>verify(match('b')),/SUBJECT/);
  assert.throws(()=>verify({...match('a'),detail_urls:['https://evil.example/other']}),/URL/);
  assert.throws(()=>verify({...match('a'),detail_urls:[]}),/URL/);
  assert.throws(()=>verify({...negative('a'),notes:'HTTP 200. No changes today.'}),/LINK/);
  assert.throws(()=>verify({...negative('a'),notes:'Captured leads: Paper Process'}),/NOTES/);
  assert.throws(()=>verify({...negative('a'),notes:match('b').notes}),/NOTES/);
  assert.throws(()=>validateScanBatch(batch,[match('a')]),/SIZE/);
  assert.equal(verify({...match('a'),route_url:'https://evil.example/'})[0].route_url,url);
});

test('preserves unknown and blocked routes, reopening only recovered observations',()=>{
  const rows = [{id:'x',attempts:[]},{id:'y',attempts:[{url,status:'UNKNOWN',code:'HTTP_403',checked_at:at}]},make('z')];
  rows[2].attempts[0].value.links = [];
  const batch = nextScanBatch(rows,empty,rows,now);
  const decisions = [{subject_id:'x',result:'IDENTITY_UNRESOLVED',notes:'Studio X has no registered identity.'},
    {subject_id:'y',result:'ACCESS_LIMITED',notes:'Studio Y blocked the request.'},
    {subject_id:'z',result:'ACCESS_LIMITED',notes:'Studio Z has a title with no links.'}];
  assert.throws(()=>validateScanBatch(batch,[decisions[0],negative('y'),decisions[2]]),/STATUS/);
  assert.throws(()=>validateScanBatch(batch,[...decisions.slice(0,2),negative('z')]),/LINK/);
  const state = {...empty,source_scan:validateScanBatch(batch,decisions)};
  assert.equal(state.source_scan[0].route_url,null);
  assert.deepEqual(nextScanBatch(rows,state,rows,now),[]);
  rows[1] = make('y');
  rows[1].attempts[0].checked_at = date+'T12:33:00+08:00';
  assert.deepEqual(nextScanBatch(rows,state,rows,now).map(d=>d.subject_id),['y']);
  assert.throws(()=>nextScanBatch(rows,empty,[],now),/INCOMPLETE/);
  assert.throws(()=>nextScanBatch(rows,{target_date:'2026-12-24'},rows,now),/DATE_MISMATCH/);
});
