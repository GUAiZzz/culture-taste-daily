import path from 'node:path';
import { mkdir, rename, writeFile, mkdtemp, link } from 'node:fs/promises';
import { readJson, sha256, stableJson, exists } from './files.mjs';
import { workspaceTimestamp, readEditorialWorkspace } from './editorial-workspace.mjs';
import { evaluateDailyPreflight } from './daily.mjs';
import { RESEARCH_CHECKS } from './preview-policy.mjs';
import { assertPublicTree } from './privacy.mjs';

const json = value => JSON.stringify(value,null,2)+'\n';
const pick = (object,fields) => Object.fromEntries(fields.map(key=>[key,object[key]]));
const publicSource = source => ({ ...pick(source,['title','publisher','url']),
  published_date: source.published_date ?? null, event_date:source.event_date ?? null });
export const fallback = (index,date) => `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" role="img" aria-label="图片暂不可用，点击打开官方来源">
<rect width="1200" height="800" fill="#F5F0E7"/><path d="M90 98h1020M90 701h1020" stroke="#492D43" stroke-width="3"/>
<g fill="#392336" font-family="sans-serif"><text x="94" y="186" font-size="28">CULTURE &amp; TASTE · ${date} · ${String(index+1).padStart(2,'0')}</text>
<text x="94" y="412" font-size="52">图片暂不可用，请打开官方来源</text>
<text x="94" y="489" font-size="32">Image unavailable. Open the official source.</text></g></svg>\n`;

// Publish only deliberately authored reader-facing fields. Never spread a
// workspace article, source record, review, private note or checkpoint.
export function projectStories(state, review) {
  const rows = review.edition.stories;
  if (rows.length !== state.articles.length || new Set(rows.map(row=>row.id)).size !== rows.length) throw new Error('ARTICLE_MAPPING');
  return rows.map(row => {
    const id = row.id;
    const article = state.articles.find(a => a.story_id === id);
    const media = review.media.find(x => x.story_id === id);
    if (!article || !media || !/^[a-z0-9-]+$/.test(id) || !article.draft.markdown.includes('### 中文')
      || !article.draft.markdown.includes('### English')) throw new Error('BILINGUAL_REVIEW_REQUIRED');
    const ledger = state.article_sources.find(entry => entry.story_id === id);
    const sources = row.sources.map(source => {
      if (source.url !== media.origin_url && !ledger.sources.some(s => s.url === source.url && s.actually_read && s.substantive))
        throw new Error('UNREAD_PUBLIC_REFERENCE');
      const clean = publicSource(source);
      if (source.url === media.origin_url) clean.relationship = 'first_party_official';
      return clean;
    });
    if (!sources.some(s => s.relationship) || new Set(sources.map(s => s.url)).size !== sources.length) throw new Error('OFFICIAL_REFERENCE_REQUIRED');
    return {id,title:article.title,level:row.level,english:{title:row.titleEn,deck:row.deckEn,abstract:row.abstractEn ?? row.deckEn},
      sources,image_credit:media.credit,media:{asset:'assets/' + id + '-fallback.svg',
        ...pick(media,['origin_url','external_image_url','credit','origin_authority']),alt:row.alt,caption:row.caption,
        kind:'source_image',rights_basis:'preview_user_authorized_external'}};
  });
}

