// Cheap same-issue duplicate screen, before source research or image work.
// The supervisor repeats identity checks using the authoritative snapshot.
import { readOutput } from './lib/desk-worker.mjs';
import { identityConflict } from './lib/desk-identity.mjs';
import { isAllowedHealthUrl } from './lib/health-url-safety.mjs';

const [origin_url,event]=process.argv.slice(2);
const work=await readOutput(process.cwd(),'input.json');
if (!isAllowedHealthUrl(origin_url)||!event?.trim()||work.task!=='story'||!Array.isArray(work.articles))
  throw new Error('INVALID_TOPIC');
const reason=identityConflict({origin_url,event},[...work.articles.filter(a=>a.id!==work.repair),...(work.recentlyPublished??[])]);
console.log(JSON.stringify({eligible_for_research:!reason,reason,publication_authority:false}));
if (reason) process.exitCode=2;
