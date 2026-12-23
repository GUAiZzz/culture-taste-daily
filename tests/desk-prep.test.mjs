import test from 'node:test';
import assert from 'node:assert/strict';
import { useAssignments, assign, failedWork, prepareDetails } from '../scripts/lib/desk-prep.mjs';
import { instructions } from '../scripts/lib/desk-worker.mjs';
import { budget } from '../scripts/lib/desk-control.mjs';

const pool=Array.from({length:12},(_,i)=>({url:'https://journal'+i+'.example.org/work-'+i,
  subject:'publisher'+i,label:'Installation '+i,category:'city'}));
const work={task:'story',categories:['city'],pool};
test('a strategy transition preserves the ledger and all token limits, once only',async()=>{
  const s={phase:'NO_EDITORIAL_PROGRESS',idle:3,history:[{task:'story'}],turns:8,output:2100,fresh:1234,retry:{dir:'/fixture'}};
  await useAssignments(s,async()=>({official_url:pool[0].url}));
  assert.equal(budget(s),null);
  assert.equal(s.turns,8);assert.equal(s.output,2100);assert.equal(s.fresh,1234);assert.equal(s.history.length,1);
  assert.equal(assign(work,s).selected.some(r=>r.url===pool[0].url),false);
  s.idle=3;await useAssignments(s);
  assert.equal(budget(s),'NO_EDITORIAL_PROGRESS');
});
test('do not reinterpret a scan stop or an exhausted token budget as permission to restart',async()=>{
  const s={phase:'NO_EDITORIAL_PROGRESS',idle:3,history:[{task:'scan'}]};
  await useAssignments(s);assert.equal(s.idle,3);
  const spent={phase:'NO_EDITORIAL_PROGRESS',idle:3,history:[{task:'story'}],turns:40};
  await useAssignments(spent);assert.equal(budget(spent),'EDITOR_BUDGET_LIMIT');
});
test('a crash preserves the assignment once, repeated empty work switches subjects',async()=>{
  const s={idle:0};
  const w=assign(work,s);
  s.retry={selected:w.selected};
  await failedWork(w,'/absent',{reason:'WORKER_EARLY_EXIT'},s);
  assert.deepEqual(assign(work,s).selected,w.selected);
  s.idle++;
  await failedWork(w,'/absent',{reason:'WORKER_EARLY_EXIT'},s);
  const next=assign(work,s);
  assert.ok(next.selected.length && next.selected.every(row=>!w.selected.some(r=>r.url===row.url)));
});
test('only exact individual FOUND details are prefetched, without awarding any reading credit',async()=>{
  const state={source_scan:pool.slice(0,3).map((r,i)=>({result:i===1?'NO_NEW_SIGNAL':'FOUND',detail_urls:[r.url]}))};
  const old=JSON.stringify(state);
  const result=await prepareDetails({selected:pool},state,'/fixture',async urls=>{
    assert.deepEqual(urls,[pool[0].url,pool[2].url]);return urls.map(url=>({url,status:'OK',text:'x'.repeat(800)}));
  });
  assert.equal(result[0].excerpt.length,340);assert.equal(JSON.stringify(state),old);
  assert.equal(result.some(r=>r.actually_read),false);
});
test('the two repository paths and tone checkout are distinct and unambiguous',async()=>{
  const prompt=await instructions('story',{toneInfo:{pin_file:'/site/dependencies/harrytone.json',skill:'/tone/SKILL.md',verified_local_head:'abcd'}});
  assert.ok(prompt.includes('/site/dependencies/harrytone.json') && prompt.includes('/tone/SKILL.md'));
  assert.ok(!prompt.includes('/tone/dependencies/harrytone.json'));
});
