import test from 'node:test';
import assert from 'node:assert/strict';
import { assignStory } from '../scripts/lib/desk-assign.mjs';

const lead = (subject,label,category='city',host=subject) => ({
  subject,label,category,url:'https://'+host+'.example.org/events/'+encodeURIComponent(label.replaceAll(' ','-'))
});
const job = pool => ({task:'story',categories:['city'],level:'cover',articles:[],found:[],previous:[],
  pool,focus:'cohort',beats:['weekly'],exploration:[
    {category:'city',lane:'regional',lens:'observing public spaces',query:'regional observing public spaces'},
    {category:'music',lane:'second',lens:'sound',query:'second sound'}
  ]});

test('combines screened detail links and pool, rotates scarce categories and deduplicates subjects',()=>{
  const a = lead('press','Paper Rain'), b = lead('venue','Thread Salon');
  const work = {...job([lead('shop','Studio Sale','fashion'),a,lead('press','Dream Factory','city','different'),
    lead('other','Coastal Sketch','city','press'),lead('books','Wall Book'),b,
    lead('stage','Night Lantern'),lead('ox','Stone Quarry'),lead('arc','Open Garden')]),
    categories:['city','music'],found:[
      {subject_id:'venue',result:'FOUND',detail_urls:[b.url]},
      {subject_id:'radio',result:'FOUND',detail_urls:['https://radio.example.org/concert/late-show']},
      {subject_id:'fake',result:'ACCESS_LIMITED',detail_urls:['https://fake.example.org/gallery/mistake']}
    ]};
  const original = structuredClone(work);
  const out = assignStory(work,{turns:0,restarts:0});
  assert.deepEqual(work,original);
  assert.equal(out.selected.length,5);
  assert.deepEqual(out.selected[0],b);
  assert.equal(out.selected[1].subject,'radio');
  assert.equal(out.selected[1].category,'music');
  assert.equal(new Set(out.selected.map(s=>s.subject)).size,5);
  assert.equal(new Set(out.selected.map(s=>new URL(s.url).hostname)).size,5);
  assert.ok(out.selected.every(s=>s.category!=='fashion' && s.subject!=='fake'));
  assert.equal(assignStory(work,{turns:1}).selected[0].category,'music');
  assert.deepEqual(out.expansion,[]);
  assert.ok(!('pool' in out) && !('found' in out));
  assert.deepEqual(out.beats,work.beats);
});

test('an exhausted attempt cannot reappear through tracking aliases, different hosts or related headlines',()=>{
  const failed = lead('a','Forest Choir');
  const used = lead('b','River Festival');
  const fresh = lead('c','Open Stone');
  const work = {...job([failed,lead('syndication','Forest Choir opening night'),used,
    lead('z','Northern Lights exhibition'),lead('y','高地摄影展即将开幕'),fresh]),
    articles:[{id:'story-a',origin_url:used.url+'?utm_campaign=one',event:'river-chairs'}],
    previous:[{id:'northern-lights',angle:'北方光影'},{id:'pictures',angle:'高地摄影展'}]};
  const result = assignStory(work,{failedUrls:[failed.url.replace('https://','https://www.')+'/?utm_source=x#top'],restarts:1});
  assert.deepEqual(result.selected,[fresh]);
  const next = assignStory(work,{failedUrls:[failed.url,...result.selected.map(s=>s.url)]});
  assert.deepEqual(next.selected,[]);
  assert.equal(next.expansion[0].local_language,true);
  assert.equal(next.expansion[0].query,work.exploration[0].query);
});

test('rejects nonpublic targets, generic navigation and wrong categories without weakening repair scope',()=>{
  const work = {...job([{url:'https://localhost/a',category:'city',label:'Private Gallery'},
    {url:'https://example.org/',category:'city',label:'Gallery Website'},lead('other','Home'),
    lead('z','Distinct Record','music')]),repair:'repair-me',category:'city'};
  delete work.categories;
  const out = assignStory(work,{});
  assert.deepEqual(out.selected,[]);
  assert.equal(out.repair,'repair-me');
  assert.equal(out.expansion[0].category,'city');
  assert.equal(out.level,'cover');
  const edition = {task:'edition',pool:work.pool};
  assert.equal(assignStory(edition,{}),edition);
});

test('rotates the local-language search lane on exhaustion, preserving the original category and date filter',()=>{
  const work = job([]);
  work.exploration[1].query += ' after:relative-date';
  const first = assignStory(work,{}).expansion[0];
  const retry = assignStory(work,{restarts:1}).expansion[0];
  assert.notEqual(first.lane,retry.lane);
  assert.equal(first.category,retry.category);
  assert.equal(first.lens,retry.lens);
  assert.equal(retry.query,'second observing public spaces after:relative-date');
  assert.equal(retry.local_language,true);
});
