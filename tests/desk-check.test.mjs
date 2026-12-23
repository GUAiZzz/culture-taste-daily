import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,realpath,writeFile,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCheck,enableDraftChecks,resumeDraft } from '../scripts/lib/desk-check.mjs';
import { runWorker } from '../scripts/lib/desk-worker.mjs';
import { budget } from '../scripts/lib/desk-control.mjs';

const scratch=async()=>realpath(await mkdtemp(path.join(tmpdir(),'ct-editor-')));
test('worker receives precise feedback and hands off only the corrected draft in the same process',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23T12:00:00+08:00')});
  const dir=await scratch();
  try {
    const submit=path.resolve('scripts/desk-submit.mjs');
    const file=path.join(dir,'fixture');
    await writeFile(file,'#!/bin/sh\ncat >/dev/null\n'+
      'echo \'{"test":1}\' >draft.json\nnode "'+submit+'" || [ "$?" -eq 2 ] || exit 1\n'+
      'test ! -e result.json || exit 2\n'+
      'echo \'{"test":2}\' >draft.json\nnode "'+submit+'"\n',{mode:0o700});
    let count=0;
    const result=await runWorker({task:'story',dir,prompt:'fixture',date:'2026-12-23',minutes:1,bin:file,
      check:async raw=>{count++;return raw.test===1?{ok:false,issues:['reject incomplete source']}:{ok:true};}});
    assert.equal(result.reason,null);assert.equal(count,2);assert.equal(result.packet.test,2);
  } finally {await rm(dir,{recursive:true,force:true});}
});
test('an empty run cannot renew its own budget by restarting',async()=>{
  const old={phase:'NO_EDITORIAL_PROGRESS',assignment_version:1,retry:{dir:'',revision:8},revision:8,history:[{task:'story'}],idle:3};
  await enableDraftChecks(old);
  assert.equal(budget(old),'NO_EDITORIAL_PROGRESS');
  const worker={...old,check_version:0,retry:{dir:'sample',revision:8},turns:10};
  const input=async()=>({stories:[{article:{draft_markdown:'completed draft'},sources:Array(10)}]});
  await enableDraftChecks(worker,input); assert.equal(worker.idle,0);assert.equal(worker.turns,10);
  worker.idle=3;await enableDraftChecks(worker,input);assert.equal(worker.idle,3);
});
test('a retained draft is not auto-approved and prior media evidence is not invented',async()=>{
  const dir=await scratch(),prev=await scratch();
  try {
    const value={stories:[{article:{story_id:'prior-work'},sources:[],media:{fallback_verified:false}}]};
    await writeFile(path.join(prev,'result.json'),JSON.stringify(value));
    const resume=await resumeDraft(prev,dir,'2026-12-23');
    assert.equal(resume.id,'prior-work');
    assert.ok(resume.checks.some(i=>i.includes('fallback_verified')));
    assert.deepEqual(JSON.parse(await readFile(path.join(dir,'draft.json'))),value);
    const check=createCheck({task:'story'},{state:{target_date:'2026-12-23'}},dir);
    const rejected=await check(value,{});
    assert.equal(rejected.ok,false);assert.ok(!rejected.packet);
  } finally {
    await rm(dir,{recursive:true,force:true});await rm(prev,{recursive:true,force:true});
  }
});

test('the desk reuses the actual build checks before approving edition colors or quotation', async()=>{
  const {checkClosing}=await import('../scripts/lib/desk-check.mjs');
  const {readJson}=await import('../scripts/lib/files.mjs');
  const policy=await readJson('automation/daily-policy.json');
  const art_direction=await readJson('src/issues/2026-12-19/art-direction.json');
  const packet={target_date:'2026-12-19',edition:{art_direction}};
  await checkClosing(packet,policy);
  art_direction.closing_quotation.text='different';
  await assert.rejects(checkClosing(packet,policy),/QUOTATION_POOL/);
  art_direction.closing_palette.foreground=art_direction.closing_palette.background;
  await assert.rejects(checkClosing(packet,policy),/PALETTE_CONTRAST/);
});

