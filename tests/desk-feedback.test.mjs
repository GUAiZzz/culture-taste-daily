import test from 'node:test';
import assert from 'node:assert/strict';
import { feedback } from '../scripts/lib/desk-feedback.mjs';
import { articlePacket } from '../scripts/lib/daily-packets.mjs';
import { editorialSourceReport } from '../scripts/lib/editorial-policy.mjs';
import policy from '../automation/daily-policy.json' with { type:'json' };

const date='2026-12-23', stamp=date+'T12:00:01.111+08:00', now=new Date(stamp);
const check=row=>feedback(row,date,now);
function sample() {
  const sources=Array.from({length:10},(_,i)=>({
    url:'https://host'+(i%2)+'.example.org/details/'+i,title:'Article '+i,publisher:'Example',
    underlying_source_id:'record-'+i,kind:'information',accessed_at:stamp,actually_read:true,substantive:true,
    supports:['Detail '+i],reading_notes:'Private observation '+i
  }));
  return {
    article:{story_id:'test-paper',canonical_event_id:'event-paper',title:'纸',
      draft_markdown:'### 中文\n\n模拟私有稿件\n\n### English\n\nPrivate text'},
    story:{category:'objects',level:'major',titleEn:'Paper',deckEn:'Deck',
      alt:'画面',altEn:'View',caption:'图注',captionEn:'Caption'},
    sources,media:{origin_url:sources[0].url,external_image_url:'https://host0.example.org/photo.jpg',
      credit:'Official',visual_description:'Folded paper',origin_authority:'first_party_official',
      provenance_verified_at:stamp,health_verified:true,fallback_verified:true,production_rights:'unknown'}
  };
}

test('a complete provisional row has no structural errors and is not changed',()=>{
  const row=sample(), prior=structuredClone(row);
  assert.deepEqual(check(row),[]);
  assert.deepEqual(row,prior);
  assert.doesNotThrow(()=>articlePacket(row,date));
});

test('one missing independent read names both entries and matches the editorial report',()=>{
  const row=sample();
  row.sources[8].underlying_source_id='  ＲECORD-1 ';
  const {article,reads,part}=articlePacket(row,date);
  const report=editorialSourceReport({policy,now,allowUnlocked:true,
    manifest:{publication_date:date,stories:[part.story]},
    privateResearch:{article_sources:[{story_id:article.story_id,canonical_event_id:article.canonical_event_id,sources:reads}]}});
  const issues=check(row);
  assert.equal(report.stories[0].qualifying_source_count,9);
  assert.match(issues[0],/sources\[9\].*underlying_source_id.*第 2 条/);
  assert.match(issues[1],/9\/10.*缺 1 条/);
  assert.doesNotMatch(issues.join(' '),/Private|模拟私有稿件|example\.org/);
  row.sources[8]=sample().sources[8];
  row.sources[8].url=row.sources[2].url+'/?utm_source=example#part';
  assert.match(check(row)[0],/sources\[9\].*url.*第 3 条/);
});

test('references must be readable, independent and have actual same-day evidence',()=>{
  const row=sample();
  row.sources[0].url='https://host0.example.org/';
  row.sources[1].url='https://host1.example.org/file.webp';
  row.sources[2].url='https://host0.example.org/search?q=x';
  row.sources[3].accessed_at='2026-12-22T11:00:00+08:00';
  row.sources[4].accessed_at=date+'T12:00:02+08:00';
  row.sources[5].browser_verified_at='invalid';
  row.sources[6].supports=[];
  row.sources[7].discovery_only=true;
  row.sources[8].actually_read=false;
  row.sources[9].reading_notes='';
  const issues=check(row);
  ['url','url','url','accessed_at','accessed_at','browser_verified_at','supports','discovery_only','actually_read','reading_notes']
    .forEach((field,i)=>{
      assert.ok(issues[i].startsWith('sources['+(i+1)+']'));
      assert.ok(issues[i].includes(field));
    });
  assert.match(issues.join(' '),/origin_url/);
  const single=sample();
  for (const s of single.sources) s.url=s.url.replace('host1','host0');
  assert.match(check(single).join(' '),/域名/);
});

test('a missing fallback points only to the primary image evidence, never rewrites a draft',()=>{
  const row=sample();
  delete row.media.fallback_verified;
  const issues=check(row);
  assert.equal(issues.length,1);
  assert.match(issues[0],/^media .*fallback_verified.*回退/);
  assert.equal(row.media.fallback_verified,undefined);
  assert.doesNotMatch(issues[0],/sources|Private|模拟私有稿件/);
});

test('missing attribution blocks handoff but does not tell the editor to research an eleventh source',()=>{
  const row=sample();
  delete row.sources[4].title;
  delete row.sources[4].publisher;
  const issues=check(row);
  assert.equal(issues.length,1);
  assert.match(issues[0],/^sources\[5\].*title.*publisher/);
});

test('flags each invalid media field and checks matching browser evidence for an optional backup',()=>{
  const row=sample();
  const backup={...row.media,external_image_url:'https://host0.example.org/alt.jpg'};
  row.media_backups=[backup];
  assert.match(check(row)[0],/^media_backups\[1\].*altEn.*captionEn.*editor_approved.*browser_verified_at/);
  Object.assign(backup,{editor_approved:true,alt:'画面',caption:'图注',altEn:'View',captionEn:'Caption'});
  row.sources[0].browser_verified_at=stamp;
  assert.deepEqual(check(row),[]);
  Object.assign(row.media,{credit:' ',origin_authority:'unconfirmed',production_rights:'free',health_verified:false,
    provenance_verified_at:date+'T13:00:00+08:00',external_image_url:'https://127.0.0.1/a'});
  const [issue]=check(row);
  for (const field of ['credit','origin_authority','production_rights','health_verified','provenance_verified_at','external_image_url'])
    assert.ok(issue.includes(field));
});

test('partial and malformed rows return actionable messages without throwing',()=>{
  const row=sample();
  row.article.draft_markdown='### 中文\n\n一\n\n### English\n';
  row.story.captionEn=' ';
  row.sources[2]=null;
  row.media.visual_description=3;
  const issues=check(row).join(' ');
  assert.match(issues,/draft_markdown.*captionEn.*sources\[3\].*visual_description/);
  assert.ok(check(null).length);
  assert.ok(check({sources:[{}],media_backups:[null]}).length);
});
