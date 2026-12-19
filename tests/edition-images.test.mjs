import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightImages } from '../scripts/lib/edition-images.mjs';

const date = new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const stamp = date+'T00:00:00+08:00';
const origin = id => 'https://example.org/events/'+id;
const asset = id => 'https://images.example.org/'+id+'.jpg';
function photo(story_id, suffix = '') {
  return {story_id,origin_url:origin(story_id),external_image_url:asset(story_id+suffix),
    origin_authority:'first_party_official',health_verified:true,fallback_verified:true,
    production_rights:'unknown',provenance_verified_at:stamp,credit:'Studio '+story_id+suffix,
    visual_description:'The gallery floor '+suffix};
}
function spare(suffix) {
  return {...photo('floor',suffix),editor_approved:true,alt:'地板'+suffix,altEn:'Floor '+suffix,
    caption:'作品档案照'+suffix,captionEn:'Archive photograph '+suffix};
}
function review() {
  const ids=['floor','music'];
  return {target_date:date,media:ids.map(id => photo(id)),media_backups:[spare('-2'),spare('-3')],
    browser_checks:ids.map(id => ({url:origin(id),verified_at:stamp,observation:'Official project record with its image credits'})),
    edition:{stories:ids.map(id => ({id,sources:[{url:origin(id)}],alt:'主图',altEn:'Main',caption:'首图',captionEn:'Lead'}))}};
}
function checker(calls, rejected = []) {
  return async batch => {
    calls.push(batch.map(r=>r.external_image_url));
    const results = batch.map(({id,external_image_url}) => rejected.includes(external_image_url)
      ? {id,failure:'HTTP_403'} : {id,size:[1600,900]});
    const failed = results.filter(row => row.failure);
    if (failed.length) throw Object.assign(new Error('IMAGE_REPLACEMENT_REQUIRED '+
      failed.map(r => r.id+' '+r.failure).join(', ')),{results});
    return results;
  };
}
const blocked = error => error.code === 'IMAGE_REPLACEMENT_REQUIRED'
  && error.story_ids.join(',') === 'floor' && error.message === 'IMAGE_REPLACEMENT_REQUIRED floor';

test('the whole edition is checked first and working images do not trigger reserve requests',async()=>{
  const input=review(), calls=[];
  const result=await preflightImages(input,checker(calls));
  assert.deepEqual(calls,[[asset('floor'),asset('music')]]);
  assert.deepEqual(result.review,input);
  assert.deepEqual(result.replaced,[]);
  assert.deepEqual(result.images.map(i=>i.id),['floor','music']);
});

test('a failed embed moves to approved alternatives in order and replaces all coupled metadata together',async()=>{
  const input=review(), calls=[];
  const other='https://example.org/studio/archive';
  input.media_backups[1].origin_url=other;
  input.edition.stories[0].sources.push({url:other});
  input.browser_checks.push({url:other,verified_at:stamp,observation:'Studio archive photograph and project name'});
  const before=structuredClone(input);
  const result=await preflightImages(input,checker(calls,[asset('floor'),asset('floor-2')]));
  assert.deepEqual(calls,[[asset('floor'),asset('music')],[asset('floor-2')],[asset('floor-3')]]);
  assert.deepEqual(input,before);
  assert.deepEqual(result.replaced,['floor']);
  assert.deepEqual(result.review.media[0],{...photo('floor','-3'),origin_url:other});
  assert.deepEqual(result.images,[{id:'floor',size:[1600,900]},{id:'music',size:[1600,900]}]);
  for (const key of ['alt','altEn','caption','captionEn'])
    assert.equal(result.review.edition.stories[0][key],input.media_backups[1][key]);
  assert.deepEqual(result.review.edition.stories[1],input.edition.stories[1]);
});

test('unapproved, unsupported, unsafe, mismatched and stale substitutes never reach the browser',async()=>{
  for (const patch of [
    {story_id:'music'}, {editor_approved:false}, {origin_authority:'independent_media'},
    {health_verified:false}, {fallback_verified:false}, {production_rights:'denied'},
    {origin_url:origin('music')}, {external_image_url:'https://127.0.0.1/image.jpg'},
    {external_image_url:asset('music')}, {external_image_url:asset('floor')+'#same'},
    {provenance_verified_at:'2000-01-01T12:00:00+08:00'}, {provenance_verified_at:date+'T04:00:00Z'},
    {alt:''}, {altEn:' '}, {caption:''}, {captionEn:null}, {credit:''}, {visual_description:''},
  ]) {
    const input=review(), calls=[];
    input.media_backups=[{...spare('-2'),...patch}];
    await assert.rejects(preflightImages(input,checker(calls,[asset('floor')])),blocked);
    assert.equal(calls.length,1);
  }
  for (const checks of [[],[{url:origin('floor'),verified_at:stamp,observation:''}],
    [{url:origin('floor'),verified_at:'2000-01-01T12:00:00+08:00',observation:'Earlier access'}]]) {
    const input=review(), calls=[];
    input.browser_checks=checks;
    await assert.rejects(preflightImages(input,checker(calls,[asset('floor')])),blocked);
    assert.equal(calls.length,1);
  }
});

test('at most two replacements per story and no input mutation on failure',async()=>{
  const input=review(), calls=[];
  input.media_backups.push(spare('-4'));
  const before=structuredClone(input);
  await assert.rejects(preflightImages(input,checker(calls,[asset('floor'),asset('floor-2'),asset('floor-3')])),blocked);
  assert.equal(calls.length,3);
  assert.deepEqual(input,before);
});

test('technical failures and incomplete results cannot grant image approval',async()=>{
  await assert.rejects(preflightImages(review(),async()=>{ throw new Error('BROWSER_UNAVAILABLE'); }),/BROWSER_UNAVAILABLE/);
  await assert.rejects(preflightImages(review(),async()=>[]),/IMAGE_PREFLIGHT_INCOMPLETE/);
  await assert.rejects(preflightImages(review(),async batch=>batch.map(({id})=>({id,size:[0,900]}))),/IMAGE_PREFLIGHT_INCOMPLETE/);
});

test('legacy aggregate error never invents missing dimensions',async()=>{
  const calls=[];
  const verify=async batch=>{
    if (!calls.length) {
      calls.push(batch);
      throw new Error('IMAGE_REPLACEMENT_REQUIRED floor HTTP_403');
    }
    return checker(calls)(batch);
  };
  const result=await preflightImages(review(),verify);
  assert.deepEqual(calls[1],[asset('floor-2'),asset('music')]);
  assert.deepEqual(result.replaced,['floor']);
  assert.equal(result.images.length,2);
});
