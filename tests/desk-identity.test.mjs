import { strict as assert } from 'node:assert';
import test from 'node:test';
import { identityConflict, skipPrevious } from '../scripts/lib/desk-identity.mjs';

const selected = Object.freeze({
  id:'paper-garden',event:'Paper Garden 4',title:'纸的花园',category:'city',
  origin_url:'https://venue.example.org/work/paper?lang=zh&id=4',
  external_image_url:'https://media.example.org/original.jpg?id=4&w=1200'
});
const other = Object.freeze({
  id:'sound-at-dusk',event:'Sound at dusk',title:'黄昏的声音',category:'music',
  origin_url:'https://label.example.org/recordings/dusk',
  external_image_url:'https://media.example.org/dusk.png'
});

test('an alternate headline, story ID or category cannot hide an existing event or image',()=>{
  const check = overrides=>identityConflict({...other,...overrides},[selected]);
  assert.equal(check({id:selected.id}),'DUPLICATE_STORY_ID');
  assert.equal(check({event:'  ＰＡＰＥＲ_Garden-4  '}),'DUPLICATE_EVENT');
  assert.equal(check({title:'《纸 的花园》！'}),'DUPLICATE_TITLE');
  assert.equal(check({origin_url:'https://WWW.venue.example.org/work/%70aper/?id=4&UTM_source=mirror&lang=zh#reader'}),'DUPLICATE_ORIGIN');
  assert.equal(check({external_image_url:'https://media.example.org/original.jpg?height=1000&id=4&fbclid=test#image'}),'DUPLICATE_IMAGE');
  assert.equal(check({event:selected.event,external_image_url:selected.external_image_url}),'DUPLICATE_EVENT');
});

test('different works on one site stay eligible, even with a common CDN and similar titles',()=>{
  const item = {...other,event:'Paper Garden 5',title:'纸的花园第五期',
    origin_url:'https://venue.example.org/work/paper?lang=zh&id=5',
    external_image_url:'https://media.example.org/original.jpg?id=5&w=1200'};
  assert.equal(identityConflict(item,[selected]),null);
  assert.equal(identityConflict({origin_url:'https://venue.example.org/works/a%2Fb'},[{origin_url:'https://venue.example.org/works/a/b'}]),null);
  assert.equal(identityConflict({origin_url:'invalid',title:' '},[{origin_url:'invalid',title:''}]),null);
  assert.equal(identityConflict({id:'first'},[]),null);
});

test('only an identified repair of the same event can reuse its own identifiers',()=>{
  const articles=[selected,other];
  const check = changes=>identityConflict({...selected,...changes},articles,selected.id);
  assert.equal(check({title:'纸的花园，另一个角度',event:'paper-garden-4'}),null);
  assert.equal(check({id:other.id}),'REPAIR_ID_MISMATCH');
  assert.equal(check({event:'different-event'}),'REPAIR_EVENT_MISMATCH');
  assert.equal(check({event:''}),'REPAIR_EVENT_MISMATCH');
  assert.equal(check({external_image_url:other.external_image_url}),'DUPLICATE_IMAGE');
  assert.equal(check({origin_url:other.origin_url}),'DUPLICATE_ORIGIN');
  assert.equal(check({title:other.title}),'DUPLICATE_TITLE');
  assert.equal(identityConflict(selected,[other],selected.id),'REPAIR_TARGET_MISSING');
});

test('assignment keeps different stories at a familiar institution after new hosts in stable order',()=>{
  const leads = [
    {url:'https://www.venue.example.org/next',label:'Next exhibition'},
    {url:selected.origin_url+'&utm_medium=partner',label:'Another headline'},
    {url:'https://first.example.org/1',label:'A live performance'},
    {url:'https://label.example.org/album',label:'Different record'},
    {url:'https://other.example.org/mirror',label:'黄昏的声音'},
    {url:'https://other.example.org/project',label:'New graphic archive'},
    {url:'https://third.example.org/event',label:'Translation',canonical_event_id:'paper garden 4'},
    {url:'https://fourth.example.org/images',label:'Reproduction',external_image_url:other.external_image_url}
  ].map(Object.freeze);
  const work=Object.freeze({task:'story',categories:['city','music'],level:'major',
    articles:Object.freeze([selected,other]),selected:Object.freeze(leads),expansion:[{lane:'local'}]});
  assert.deepEqual(skipPrevious(work),{...work,selected:[leads[2],leads[5],leads[0],leads[3]]});
  assert.deepEqual(skipPrevious({...work,selected:[leads[0],leads[3]]}).selected,[leads[0],leads[3]]);
  assert.deepEqual(skipPrevious({...work,selected:[leads[1]]}).selected,[]);
  const edition={task:'edition',articles:[selected]};
  assert.equal(skipPrevious(edition),edition);
});
