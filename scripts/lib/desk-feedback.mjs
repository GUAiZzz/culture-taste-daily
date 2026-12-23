import policy from '../../automation/daily-policy.json' with { type: 'json' };
import { editorialSourceReport, substantiveInformationUrl, validEditorialTimestamp } from './editorial-policy.mjs';
import { mediaProgress } from './daily-recovery.mjs';
import { isAllowedHealthUrl } from './health-url-safety.mjs';

const text = v => typeof v === 'string' && v.trim().length > 0;
const publicUrl = v => text(v) && isAllowedHealthUrl(v) && !new URL(v).port;
const captions = ['alt','altEn','caption','captionEn'];
const sameDay = (stamp,date,now) => validEditorialTimestamp(stamp,now) && stamp.startsWith(date+'T');

// Never echo URLs from a worker. Recompute positions after every edit,
// including when a blocked URL moves to a different citation or backup.
export function replacementIssues(row,replace) {
  if (!Array.isArray(replace)||!replace.length) return [];
  const rejected=new Set(replace),positions=[];
  if (Array.isArray(row?.sources)) for(const [i,source] of row.sources.entries())
    if (rejected.has(source?.url)) positions.push('第 '+(i+1)+' 条来源');
  if (rejected.has(row?.media?.origin_url)) positions.push('主图出处');
  if (Array.isArray(row?.media_backups)) for (const [i,image] of row.media_backups.entries())
    if (rejected.has(image?.origin_url)) positions.push('第 '+(i+1)+' 张备用图出处');
  return positions.length?['需替换的旧网址仍在'+positions.join('、')+'。请用新的实读依据，核对正文、图注和官方出处，保持至少十条有效来源。']:[];
}

