import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { sha256 } from './files.mjs';
import { makePacket, codeOf } from './desk-control.mjs';
import { checkObservations, readOutput } from './desk-worker.mjs';
import { verifyPreviewImages } from './preview-images.mjs';
import { feedback } from './desk-feedback.mjs';

// Feedback is private and non-authoritative. Only the supervisor can submit
// exact checked bytes. Every regular package and release gate still runs.
export function createCheck(work,context,dir,verify=verifyPreviewImages) {
  const approved=new Map();
  return async (input,proof)=>{
    const hash=sha256(JSON.stringify(input));
    if (approved.has(hash)) return approved.get(hash);
    let issues=[];
    try {
      if (work.task==='story' && input?.stories?.length===1)
        issues=feedback(input.stories[0],context.state.target_date);
      const packet=makePacket(work,input,context);
      if (packet.stories) {
        const row=packet.stories[0];
        await checkObservations(row,dir,proof);
        const [image]=await verify([{id:row.article.story_id,external_image_url:row.media.external_image_url}]);
        if (Math.max(...image.size)<960 || Math.min(...image.size)<480) throw new Error('SEEK_LARGER_OR_REPLACE');
      }
      const result={ok:true,packet};
      approved.set(hash,result);
      return result;
    } catch (e) {
      const reason=e.message.startsWith('IMAGE_REPLACEMENT_REQUIRED')?'IMAGE_REPLACEMENT_REQUIRED':codeOf(e);
      if (reason==='IMAGE_REPLACEMENT_REQUIRED') issues.push('主图在真实浏览器解码失败。选已核实的同篇备用图，重做图注和图片检查。');
      if (reason==='SEEK_LARGER_OR_REPLACE') issues.push('原图分辨率不足。重新选用核实的更大官方原图。');
      if (reason==='BROWSER_OBSERVATION_REQUIRED') issues.push('本轮浏览器记录时间不符。重新核对原页面，仅实读后使用本轮 verified_at。');
      if (reason==='READ_DETAIL_REQUIRED') issues.push('核对每一条来源的精确 URL、当前目录 reads 缓存及 accessed_at。');
      return {ok:false,reason,issues:issues.slice(0,24)};
    }
  };
}

export async function resumeDraft(previous,dir,day) {
  if (!previous || path.dirname(previous)!==await realpath(tmpdir()) || !/^ct-editor-[a-zA-Z0-9]+$/.test(path.basename(previous))) return;
  const base=await lstat(previous).catch(()=>null);
  if (!base?.isDirectory() || base.uid!==process.getuid() || base.mode&0o077) return;
  const draft=await readOutput(previous,'result.json').catch(()=>readOutput(previous,'draft.json').catch(()=>null));
  const row=draft?.stories?.[0];
  if (draft?.stories?.length!==1 || !row?.article?.story_id || !Array.isArray(row.sources) || row.sources.length>60) return;
  const reads=path.join(previous,'reads');
  const usable=await lstat(reads).then(v=>v.isDirectory()).catch(()=>false);
  if (usable) {
    await mkdir(path.join(dir,'reads'),{mode:0o700});
    const cached=new Set();
    for (const s of row.sources) {
      if (typeof s?.url!=='string' || cached.has(s.url)) continue;
      const file=sha256(s.url)+'.json';
      const record=await readOutput(reads,file,2000000).catch(()=>null);
      if (record?.url===s.url && record.status==='OK' && record.accessed_at?.startsWith(day) && record.text?.trim()) {
        await writeFile(path.join(dir,'reads',file),JSON.stringify(record),{flag:'wx',mode:0o600});
        cached.add(s.url);
      }
    }
  }
  await writeFile(path.join(dir,'draft.json'),JSON.stringify(draft),{flag:'wx',mode:0o600});
  return {id:row.article.story_id,checks:feedback(row,day)};
}

export async function enableDraftChecks(status,read=readOutput) {
  if (status.check_version===1) return;
  // Previously an entire draft was thrown away for one missing observation.
  // Only reopen a real, retained, same-revision work product, never an empty run.
  if (status.phase==='NO_EDITORIAL_PROGRESS' && status.retry?.dir && status.retry.revision===status.revision &&
      status.history.some(h=>h.task==='story') && status.assignment_version===1) {
    const raw=await read(status.retry.dir,'result.json').catch(()=>null);
    if (raw?.stories?.length===1 && raw.stories[0]?.article?.draft_markdown && raw.stories[0].sources?.length>=10)
      status.idle=0;
  }
  status.check_version=1;
}
