// A dated, owner-issued allowance for finishing a complete private issue.
// This module never writes editorial state or authorizes release.
import { constants } from 'node:fs';
import { lstat,open,realpath,writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { allowNewWrite } from './daily-control.mjs';
import { running } from './daily-session.mjs';
import { sha256,stableJson } from './files.mjs';

const validCount=n=>Number.isSafeInteger(n)&&n>=0;
const validLimit=n=>validCount(n)&&n>=1&&n<=3;
const usage=['fresh','cached','output'];
const fail=()=>{throw new Error('INVALID_FINISH_ALLOWANCE');};
const tail=(s,n)=>s.history.slice(n).filter(h=>h.phase==='EDITING').length;

async function privateRead(file) {
  const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await f.stat();
    if (!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||stat.mode&0o077||stat.size>4000000) fail();
    return JSON.parse(await f.readFile('utf8'));
  } finally { await f.close(); }
}

async function verifyDesk(desk,date) {
  const info=await lstat(desk);
  if (!/^\d{4}-\d\d-\d\d$/.test(date)||path.basename(desk)!=='desk'||path.basename(path.dirname(desk))!==date
    || await realpath(desk)!==desk||!info.isDirectory()||info.uid!==process.getuid()||info.mode&0o077) fail();
}

function validate(grant,s,date,used) {
  if (!grant||grant.date!==date||s.date!==date||!validLimit(grant.limit)||!validCount(used)||used>grant.limit
      || !validCount(grant.base)||grant.base<1||grant.base+grant.limit>40||!validCount(s.turns)
      || s.turns<grant.base||s.turns>grant.base+used
      || !validCount(grant.revision)||!validCount(s.revision)||s.revision<grant.revision
      || !validCount(s.ready)||s.ready<10||!Array.isArray(s.history)||!validCount(grant.offset)
      || grant.offset<1||grant.offset>s.history.length||s.history[grant.offset-1]?.phase!=='EDITOR_BUDGET_LIMIT'
      || sha256(stableJson(s.history.slice(0,grant.offset)))!==grant.history
      || tail(s,grant.offset)!==used
      || usage.some(k=>!validCount(grant[k])||!validCount(s[k])||s[k]<grant[k])) fail();
}

// Only the explicit local CLI calls this. Take the supervisor's own mutex
// before reading its stopped status. An existing allowance is never replaced.
export async function issueFinish(root,date,limit) {
  if (!validLimit(limit)||!allowNewWrite(date)||!path.isAbsolute(root)||await realpath(root)!==root) fail();
  const desk=path.join(root,date,'desk');
  await verifyDesk(desk,date);
  const lock=createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    lock.once('error',reject);
    lock.listen(49152+parseInt(sha256(root).slice(0,4),16)%16000,'127.0.0.1',resolve);
  });
  try {
    const s=await privateRead(path.join(desk,'status.json'));
    if (s.phase!=='EDITOR_BUDGET_LIMIT'||s.pending||s.finish||running(s.worker_pid)||!Array.isArray(s.history)) fail();
    const grant={date,base:s.turns,limit,revision:s.revision,offset:s.history.length,history:sha256(stableJson(s.history)),
      fresh:s.fresh,cached:s.cached,output:s.output};
    validate(grant,s,date,0);
    if (!allowNewWrite(date)) fail();
    await writeFile(path.join(desk,'finish.json'),stableJson(grant),{flag:'wx',mode:0o600,flush:true});
    return {date,base:grant.base,limit};
  } finally { await new Promise(resolve=>lock.close(resolve)); }
}

export async function loadFinish(desk,s,date) {
  let grant;
  try { grant=await privateRead(path.join(desk,'finish.json')); }
  catch(e) { if (e.code==='ENOENT'&&!s.finish) return; throw e; }
  await verifyDesk(desk,date);
  const used=s.finish?.used??0;
  validate(grant,s,date,used);
  if (s.finish) {
    if (stableJson(s.finish)!==stableJson({...grant,used})) fail();
  } else if (s.phase!=='EDITOR_BUDGET_LIMIT'||s.pending||s.history.length!==grant.offset||
      s.revision!==grant.revision||usage.some(k=>s[k]!==grant[k])) fail();
  s.finish={...grant,used};
}

export function finishAvailable(s) {
  const f=s.finish;
  return Boolean(f&&f.date===s.date&&validLimit(f.limit)&&validCount(f.used)&&f.used<f.limit
    &&validCount(f.base)&&validCount(s.turns)&&s.turns>=f.base&&s.turns<=f.base+f.used
    &&s.turns<f.base+f.limit&&s.ready>=10&&allowNewWrite(f.date));
}

// Reserve before persisting EDITING and before launching a worker. A crash
// after that write consumes a slot even if the worker never returned usage.
export function reserveFinish(s,job) {
  if (!s.finish) return;
  if (!finishAvailable(s)||!(job.task==='edition'||job.task==='story'&&(job.work?.repair||job.work?.substitute)))
    throw new Error('FINISH_SCOPE_OR_LIMIT');
  s.finish.used++;
}