import { replacementIssues } from '../scripts/lib/desk-feedback.mjs';
import { checkObservations } from '../scripts/lib/desk-worker.mjs';
import { automaticRestarts,supervise } from '../scripts/lib/desk-control.mjs';
test('local rejection preserves all five challenges and the supervisor still independently rejects a changed assignment file',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23T12:00:00+08:00')});
  const dir=await scratch();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const url='https://example.org/old';
  const row={sources:[{url:'https://example.org/fresh'},{url}],media_backups:[{origin_url:url}]};
  const issues=replacementIssues(row,[url]);
  assert.match(issues[0],/第 2 条来源/);assert.match(issues[0],/第 1 张备用图/);
  assert.ok(!issues[0].includes(url));
  const job={task:'story',replace:[url]};
  const input={stories:[row]};
  const check=createCheck(job,{state:{target_date:'2026-12-23'}},dir);
  const client=path.resolve('scripts/desk-submit.mjs');
  await writeFile(path.join(dir,'input.json'),JSON.stringify(job));
  await writeFile(path.join(dir,'draft.json'),JSON.stringify(input));
  const bin=path.join(dir,'fixture');
  await writeFile(bin,'#!/bin/sh\ncat >/dev/null\nnode "'+client+'" > reply || test $? -eq 2 || exit 4\n'+
    'grep -q \'"remaining":5\' reply || exit 5\ntest ! -e check-1.json || exit 6\n'+
    'echo \'{}\' > input.json\nnode "'+client+'" || test $? -eq 2 || exit 7\n',{mode:0o700});
  const result=await runWorker({bin,dir,task:'story',date:'2026-12-23',minutes:1,check,prompt:'test',work:job});
  assert.equal(result.packet,undefined);
  assert.equal(result.reason,'SOURCE_REPLACEMENT_REQUIRED');
  const response=JSON.parse(await readFile(path.join(dir,'check-1.reply.json')));
  assert.equal(response.ok,false);assert.equal(response.issues[0],issues[0]);
});
test('missing backup diagnostics identify the exact inspection with no page content',async()=>{
  const primary={origin_url:'https://example.org/work',external_image_url:'https://example.org/main.jpg'};
  const second={...primary,external_image_url:'https://example.org/second.jpg'};
  await assert.rejects(checkObservations({sources:[],media:primary,media_backups:[second]},'/absent',{sheets:[primary]}),
    e=>e.message==='IMAGE_INSPECTION_MISSING'&&e.imageIndex===1);
});
test('a blocked review reports the next required action without counting a relaunch as automatic recovery',async()=>{
  const s={ready:9,turns:20,idle:0,fresh:2150000,output:300000,cached:0,history:[]};
  const io={start:async()=>({state:'EDITORIAL_WORK'}),open:()=>true,packaged:async()=>false,
    report:async(phase,task)=>s.history.push({phase,task}),next:async()=>({task:'story'}),
    edit:async()=>({packet:{},usage:{input_tokens:100000}}),stage:async()=>({revision:16}),
    submit:async()=>({state:'EDITORIAL_WORK',ready:10,revision:17,next:{action:'COMPLETE_EDITION_REVIEW'}})};
  assert.equal(await supervise(io,s),'EDITOR_BUDGET_LIMIT');
  assert.equal(s.next_action,'COMPLETE_EDITION_REVIEW');
  const retry={phase:'RETRY_EDITOR',revision:4,task:'story'},start={...retry,phase:'EDITING'};
  assert.equal(automaticRestarts([retry,start,retry,{phase:'RECONCILING'},start,retry]),1);
  assert.equal(automaticRestarts([retry,{...start,revision:5},retry,{...start,task:'edition'}]),0);
});
