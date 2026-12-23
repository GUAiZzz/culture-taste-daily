// The editor selects specific candidate images from exact previously opened
// official pages. No scraping, guessed URLs, automatic credit or publishing.
import { fileURLToPath } from 'node:url';
import { realpath,lstat,readdir,writeFile,rename } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { expandCitations } from './lib/desk-citations.mjs';
import { readOutput } from './lib/desk-worker.mjs';
import { sha256 } from './lib/files.mjs';
import { identityConflict } from './lib/desk-identity.mjs';
import { isAllowedHealthUrl } from './lib/health-url-safety.mjs';

export async function compareCandidates(dir,work,choices) {
  if (work.task!=='story'||work.repair||!choices.length||choices.length>6) throw new Error('INVALID_COMPARISON');
  const rows=[],rejected=[];
  for (const [i,choice] of choices.entries()) {
    const match=choice.match(/^([a-f0-9]{12}):([a-z0-9-]{1,120}):([1-9]\d?(?:,[1-9]\d?){0,5})$/);
    if (!match) throw new Error('EXPECTED_REF_EVENT_INDICES');
    const [,ref,event,indices]=match;
    const resolved=await expandCitations({stories:[{sources:[{ref}]}]},dir,{scout:true});
    const origin_url=resolved.stories[0].sources[0].url;
    const page=await readOutput(path.join(dir,'reads'),sha256(origin_url)+'.json',2000000);
    if (page.url!==origin_url || !Array.isArray(page.images)) throw new Error('PAGE_MISMATCH');
    for (const index of new Set(indices.split(',').map(Number))) {
      const external_image_url=page.images[index-1];
      if (!isAllowedHealthUrl(external_image_url)||new URL(external_image_url).port) throw new Error('INVALID_IMAGE_INDEX');
      const reason=identityConflict({event,origin_url,external_image_url},[...work.articles,...(work.recentlyPublished??[])]);
      if (reason) rejected.push({choice:i+1,index,reason});
      else rows.push({id:event,origin_url,external_image_url});
    }
  }
  if (rows.length>6) throw new Error('BATCH_SIZE');
  return {rows,rejected};
}

async function main() {
  const dir=await realpath(process.cwd());
  if (path.dirname(dir)!==await realpath(tmpdir())||!/^ct-editor-[a-zA-Z0-9]+$/.test(path.basename(dir))
    || (await lstat(dir)).mode&0o077) throw new Error('ISOLATED_EDITOR_ONLY');
  const {rows,rejected}=await compareCandidates(dir,await readOutput(dir,'input.json'),process.argv.slice(2));
  if (!rows.length) return {rejected};
  const files=await readdir(dir);
  const stem=[1,2,3,4].map(n=>'sheet-'+n).find(s=>!files.includes(s+'.json'));
  if (!stem) throw new Error('SHEET_LIMIT');
  const temp='.'+randomUUID();
  await writeFile(temp,JSON.stringify(rows),{flag:'wx',mode:0o600});
  await rename(temp,stem+'.json');
  const start=Date.now();
  while(Date.now()-start<125000) {
    await wait(650);
    const files=await readdir(dir);
    if (!files.includes(stem+'.done')&&!files.includes(stem+'.error')) continue;
    const review=await readOutput(dir,stem+'.review.json').catch(()=>null);
    return {rejected,stem,review,inspect:files.includes(stem+'.done')?stem+'.jpg':null,
      candidates:rows.map(({id},i)=>[i+1,id])};
  }
  throw new Error('SHEET_UNCONFIRMED');
}
if (process.argv[1]===fileURLToPath(import.meta.url)) console.log(JSON.stringify(await main()));
