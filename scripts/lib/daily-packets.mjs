import path from 'node:path';
import { readJson, stableJson, sha256 } from './files.mjs';
import { saveReleaseReceipt as persist } from './preview-handoff.mjs';
import { readEditorialWorkspace, mutateEditorialWorkspace, editorialWorkspaceStatus } from './editorial-workspace.mjs';
import { RESEARCH_CHECKS } from './preview-policy.mjs';
import { sourcePlan } from './source-library.mjs';
import { currentScans } from './daily-discovery.mjs';
import { optional } from './daily-session.mjs';
import { projectStories } from './daily-package.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const sidecar = (workspace, id, rev) => path.join(workspace,'packet-'+rev+'-'+sha256(id)+'.json');
const requireFields = (value,fields,code) => {
  const missing = fields.find(key=>!text(value?.[key]));
  if (missing) throw new Error(code+'_'+missing.toUpperCase());
};

// One explicit observation, one ledger record and one public reference.
// No listing, image probe or URL contributes an automatic reading credit.
export function articlePacket(row,date) {
  const {article,story,media,sources,media_backups=[]}=row;
  requireFields(article,['story_id','title','canonical_event_id','draft_markdown'],'ARTICLE');
  const id=article.story_id;
  if (!/^### 中文\s*$/m.test(article.draft_markdown) || !/^### English\s*$/m.test(article.draft_markdown)) throw new Error('BILINGUAL_REVIEW_REQUIRED');
  requireFields(story,['category','level','titleEn','deckEn','alt','altEn','caption','captionEn'],'STORY');
  if (!Array.isArray(sources) || !sources.length || !Array.isArray(media_backups)) throw new Error('MISSING_REFERENCE_LIST');
  const reads=[], browser=[], links=[];
  for (const item of sources) {
    const {url,title,publisher,published_date,event_date,labelEn,browser_verified_at,observation,...record}=item;
    requireFields(item,['url','title','publisher','underlying_source_id','reading_notes','accessed_at'],'SOURCE');
    if (record.actually_read!==true || record.substantive!==true || record.kind!=='information'
      || !item.accessed_at.startsWith(date) || !item.supports?.some?.(text)) throw new Error('READ_SOURCE_EVIDENCE_INCOMPLETE');
    if (browser_verified_at) {
      if (!browser_verified_at.startsWith(date) || !/\+08:00$/.test(browser_verified_at)
        || !Number.isFinite(Date.parse(browser_verified_at))) throw new Error('INVALID_BROWSER_OBSERVATION');
      browser.push({url,verified_at:browser_verified_at,observation:observation??item.reading_notes});
    }
    reads.push({...record,story_id:id,url,title,publisher,...(event_date&&{event_date}),...(published_date&&{published_date})});
    links.push({url,title,publisher,published_date,event_date,labelEn});
  }
  if (!links.some(s=>s.url===media?.origin_url)) throw new Error('OFFICIAL_REFERENCE_REQUIRED');
  return {article,reads,part:{story:{...story,id,sources:links},media:{...media,story_id:id},
    media_backups:media_backups.map(m=>({...m,story_id:id})),browser}};
}

// Each accepted edit gets a unique private sidecar. A retry is bound to the
// exact original operation, including media and labels, even after a crash.
export async function applyPacket(context,packet,policy,now=new Date()) {
  const {workspace,date}=context;
  const {expected_revision,operation_id,source_scan=[],stories=[],retire_articles=[]}=packet;
  if (packet.target_date!==date || !Array.isArray(stories) || !Array.isArray(source_scan)
    || !Array.isArray(retire_articles) || !(stories.length+source_scan.length+retire_articles.length)) throw new Error('INVALID_EDIT_PACKET');
  const rows=stories.map(r=>articlePacket(r,date));
  if (new Set(rows.map(r=>r.article.story_id)).size!==rows.length) throw new Error('DUPLICATE_PACKET_STORY');
  const parts=rows.map(r=>r.part);
  const input={expected_revision,operation_id,source_scan,retire_articles,
    articles:rows.map(r=>r.article),sources:rows.flatMap(r=>r.reads),packet_digest:sha256(stableJson(parts))};
  const current=await mutateEditorialWorkspace({...context,input,now});
  const op=current.state.operations.find(o=>o.operation_id===operation_id);
  if (rows.length) {
    const {expected_revision:unused,packet_digest:omitted,...operation}=input;
    await persist(sidecar(workspace,operation_id,op.revision),{operation,parts});
  }
  const p=editorialWorkspaceStatus({...current,policy,now});
  const saved=await optional(path.join(workspace,'../operations/discovery.json')) ?? [];
  const plan=sourcePlan({library:await readJson('automation/source-library.json'),radar:await readJson('automation/brand-radar.json'),
    scan:currentScans(current.state.source_scan,saved),date,now});
  const next=plan.checked_subjects<plan.total_subjects
    ? {action:'COMPLETE_REQUIRED_SOURCE_SCAN',subject:plan.next_subject,remaining:plan.total_subjects-plan.checked_subjects}
    : p.issue_source_ready_for_package ? {action:'COMPLETE_EDITION_REVIEW'} : p.next_action;
  return {state:'EDITORIAL_WORK',revision:p.revision,replayed:Boolean(current.replayed),scan:plan.checked_subjects,
    drafts:p.drafted_articles,reads:p.qualifying_read_sources,ready:p.source_ready_for_package,
    required:p.required_articles,missing:p.stories.filter(s=>!s.source_ready_for_package).map(s=>[s.story_id,s.stage,s.current_issue_verified_source_count]),
    next};
}

export const requireEditionFields=edition=>requireFields(edition,
  ['title','titleEn','intro','introEn','position','positionEn','closingEn','variation','cover'],'EDITION');

export function mergeBrowserChecks(chosen,extra=[],date,now=new Date()) {
  const originals=chosen.flatMap(p=>p.browser);
  const seen=new Set(originals.map(b=>b.url));
  const allowed=new Set(chosen.flatMap(p=>p.story.sources.map(s=>s.url)));
  if (!Array.isArray(extra)) throw new Error('INVALID_BROWSER_OBSERVATION');
  for (const item of extra) {
    if (!allowed.has(item?.url) || seen.has(item.url) || !text(item.observation)
      || !item.verified_at?.startsWith(date+'T') || !/\+08:00$/.test(item.verified_at)
      || !(Date.parse(item.verified_at)<=Number(now))) throw new Error('INVALID_BROWSER_OBSERVATION');
    seen.add(item.url);
    originals.push({url:item.url,verified_at:item.verified_at,observation:item.observation});
  }
  return originals;
}

export async function compileReview(context,packet,policy,now=new Date()) {
  const current=await readEditorialWorkspace(context);
  const {state,digest}=current;
  const {target_date,expected_revision,order,checks,edition,loaded_at,harrytone_commit}=packet;
  if (expected_revision!==state.revision || target_date!==state.target_date || target_date!==context.date) throw new Error('STALE_REVIEW');
  const progress=editorialWorkspaceStatus({...current,policy,now});
  if (!progress.issue_source_ready_for_package) throw new Error('ARTICLE_WORK_INCOMPLETE');
  requireFields(checks,RESEARCH_CHECKS,'CHECK');
  requireEditionFields(edition);
  if (!edition.art_direction || !Array.isArray(order) || order.length!==state.articles.length
    || new Set(order).size!==order.length) throw new Error('EDITION_ORDER_REQUIRED');
  const parts=new Map();
  for (const op of [...state.operations].reverse()) {
    let summary;
    try { summary=await readJson(sidecar(current.workspace,op.operation_id,op.revision)); }
    catch (error) { if (error.code==='ENOENT') continue; throw error; }
    if (sha256(stableJson({action:'apply',...summary.operation,packet_digest:sha256(stableJson(summary.parts))}))!==op.sha256) throw new Error('PACKET_BINDING_FAILED');
    for (const part of summary.parts) if (!parts.has(part.story.id)) parts.set(part.story.id,part);
  }
  const chosen=order.map(id=>{
    if (!parts.has(id)) throw new Error('STORY_PACKET_MISSING');
    return parts.get(id);
  });
  const review={target_date,workspace_digest:digest,harrytone_commit,loaded_at,checks,
    edition:{...edition,stories:chosen.map(p=>p.story)},media:chosen.map(p=>p.media),
    media_backups:chosen.flatMap(p=>p.media_backups),browser_checks:mergeBrowserChecks(chosen,packet.browser_supplement,target_date,now)};
  projectStories(state,review);
  return review;
}
