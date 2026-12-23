import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { sha256 } from './files.mjs';
import { isAllowedHealthUrl } from './health-url-safety.mjs';
import { workspaceTimestamp } from './editorial-workspace.mjs';
import { validEditorialTimestamp } from './editorial-policy.mjs';
import { readOutput } from './desk-worker.mjs';

const text = value => typeof value==='string' && value.trim().length>0;
const safe = url => text(url) && isAllowedHealthUrl(url) && !new URL(url).port;
const current = (value,day) => validEditorialTimestamp(value) && value.startsWith(day);

async function loadBrowserRecords(dir,day) {
  const records=new Map();
  for (let i=1;i<=4;i++) {
    const rows=await readOutput(dir,'browser-'+i+'.result.json').catch(()=>null);
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!safe(row?.url) || (row.status!==undefined && row.status!=='OK')
        || !text(row.text) || !current(row.verified_at,day)) continue;
      const prior=records.get(row.url);
      if (!prior || Date.parse(prior)<Date.parse(row.verified_at)) records.set(row.url,row.verified_at);
    }
  }
  return records;
}

// Resolve opt-in metadata only. Actual reading, provenance, observations and
// approval remain the editor's work and the supervisor rechecks the evidence.
export async function expandCitations(input,dir) {
  const draft=structuredClone(input);
  if (!Array.isArray(draft?.stories)) return draft;
  const day=workspaceTimestamp().slice(0,10);
  let browser;
  for (const row of draft.stories) {
    if (!Array.isArray(row?.sources)) continue;
    for (const source of row.sources) {
      if (!source || typeof source!=='object') continue;
      const {url,from_cache,use_browser_record}=source;
      delete source.from_cache;
      delete source.use_browser_record;
      if (from_cache===true) {
        const reads=path.join(dir,'reads');
        if (!safe(url) || !(await lstat(reads).catch(()=>null))?.isDirectory())
          throw new Error('READ_DETAIL_REQUIRED');
        const cached=await readOutput(reads,sha256(url)+'.json',2000000).catch(()=>null);
        if (cached?.url!==url || cached.status!=='OK' || cached.http_status!==200
          || !text(cached.text) || !current(cached.accessed_at,day)) throw new Error('READ_DETAIL_REQUIRED');
        source.accessed_at=cached.accessed_at;
        if (!text(source.title) && text(cached.title)) source.title=cached.title;
      }
      if (use_browser_record===true) {
        if (!safe(url) || !text(source.observation)) throw new Error('BROWSER_OBSERVATION_REQUIRED');
        browser ??= await loadBrowserRecords(dir,day);
        if (!browser.has(url)) throw new Error('BROWSER_OBSERVATION_REQUIRED');
        source.browser_verified_at=browser.get(url);
      }
    }
  }
  return draft;
}