// Private, one-based diagnostics only. No input values are echoed, no evidence
// is created, and a clean result never replaces the independent submission gates.
export function feedback(row,date,now=new Date()) {
  const errors = [];
  const article = row?.article ?? {}, story = row?.story ?? {};
  const id = article.story_id;
  const sources = Array.isArray(row?.sources) ? row.sources : [];
  const current = stamp => sameDay(stamp,date,now);
  const required = (obj,keys) => keys.filter(k=>!text(obj?.[k]));
  const missing = (name,obj,keys) => {
    const absent = required(obj,keys);
    if (absent.length) errors.push(name+' 缺少 '+absent.join('、'));
  };
  if (!/^\d{4}-\d\d-\d\d$/.test(date ?? '')) return ['请核对刊期 YYYY-MM-DD'];
  missing('article',article,['title','canonical_event_id','draft_markdown']);
  if (!text(id) || id.length>120 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id))
    errors.push('article.story_id 需用小写字母、数字和单连字符，最多 120 字符');
  if (text(article.draft_markdown)) {
    const parts=article.draft_markdown.match(/^### 中文[ \t]*\r?\n([\s\S]*?)^### English[ \t]*\r?\n([\s\S]*)$/m);
    if (!text(parts?.[1]) || !text(parts?.[2])) errors.push('article.draft_markdown 需按顺序写 ### 中文 和 ### English，两个标题下都要有正文');
  }
  missing('story',story,['titleEn','deckEn',...captions]);
  if (!['city','objects','music','fashion'].includes(story.category)) errors.push('story.category 应为 city、objects、music 或 fashion');
  if (!['cover','major'].includes(story.level)) errors.push('story.level 应为 cover 或 major');

  const urls = new Map(), originals = new Map(), hosts = new Set(), reads = [];
  if (!sources.length) errors.push('sources 缺少实读来源列表');
  for (const [i,source] of sources.entries()) {
    const s = source ?? {}, n = i+1;
    const issues = required(s,['reading_notes','underlying_source_id']);
    let url;
    if (!publicUrl(s.url)) issues.push('url 需公开 HTTPS 详情页');
    else {
      try { url = substantiveInformationUrl(s.url); }
      catch { issues.push('url 是入口、检索、媒体或无效详情，需换为已实读的实质来源'); }
    }
    const underlying = text(s.underlying_source_id) ? s.underlying_source_id.normalize('NFKC').trim().toLowerCase() : '';
    if (s.kind!=='information') issues.push('kind 应为 information');
    if (s.discovery_only===true) issues.push('discovery_only 仅为线索');
    if (s.actually_read!==true) issues.push('actually_read 缺实读核实');
    if (s.substantive!==true) issues.push('substantive 缺实质证据');
    if (!Array.isArray(s.supports) || !s.supports.some(text)) issues.push('supports 缺具体论据数组');
    if (!current(s.accessed_at)) issues.push('accessed_at 需当日真实实读时间，含 +08:00 且不晚于现在');
    if (urls.has(url)) issues.push('url 规范化后与第 '+urls.get(url)+' 条重复');
    if (originals.has(underlying)) issues.push('underlying_source_id 与第 '+originals.get(underlying)+' 条同源，需独立材料');
    if (!issues.length) {
      urls.set(url,n);
      originals.set(underlying,n);
      hosts.add(new URL(url).hostname.replace(/^www\./,''));
      reads.push(s);
    }
    // An incomplete attribution still blocks the packet. It does not
    // invalidate an otherwise evidenced read or require an extra article.
    issues.push(...required(s,['title','publisher']));
    if (s.revalidated_at!==undefined && (!current(s.revalidated_at) || Date.parse(s.revalidated_at)<Date.parse(s.accessed_at)))
      issues.push('revalidated_at 需当日复核时间且不早于实读');
    if (s.browser_verified_at!=null && !current(s.browser_verified_at))
      issues.push('browser_verified_at 需当日真实浏览器核验时间，未核验请勿填');
    if (issues.length) errors.push('sources['+n+'] 请核对 '+issues.join('、'));
  }
  const report = editorialSourceReport({policy,now,allowUnlocked:true,
    manifest:{publication_date:date,stories:[{id,sources:reads}]},
    privateResearch:{article_sources:[{story_id:id,canonical_event_id:article.canonical_event_id,sources:reads}]}});
  const {qualifying_source_count:count,required_source_count:requiredCount}=report.stories[0];
  const minimum = Math.max(10,requiredCount);
  if (count<minimum) errors.push('sources 合格实读 '+count+'/'+minimum+'，还缺 '+(minimum-count)+' 条独立实质来源，须真实核查');
  if (hosts.size<2) errors.push('sources 至少需要两个不同来源域名，须核对独立性');
  if (report.blockers.includes('EDITORIAL_POLICY_INVALID')) errors.push('请核对当前编辑规则版本');

  function mediaCheck(item,label,backup) {
    const m = item ?? {};
    const issues = required(m,['credit','visual_description',...(backup ? captions : [])]);
    if (m.origin_authority!=='first_party_official') issues.push('origin_authority 须核实第一方官方来源');
    for (const key of ['origin_url','external_image_url'])
      if (!publicUrl(m[key]) || !/^https:\/\/[^/]+\//.test(m[key])) issues.push(key+' 缺有效公开 HTTPS 地址');
    const source = sources.find(s=>text(s?.url) && s.url===m.origin_url);
    if (!source) issues.push('origin_url 必须与一条 sources 的 url 完全一致');
    if (!current(m.provenance_verified_at)) issues.push('provenance_verified_at 需当日真实核图时间，含 +08:00 且不晚于现在');
    if (m.health_verified!==true) issues.push('health_verified 需核实图片可加载');
    if (m.fallback_verified!==true) issues.push('fallback_verified 需核对图片失效时的文字回退和官方出处');
    if (!['unknown','cleared'].includes(m.production_rights)) issues.push('production_rights 须区分 unknown 与 cleared');
    if (backup) {
      if (m.editor_approved!==true) issues.push('editor_approved 缺编辑逐图确认');
      if (!current(source?.browser_verified_at) || !text(source?.observation ?? source?.reading_notes))
        issues.push('origin_url 对应来源缺当日 browser_verified_at 或实际观察');
    }
    if (!issues.length && mediaProgress({target_date:date,workspace_digest:'preview',media:[{...m,story_id:id}]},
      {workspace_digest:'preview',stories:[{story_id:id}]},date,now.getTime()).unresolved.length)
      issues.push('官方媒体核验未通过');
    if (issues.length) errors.push(label+' 请核对 '+issues.join('、'));
  }
  mediaCheck(row?.media,'media',false);
  if (row?.media_backups!==undefined && !Array.isArray(row.media_backups)) errors.push('media_backups 应为数组');
  else row?.media_backups?.forEach((m,i)=>mediaCheck(m,'media_backups['+(i+1)+']',true));
  return errors;
}