export async function assemble(context, cycle) {
  const date = cycle.date;
  const {state,digest} = await readEditorialWorkspace(context);
  const review = await readJson(path.join(context.workspace,'daily-review.json'));
  const ed = review.edition;
  const tone = await readJson('dependencies/harrytone.json');
  const spec = await readJson('dependencies/contract.json');
  if (digest !== review.workspace_digest || digest !== cycle.progress.workspace_digest || cycle.media.unresolved.length
    || cycle.next_action.action !== 'ASSEMBLE_PUBLIC_PACKAGE_FROM_RETAINED_DRAFTS'
    || !ed || !RESEARCH_CHECKS.every(key=>review.checks?.[key]?.trim()) || review.harrytone_commit !== tone.commit
    || !review.loaded_at?.startsWith(date) || !(Date.parse(review.loaded_at) <= Date.now())) throw new Error('EDITION_REVIEW_REQUIRED');
  const pre = await evaluateDailyPreflight({repoRoot:context.repoRoot,issueDate:date});
  if (pre.blockers.length || !pre.brand_radar) throw new Error('PREFLIGHT_FAILED');
  const stories = projectStories(state,review);
  const sections = stories.map(({id,title})=>'## '+title+'\n\n'+state.articles.find(a=>a.story_id===id).draft.markdown.trim());
  const content = ['# ' + ed.title,ed.titleEn,ed.intro,...sections].join('\n\n')+'\n';
  const direction = json(ed.art_direction), css = '/* Daily content uses the shared reading system. */\n';
  const now = workspaceTimestamp();
  const hash = sha256(content);
  const manifest = {schema_version:2,issue_id:date,publication_date:date,visibility:'published_preview',timezone:'Asia/Shanghai',
    candidate_created_at:state.created_at,research_locked_at:now,content_locked_at:now,status:'BLOCKED',media_required:true,
    contract:{repository:spec.repository,path:spec.path,commit:spec.canonical_main_commit,activation_commit:spec.activation_commit},core_version:'v2',
    content_lock:{status:'locked',sha256:hash,locked_at:now},
    source_hashes:{content_sha256:hash,art_direction_sha256:sha256(direction),issue_style_sha256:sha256(css)},
    harrytone:{...pick(tone,['repository','branch','commit']),loaded_at:review.loaded_at},
    language_mode:'zh-CN_full__en_title_deck_abstract',editorial_position:ed.position,art_direction:ed.art_direction,
    variation_review:{comparison_mode:'prior_issues',compared_issue_dates:pre.previous_issue_dates.slice(0,7),
      repeated_mechanisms:['Shared reading system','Linked first-party media with local fallbacks'],exception_reason:ed.variation},
    rights_summary:{required_assets:stories.length,unknown_required_assets:stories.length,status:'blocked'},
    artifact_digests:{issue_payload_sha256:null},evidence_refs:{technical:[],editorial_visual:[],gate:[]},
    qa:Object.fromEntries(['html_parse','assets','internal_links','no_js_reading','desktop_render','mobile_render','reduced_motion'].map(key=>[key,'unavailable'])),
    limitations:['Preview only. Official images are linked externally. Reuse rights remain unconfirmed.'],stories};
  const all = pre.brand_radar.full_registry_subjects;
  const radar = {schema_version:1,date,coverage:{verified_at:now,regional_lanes_checked:pre.source_lanes,full_registry_daily_quick_scan:true,
    registry_subject_count:all.length,registry_digest:sha256(stableJson(all)),focus_cohort_id:pre.brand_radar.focus_cohort_id,
    focus_subjects_checked:pre.brand_radar.focus_subjects,standing_beats_checked:pre.standing_beats,deduplication_lookback_days:2},
    items:ed.stories.map(({id,category})=>({id:'today-'+id,category,included_story_id:id}))};
  const locale = {schemaVersion:1,issueId:date,sourceContentSha256:hash,issue:pick(ed,['titleEn','positionEn','introEn','closingEn']),
    stories:Object.fromEntries(ed.stories.map(r=>[r.id,{category:r.category,altZh:r.alt,altEn:r.altEn,captionEn:r.captionEn,
      summaryEn:r.deckEn,englishKind:'full'}])),extras:{},
    sourceLabelsEn:Object.fromEntries(ed.stories.flatMap(row=>row.sources.map(s=>[s.url,s.labelEn ?? s.publisher+' — '+s.title]))),
    inlineMedia:{},sourceOriginalLanguageExceptions:[]};
  const destination = 'src/issues/'+date, cover = 'src/site/assets/covers/'+date+'.svg';
  if (await exists(destination) || await exists(cover)) throw new Error('PROTECT_EXISTING_PACKAGE');
  if (!/^<svg\s/.test(ed.cover) || /<(?:script|foreignObject|image|use)\b|\bon\w+\s*=|href\s*=|url\(/i.test(ed.cover))
    throw new Error('STATIC_COVER_REQUIRED');
  const root = await mkdtemp('.stage4/edition-');
  const issue = path.join(root,date);
  await mkdir(path.join(issue,'assets'),{recursive:true});
  const files = {'content.md':content,'art-direction.json':direction,'issue.css':css,
    'issue-manifest.public.json':json(manifest),'reading-locale.public.json':json(locale),'daily-radar.public.json':json(radar)};
  stories.forEach((s,i)=>{ files[s.media.asset]=fallback(i,date); });
  for (const [name,data] of Object.entries(files)) await writeFile(path.join(issue,name),data,{flag:'wx'});
  await writeFile(path.join(root,'cover.svg'),ed.cover.trim()+'\n',{flag:'wx'});
  await assertPublicTree(root);
  await link(path.join(root,'cover.svg'),cover);
  await rename(issue,destination);
}
