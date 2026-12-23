import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { readPages } from '../desk-read.mjs';
import { readOutput } from './desk-worker.mjs';
import { git } from './github-scope.mjs';
import { readJson } from './files.mjs';
import { assignStory } from './desk-assign.mjs';

// An editor must not guess which of two repositories owns a dependency.
// The publication host checks the upstream main ref again inside daily-run.
export async function verifyTone(repo, tone) {
  const file=path.join(repo,'dependencies','harrytone.json');
  const spec=await readJson(file);
  if (spec.repository!=='GUAiZzz/harry-tone'||spec.branch!=='main'||
      git(['rev-parse','HEAD'],tone)!==spec.commit || git(['status','--porcelain'],tone))
    throw new Error('TONE_PIN');
  const skill=path.join(tone,'SKILL.md');
  if (!(await readFile(skill,'utf8')).trim()) throw new Error('TONE_SKILL_UNAVAILABLE');
  return {pin_file:file,verified_local_head:spec.commit,clean:true,skill,reference_directory:path.join(tone,'references')};
}

// A failed commissioning strategy must not pin later workers to its last
// candidate. Preserve the full history and all spending across strategy changes.
export async function useAssignments(status,read=readOutput) {
  if (status.assignment_version===1) return;
  if (status.phase==='NO_EDITORIAL_PROGRESS' && status.history.some(h=>h.task==='story')) {
    const notes=status.retry?.dir?await read(status.retry.dir,'notes.json').catch(()=>null):null;
    const old=[notes?.official_url,...(Array.isArray(notes?.candidate_attempts)?notes.candidate_attempts.map(c=>c?.official_url):[])];
    status.failedUrls=old.filter(u=>typeof u==='string'&&u.startsWith('https://'));
    status.idle=0;status.retry=null;status.reason=null;
  }
  status.assignment_version=1;
}

export function assign(work,status) {
  if (work.task!=='story') return work;
  // Repairing a good draft never sends it to a different subject.
  if (!work.repair && status.retry?.selected?.length)
    return {...assignStory(work,status),selected:status.retry.selected};
  return assignStory(work,status);
}

export async function prepareDetails(work,state,dir,read=readPages) {
  // Only URLs individually marked FOUND by the scan editor. No listing,
  // redirects, speculative crawling or automatic source credit.
  const approved=new Set(state.source_scan.filter(s=>s.result==='FOUND').flatMap(s=>s.detail_urls));
  const urls=work.selected.filter(s=>approved.has(s.url)).map(s=>s.url).slice(0,5);
  if (!urls.length) return [];
  const pages=await read(urls,{cwd:dir,scout:true});
  return pages.map(({url,status,title,dates,text,images})=>({url,status,title,dates,
    excerpt:text?.slice(0,340),image_candidates:images?.length??0}));
}

export async function failedWork(work,dir,result,status) {
  if (work.task!=='story'||result.packet) return result;
  if (['WORKER_EXEC_FAILED','WORKER_ACCOUNT_LIMIT','WORKER_STATE_WRITE_FAILED'].includes(result.reason)) return result;
  const notes=await readOutput(dir,'notes.json').catch(()=>null);
  if (work.repair) {
    // The worker cannot retire a story by requesting it in notes. Confirm
    // failed image batches in the supervisor, then require a full new story.
    if (result.proof?.failedBatches>=2 && !result.proof.sheets.length && status.repair===work.repair) {
      status.substitute=work.repair;
      status.retry=null;
      result.reason='REPAIR_MEDIA_UNAVAILABLE';
    } else if (notes && result.reason==='WORKER_EARLY_EXIT') result.reason='REPAIR_EVIDENCE_UNRESOLVED';
    return result;
  }
  if (notes || status.idle>0) {
    // Explicitly rejected or repeatedly empty. Rotate to new evidence instead
    // of replaying a reject note as if it were an assignment.
    // A request to the image service identifies which event actually failed.
    // Do not throw away an entire untouched assignment after one bad CDN.
    const attempted=result.proof?.attempted??[];
    const links=attempted.length?attempted:(work.selected??[]).map(s=>s.url);
    status.failedUrls=[...new Set([...(status.failedUrls??[]),...links])];
    status.retry=null;
    if (notes) result.reason='RESELECT_FOR_EVIDENCE';
  }
  return result;
}
