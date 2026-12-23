import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { sha256, readJson } from './files.mjs';
import { validateClosingPalette, validateClosingQuotation, assertClosingPaletteVariation } from './build.mjs';
import { readdir } from 'node:fs/promises';

export async function checkClosing(packet,policy) {
  const issueId=packet.target_date;
  const artDirection=packet.edition.art_direction;
  const pool=await readJson(policy.closing_quotation_gate.pool);
  const gate=policy.closing_palette_gate;
  const dates=(await readdir('src/issues')).filter(d=>/^\d{4}-\d\d-\d\d$/.test(d) && d<issueId).sort()
    .slice(-gate.comparison_window_issues);
  const past=await Promise.all(dates.map(async d=>({issueId:d,manifest:await readJson('src/issues/'+d+'/issue-manifest.public.json')})));
  try {
    validateClosingPalette({issueId,artDirection,manifestArtDirection:artDirection,gate});
    assertClosingPaletteVariation([...past,{issueId,manifest:{art_direction:artDirection}}],gate);
  } catch { throw new Error('EDITION_PALETTE_CONTRAST_OR_REPEAT'); }
  try { validateClosingQuotation({issueId,artDirection,pool,gate:policy.closing_quotation_gate}); }
  catch { throw new Error('EDITION_QUOTATION_POOL_MISMATCH'); }
}

import { makePacket, codeOf } from './desk-control.mjs';
import { checkObservations, readOutput } from './desk-worker.mjs';
import { verifyPreviewImages } from './preview-images.mjs';
import { feedback,replacementIssues } from './desk-feedback.mjs';
import { pageGaps } from './desk-health.mjs';

export function editionObservations(required=[],observations=[],proof) {
  if (!Array.isArray(observations) || observations.length!==required.length ||
      new Set(observations.map(x=>x?.url)).size!==required.length) throw new Error('EDITION_BROWSER_REQUIRED');
  return observations.map(row=>{
    const verified_at=proof.browser.get(row?.url);
    if (!required.includes(row?.url)||!verified_at||typeof row?.observation!=='string'||!row.observation.trim())
      throw new Error('EDITION_BROWSER_REQUIRED');
    return {url:row.url,observation:row.observation,verified_at};
  });
}

// Feedback is private and non-authoritative. Only the supervisor can submit
// exact checked bytes. Every regular package and release gate still runs.
export function createCheck(work,context,dir,verify=verifyPreviewImages) {
  const approved=new Map();
  return async (input,proof)=>{
    const hash=sha256(JSON.stringify(input));
    if (approved.has(hash)) return approved.get(hash);
    let issues=[];
    try {
      if (work.task==='story' && input?.stories?.length===1) {
        const row=input.stories[0];
        const blocked=replacementIssues(row,work.replace);
        issues=[...blocked,...feedback(row,context.state.target_date)];
        if (blocked.length) throw new Error('SOURCE_REPLACEMENT_REQUIRED');
      }
      const packet=makePacket(work,input,context);
      if (packet.edition) {
        await checkClosing(packet,context.policy);
        const extra=editionObservations(work.browser_required,input.browser_supplement,proof);
        if (extra.length) packet.browser_supplement=extra;
      }
      if (packet.stories) {
        const row=packet.stories[0];
        await checkObservations(row,dir,proof,context.retained);
        const [[image],gaps]=await Promise.all([
          verify([{id:row.article.story_id,external_image_url:row.media.external_image_url}]),pageGaps(row.sources)
        ]);
        if (gaps.blocked.length) issues.push('请更换不可用的来源，序号 '+gaps.blocked.join('、'));
        if (gaps.needsBrowser.length) issues.push('需本轮 browser-N 实读并补 observation 和 use_browser_record，或换来源。序号 '+gaps.needsBrowser.join('、'));
        if (gaps.blocked.length||gaps.needsBrowser.length) throw new Error('SOURCE_HEALTH_REVIEW');
        if (Math.max(...image.size)<960 || Math.min(...image.size)<480) throw new Error('SEEK_LARGER_OR_REPLACE');
      }
      const result={ok:true,packet};
      approved.set(hash,result);
      return result;
    } catch (e) {
      const reason=e.message.startsWith('IMAGE_REPLACEMENT_REQUIRED')?'IMAGE_REPLACEMENT_REQUIRED':codeOf(e);
      if (reason.startsWith('DUPLICATE_')) issues.push('与本期已收稿选题、图片或官方来源重合。须更换事件，禁止仅改标题、ID、URL 或图注。');
      if (reason==='IMAGE_REPLACEMENT_REQUIRED') issues.push('主图在真实浏览器解码失败。选已核实的同篇备用图，重做图注和图片检查。');
      if (reason==='SEEK_LARGER_OR_REPLACE') issues.push('原图分辨率不足。重新选用核实的更大官方原图。');
      if (reason==='BROWSER_OBSERVATION_REQUIRED') issues.push('本轮浏览器记录时间不符。重新核对原页面，仅实读后使用本轮 verified_at。');
      if (reason==='READ_DETAIL_REQUIRED') issues.push('请按实读缓存的精确 URL 填写，使用 from_cache:true 自动带入读取时间。');
      if (e.sourceIndex) issues.unshift('核对第 '+e.sourceIndex+' 条来源。');
      if (reason==='IMAGE_INSPECTION_MISSING') issues.unshift((e.imageIndex?'第 '+e.imageIndex+' 张备用图':'主图')+
        '缺少本轮图版核验。按同一组出处和图片地址重新核图，确认 eligible 和 cell 后实看。');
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
  return {id:row.article.story_id,checks:feedback(row,day),candidate:{id:row.article.story_id,
    event:row.article.canonical_event_id,title:row.article.title,origin_url:row.media?.origin_url,external_image_url:row.media?.external_image_url}};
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
