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
