import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { scoutPages,readPages,textPages } from '../scripts/desk-read.mjs';
import { compareCandidates } from '../scripts/desk-compare.mjs';
import { expandCitations } from '../scripts/lib/desk-citations.mjs';
import { checkObservations, instructions } from '../scripts/lib/desk-worker.mjs';
import { diversifiedBatch } from '../scripts/lib/desk-images.mjs';
import { failedWork } from '../scripts/lib/desk-prep.mjs';
import { allowance,budget,reportingPlan } from '../scripts/lib/desk-control.mjs';

const a='https://a.example.org/work',b='https://b.example.org/detail';
const job={task:'story',articles:[]};
test('comparison only uses chosen indices on the exact page, never gives read credit for scouting',async t=>{
  const cwd=await mkdtemp(path.join(tmpdir(),'ct-editor-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  let calls=0;
  const request=async url=>{
    calls++;
    const html='<html><title>Heading</title><body><article>Article '+ 'read carefully '.repeat(120)
      +'<img src="/image.jpg"><img src="/another.jpg"></article></body></html>';
    return {url,status:200,headers:{get:k=>k==='content-type'?'text/html':null},body:{sample:async()=>html}};
  };
  const [one,two]=scoutPages(await readPages([a,b],{cwd,request,scout:true}));
  assert.equal(one.discovery_only,true);
  assert.equal(one.excerpt.length,360);
  const choices=[one.ref+':first:2',two.ref+':second:1'];
  const both=await compareCandidates(cwd,job,choices);
  assert.deepEqual(both.rows.map(r=>r.external_image_url),['https://a.example.org/another.jpg','https://b.example.org/image.jpg']);
  const filtered=await compareCandidates(cwd,{...job,recentlyPublished:[{origin_url:a}]},choices);
  assert.equal(filtered.rows.length,1);
  assert.equal(filtered.rejected[0].reason,'DUPLICATE_ORIGIN');
  for (const bad of [one.ref+':item:3',one.ref+':x:0','badref:item:1','../../:test:1'])
    await assert.rejects(compareCandidates(cwd,job,[bad]));
  const draft={stories:[{sources:[{ref:one.ref}]}]};
  await assert.rejects(expandCitations(draft,cwd),/READ_DETAIL_REQUIRED/);
  await assert.rejects(checkObservations({sources:[{url:a}]},cwd,{sheets:[]}),/READ_DETAIL_REQUIRED/);
  const [full]=textPages(await readPages([a],{cwd,request}));
  assert.equal(calls,2);
  assert.ok(full.text.length>one.excerpt.length);
  const resolved=await expandCitations(draft,cwd);
  assert.equal(resolved.stories[0].sources[0].url,a);
  assert.equal(resolved.stories[0].sources[0].actually_read,undefined);
});
test('failed hosts cannot occupy every sheet, untried independent leads survive a rejection',async t=>{
  const tried=new Map([['a.example.org',2]]);
  assert.equal(diversifiedBatch([{origin_url:a}],tried),false);
  assert.equal(diversifiedBatch([{origin_url:a},{origin_url:b}],tried),true);
  const s={idle:1};
  await failedWork({...job,selected:[{url:a},{url:b}]},'/missing',{proof:{attempted:[a,a]}},s);
  assert.deepEqual(s.failedUrls,[a]);
  const prompt=await instructions('story',{toneInfo:{}});
  assert.match(prompt,/desk-compare.mjs/);assert.match(prompt,/--scout/);assert.match(prompt,/--text/);
});
test('reserve later stories and edition inside a fixed daily maximum and stop despite retries',()=>{
  const s={ready:7,turns:17,idle:1,fresh:1900000,output:275000};
  assert.deepEqual(reportingPlan(s),{remaining_stories:3,input_target:80000,output_target:14000});
  for(const [ready,fresh,output] of [[5,1640000,240000],[6,1760000,260000],[7,2000000,292000],
     [8,2080000,306000],[9,2160000,320000],[10,2240000,340000]]) {
    const cap=allowance({ready});
    assert.equal(cap.fresh,fresh);
    assert.equal(cap.output,output);
    for(const usage of [{fresh},{output}]) assert.equal(budget({ready,restarts:20,...usage}),'EDITOR_BUDGET_LIMIT');
  }
  assert.equal(budget({...s,turns:40}),'EDITOR_BUDGET_LIMIT');
  assert.equal(budget({...s,idle:3}),'NO_EDITORIAL_PROGRESS');
  assert.equal(budget({...s,ready:999,fresh:2240000}),'EDITOR_BUDGET_LIMIT');
});
