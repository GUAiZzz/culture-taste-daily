import { isAllowedHealthUrl } from './health-url-safety.mjs';
import { probeHealthTarget } from './site-health.mjs';
import { browserRead } from './desk-browser.mjs';
import { sha256,stableJson } from './files.mjs';
import { preflightImages } from './edition-images.mjs';
import { verifyPreviewImages } from './preview-images.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const observed = source => text(source.browser_verified_at)
  && (text(source.observation) || text(source.reading_notes));

// Private early warning only. Final publication still probes each public link
// and verifies the dated browser evidence against the exact published URL.
async function classify({url, reviewed}, probe) {
  if (!text(url) || !isAllowedHealthUrl(url) || new URL(url).port) return 'blocked';
  try {
    for (let i=0; i<2; i++) {
      const hit=await probe({url,expect:'page'},{timeoutMs:12000,retries:0});
      const last=hit.attempts?.at(-1);
      if ((hit.url!==undefined && hit.url!==url)
        || ['UNSAFE_TARGET_BLOCKED','HEALTH_DNS_UNAVAILABLE_OR_NONPUBLIC'].includes(last?.error))
        return 'blocked';
      // Never follow the redirect. The final page gate permits only a
      // dated browser observation of the original URL for REVIEW_REQUIRED.
      if (last?.status>=300 && last.status<400 || last?.error==='REDIRECT_REVIEW_REQUIRED')
        return hit.status!=='REVIEW_REQUIRED'?'blocked':reviewed?undefined:'needsBrowser';
      if (hit.status==='PASS') return;
      if (hit.status!=='REVIEW_REQUIRED') return 'blocked';
      // Retry transient transport failures once. Never follow a redirect,
      // resubmit a denied request or launch a browser to bypass a restriction.
      if (!i && (last?.status===null || [502,503,504].includes(last?.status))) continue;
      return reviewed ? undefined : 'needsBrowser';
    }
  } catch {
    return 'blocked';
  }
}

async function gaps(sources, probe, key) {
  const unique=new Map();
  for (const [i,source] of sources.entries()) {
    const url=source.url;
    if (!unique.has(url)) unique.set(url,{url,index:i+1,reviewed:false});
    if (observed(source)) unique.get(url).reviewed=true;
  }
  const jobs=[...unique.values()];
  let next=0;
  async function worker() {
    while (next<jobs.length) {
      const job=jobs[next++];
      job.gap=await classify(job,probe);
    }
  }
  await Promise.all(Array.from({length:Math.min(4,jobs.length)},worker));
  const result={blocked:[],needsBrowser:[]};
  for (const job of jobs) if (job.gap) result[job.gap].push(job[key]);
  return result;
}

export async function pageGaps(sources, probe=probeHealthTarget) {
  return gaps(sources,probe,'index');
}

export async function editionGaps(parts, probe=probeHealthTarget) {
  const sources=parts.flatMap(({story,browser=[]})=>story.sources.map(({url})=>{
    const record=browser.find(b=>b.url===url && text(b.verified_at) && text(b.observation));
    return {url,browser_verified_at:record?.verified_at,observation:record?.observation};
  }));
  return gaps(sources,probe,'url');
}

// A rendered page is only an opportunity to read the actual document.
// Require the edition editor's observations, or commission a targeted repair.
export async function planHealth(parts,probe,read=browserRead) {
  const {blocked,needsBrowser}=await editionGaps(parts,probe);
  const pages=[];
  if (!blocked.length) {
    for (let i=0;i<needsBrowser.length && !blocked.length;i+=3) {
      await Promise.all(needsBrowser.slice(i,i+3).map(async url=>{
        const page=await read(url).catch(()=>null);
        if (page?.url===url && page.text?.trim() && page.verified_at) pages.push(page);
        else blocked.push(url);
      }));
    }
  }
  if (!blocked.length) return {pages};
  const part=parts.find(p=>p.story.sources.some(s=>blocked.includes(s.url)));
  return {repair:part.story.id,replace:part.story.sources.filter(s=>blocked.includes(s.url)).map(s=>s.url)};
}

// Re-evaluate transient health failures before asking for another paid edit.
// A queued retirement is never an edit in itself. An unrelated failure must
// not discard the existing story, and the final release rechecks all images.
export async function reviewPlan(parts,date,status,{pages=planHealth,art=preflightImages}={}) {
  const review={target_date:date,edition:{stories:parts.map(p=>p.story)},media:parts.map(p=>p.media),
    media_backups:parts.flatMap(p=>p.media_backups??[]),browser_checks:parts.flatMap(p=>p.browser??[])};
  const [links,images]=await Promise.all([pages(parts),art(review,rows=>verifyPreviewImages(rows,{timeout:20000})).catch(error=>{
    if (error.code!=='IMAGE_REPLACEMENT_REQUIRED'||!error.story_ids?.length) throw error;
    return {failed:error.story_ids};
  })]);
  if (!images.failed) return links.repair?links:{pages:links.pages,media:images.review.media};
  const previous=status.repair;
  const repeated=previous && images.failed.includes(previous) && status.retry?.revision===status.revision
    && ['WORKER_EARLY_EXIT','REPAIR_EVIDENCE_UNRESOLVED'].includes(status.reason);
  const repair=repeated?previous:images.failed[0];
  if (!parts.some(p=>p.story.id===repair)) throw new Error('REPAIR_TARGET_MISSING');
  return {repair,replace:links.repair===repair?links.replace:[],...(repeated?{substitute:repair}:{})};
}

// Reconstruct an accepted row from its revision-bound private operation.
// Changed or newly added sources still require the worker's own read cache.
export function repairRow(summary,op,id,date) {
  if (!summary || summary.operation.operation_id!==op.operation_id ||
      sha256(stableJson({action:'apply',...summary.operation,packet_digest:sha256(stableJson(summary.parts))}))!==op.sha256)
    throw new Error('PACKET_BINDING_FAILED');
  const part=summary.parts.find(p=>p.story.id===id);
  const article=summary.operation.articles.find(a=>a.story_id===id);
  if (!part || !article) throw new Error('STORY_PACKET_MISSING');
  const {sources:links,...story}=part.story;
  const sources=links.map(link=>{
    const stored=summary.operation.sources.find(s=>s.story_id===id && s.url===link.url);
    if (!stored?.actually_read || !stored.substantive || !stored.accessed_at?.startsWith(date+'T'))
      throw new Error('READ_DETAIL_REQUIRED');
    const {story_id,...source}=stored;
    const browser=part.browser.find(b=>b.url===link.url && b.verified_at?.startsWith(date+'T'));
    return {...source,...link,...(browser?{browser_verified_at:browser.verified_at,observation:browser.observation}:{})};
  });
  return {article,story,sources,media:part.media,media_backups:part.media_backups};
}
