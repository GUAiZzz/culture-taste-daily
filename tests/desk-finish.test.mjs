import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,realpath,mkdir,writeFile,readFile,stat,rm,symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { issueFinish,loadFinish,finishAvailable,reserveFinish } from '../scripts/lib/desk-finish.mjs';

const date='2026-12-23',time=stamp=>Date.parse(date+'T'+stamp+':00+08:00');
const edition={task:'edition'}, repair={task:'story',work:{repair:'abc'}};
async function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:time('16:00')});
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'ct-finish-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const desk=path.join(root,date,'desk');
  await mkdir(desk,{recursive:true,mode:0o700});
  const phase='EDITOR_BUDGET_LIMIT';
  const s={date,phase,ready:10,turns:28,revision:15,fresh:2280000,cached:49000000,output:335000,history:[{phase}]};
  const file=path.join(desk,'status.json');
  const save=async data=>writeFile(file,JSON.stringify(data),{mode:0o600});
  await save(s);
  return {s,desk,root,file,save};
}

test('only one dated private grant, no edits to status, no default reserve',async t=>{
  const {s,root,desk,file}=await fixture(t);
  await loadFinish(desk,s,date);
  assert.equal(finishAvailable(s),false);
  reserveFinish(s,edition);
  assert.equal(s.finish,undefined);
  assert.deepEqual(await issueFinish(root,date,3),{date,limit:3,base:28});
  await assert.rejects(issueFinish(root,date,3),{code:'EEXIST'});
  assert.equal((await stat(path.join(desk,'finish.json'))).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(await readFile(file)),s);
  await loadFinish(desk,s,date);
  assert.equal(finishAvailable(s),true);
  for (const job of [{task:'scan'},{task:'story'},{task:'scan',work:{repair:'abc'}}])
    assert.throws(()=>reserveFinish(s,job),/FINISH_SCOPE/);
  assert.equal(s.finish.used,0);
  for (const job of [repair,{task:'story',work:{substitute:'abc'}},edition]) {
    reserveFinish(s,job);
    s.history.push({phase:'EDITING',task:job.task});
    if (s.finish.used!==1) { s.turns++;s.fresh+=200; } // First worker crashed before usage.
    await loadFinish(desk,s,date);
  }
  assert.equal(s.finish.used,3);
  assert.equal(finishAvailable(s),false);
  assert.throws(()=>reserveFinish(s,edition),/FINISH_SCOPE/);
  await assert.rejects(loadFinish(desk,{...s,finish:undefined},date),/INVALID_FINISH/);
  await assert.rejects(loadFinish(desk,{...s,finish:{...s.finish,used:2}},date),/INVALID_FINISH/);
});

test('refuses active, incomplete, mismatched, unmetered or out-of-window requests',async t=>{
  const {s,root,save,desk}=await fixture(t);
  for(const change of [{phase:'EDITING'},{worker_pid:process.pid},{pending:{}},{ready:9},{date:'2026-12-22'},
    {finish:{}},{turns:38},{output:undefined},{history:[]}]){
    await save({...s,...change});
    await assert.rejects(issueFinish(root,date,3),/INVALID_FINISH/);
  }
  await save(s);
  for(const count of [0,4,2.5]) await assert.rejects(issueFinish(root,date,count),/INVALID_FINISH/);
  await issueFinish(root,date,2);
  await loadFinish(desk,s,date);
  for (const change of [{fresh:0},{turns:27},{turns:29},{history:[{phase:s.phase,reason:'changed'}]}])
    await assert.rejects(loadFinish(desk,{...s,...change},date),/INVALID_FINISH/);
  await assert.rejects(loadFinish(desk,s,'2026-12-24'),/INVALID_FINISH/);
  t.mock.timers.setTime(time('18:00'));
  assert.equal(finishAvailable(s),false);
  assert.throws(()=>reserveFinish(s,repair),/FINISH_SCOPE/);
  await assert.rejects(issueFinish(root,date,1),/INVALID_FINISH/);
});

test('symlinked authorization and unsafe directories are rejected',async t=>{
  const {s,desk,file,root}=await fixture(t);
  await symlink(file,path.join(desk,'finish.json'));
  await assert.rejects(loadFinish(desk,s,date));
  await assert.rejects(issueFinish(root,date,1));
  await assert.rejects(issueFinish(root+'/../'+path.basename(root),date,1),/INVALID_FINISH/);
});

import { supervise } from '../scripts/lib/desk-control.mjs';
test('the controller honors only the three pre-charged editorial slots, independently of the last failure',async t=>{
  const {root,desk,s}=await fixture(t);
  await issueFinish(root,date,3);
  await loadFinish(desk,s,date);
  let runs=0;
  s.idle=0;s.restarts=0;
  const io={start:async()=>({state:'EDITORIAL_WORK'}),packaged:async()=>false,
    next:async()=>repair,open:()=>true,pause:async()=>{},report:async(phase,task)=>{
      if (phase==='EDITING') assert.equal(s.finish.used,runs+1);
      s.history.push({phase,task});
    },
    edit:async()=>{runs++;return {reason:'WORKER_EARLY_EXIT',usage:{input_tokens:130,output_tokens:40}};}};
  assert.equal(await supervise(io,s),'EDITOR_BUDGET_LIMIT');
  assert.equal(runs,3);assert.equal(s.turns,31);
  await loadFinish(desk,s,date);
  assert.equal(await supervise(io,s),'EDITOR_BUDGET_LIMIT');assert.equal(runs,3);
});
