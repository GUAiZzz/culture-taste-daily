// Called from an isolated worker. No network, publication, or editorial
// state mutations here. A fresh supervisor challenge validates each edit.
import { randomUUID } from 'node:crypto';
import { realpath, writeFile, rename, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { readOutput } from './lib/desk-worker.mjs';
import { expandCitations } from './lib/desk-citations.mjs';
import { replacementIssues } from './lib/desk-feedback.mjs';
import { sha256 } from './lib/files.mjs';

const dir=await realpath(process.cwd());
if (path.dirname(dir)!==await realpath(tmpdir()) || !/^ct-editor-[a-zA-Z0-9]+$/.test(path.basename(dir))
  || (await lstat(dir)).mode&0o077) throw new Error('ISOLATED_EDITOR_ONLY');
const raw=await expandCitations(await readOutput(dir,'draft.json'),dir);
const data=JSON.stringify(raw);
const n=(await readdir(dir)).filter(s=>/^check-\d\.json$/.test(s)).length+1;
if (n>5) throw new Error('CHECK_LIMIT');
const job=await readOutput(dir,'input.json').catch(e=>{if(e.code!=='ENOENT')throw e;});
const issues=replacementIssues(raw?.stories?.[0],job?.replace);
if (issues.length) {
  // Reject locally before spending one of the five supervisor challenges.
  // The trusted supervisor independently checks its own immutable assignment.
  console.log(JSON.stringify({accepted:false,reason:'SOURCE_REPLACEMENT_REQUIRED',issues,remaining:6-n}));
  process.exitCode=2;
} else {
  const stem='check-'+n;
  const write=async (name)=>{
    const file='.'+randomUUID();
    await writeFile(file,data,{flag:'wx',mode:0o600});
    await rename(file,name);
  };
  await write(stem+'.json');
  const start=Date.now();
  let reply;
  while (!reply && Date.now()-start<150000) {
    await pause(600);
    try { reply=await readOutput(dir,stem+'.reply.json'); }
    catch(e){ if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e; }
  }
  if (!reply || reply.hash!==sha256(data)) throw new Error('CHECK_UNCONFIRMED');
  if (reply.ok) await write('result.json');
  console.log(JSON.stringify({accepted:reply.ok,reason:reply.reason,issues:reply.issues,remaining:5-n}));
  if (!reply.ok) process.exitCode=2;
}
