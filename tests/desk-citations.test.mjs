import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expandCitations } from '../scripts/lib/desk-citations.mjs';
import { workspaceTimestamp } from '../scripts/lib/editorial-workspace.mjs';
import { sha256 } from '../scripts/lib/files.mjs';

const url='https://studio.example.org/work';
const stamp=workspaceTimestamp();
const record={url,status:'OK',http_status:200,text:'Source text',title:'Work',accessed_at:stamp};
const page={url,verified_at:stamp,title:'Work',text:'Rendered source text'};
const source={url,from_cache:true};
const browserSource={url,use_browser_record:true,observation:'Gallery description'};
const draft=(...sources)=>({stories:[{sources}]});
const save=(file,value)=>writeFile(file,JSON.stringify(value));
async function fixture(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'desk-citations-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const reads=path.join(dir,'reads');
  await mkdir(reads);
  return {dir,cache:path.join(reads,sha256(url)+'.json'),browser:path.join(dir,'browser-1.result.json')};
}

test('fully manual drafts and unrelated packets are unchanged without reading files',async()=>{
  for (const original of [draft({url,title:'Chosen wording',accessed_at:stamp}),{order:['story']},{source_scan:[]}])
    assert.deepEqual(await expandCitations(original),original);
  assert.deepEqual(await expandCitations(draft({url,from_cache:false,use_browser_record:false})),draft({url}));
});

test('cache fills exact metadata only, preserves editorial fields, and never grants credit',async t=>{
  const {dir,cache,browser}=await fixture(t);
  await save(cache,{...record,actually_read:true,substantive:true,reading_notes:'Do not import',publisher:'Unknown'});
  await save(browser,[page]);
  const input=draft(source,{...source,...browserSource,title:'Authored',substantive:false});
  const original=structuredClone(input);
  const resolved=await expandCitations(input,dir);
  assert.deepEqual(input,original);
  assert.deepEqual(resolved,draft({url,title:'Work',accessed_at:stamp},
    {url,title:'Authored',substantive:false,accessed_at:stamp,observation:browserSource.observation,browser_verified_at:stamp}));
  assert.deepEqual(await expandCitations(resolved,dir),resolved);
});

test('missing, mismatched, failed, expired and linked cache entries are rejected',async t=>{
  const {dir,cache}=await fixture(t);
  const reject=()=>assert.rejects(expandCitations(draft(source),dir),/READ_DETAIL_REQUIRED/);
  await reject();
  for (const change of [{url:url+'/'},{http_status:302},{status:'UNAVAILABLE'},{text:' '},
    {accessed_at:'2000-01-01T01:00:00+08:00'},{accessed_at:'invalid'}]) {
    await save(cache,{...record,...change});
    await reject();
  }
  await rm(cache);
  const other=path.join(dir,'other.json');
  await save(other,record);
  await symlink(other,cache);
  await reject();
});

test('browser time requires a same-URL visible page plus an actual observation',async t=>{
  const {dir,browser}=await fixture(t);
  const reject=entry=>assert.rejects(expandCitations(draft(entry),dir),/BROWSER_OBSERVATION_REQUIRED/);
  await reject(browserSource);
  await save(browser,[{...page,url:url+'/'},{...page,text:''},{...page,status:'UNAVAILABLE'},
    {...page,verified_at:'2000-01-01T01:00:00+08:00'}]);
  await reject(browserSource);
  await save(path.join(dir,'browser-4.result.json'),[page]);
  await reject({...browserSource,observation:' '});
  assert.deepEqual(await expandCitations(draft(browserSource),dir),
    draft({url,observation:browserSource.observation,browser_verified_at:stamp}));
});

test('short references resolve exact cached metadata only, and still require a browser observation',async t=>{
  const {dir,cache,browser}=await fixture(t);
  const ref=sha256(url).slice(0,12);
  await save(cache,{...record,publisher:'excluded',actually_read:true,reading_notes:'excluded',substantive:true});
  assert.deepEqual(await expandCitations(draft({ref}),dir),draft({url,title:record.title,accessed_at:stamp}));
  const item={ref,url,title:'Chosen title',use_browser_record:true,observation:'Rendered detail'};
  await assert.rejects(expandCitations(draft(item),dir),/BROWSER_OBSERVATION_REQUIRED/);
  await save(browser,[page]);
  assert.deepEqual(await expandCitations(draft(item),dir),draft({
    url,title:item.title,accessed_at:stamp,observation:item.observation,browser_verified_at:stamp
  }));
});

test('short references fail closed on missing, stale, forged, ambiguous or linked records and paths',async t=>{
  const {dir,cache}=await fixture(t);
  const ref=sha256(url).slice(0,12);
  const reject=(fields={})=>assert.rejects(expandCitations(draft({ref,...fields}),dir),/READ_DETAIL_REQUIRED/);
  await reject();
  for (const change of [{url:url+'/'},{accessed_at:'2000-01-01T00:00:00+08:00'},{status:'UNAVAILABLE'},{text:''}]) {
    await save(cache,{...record,...change});
    await reject();
  }
  await save(cache,record);
  for (const bad of [null,123,ref.toUpperCase(),ref.slice(1),'../'+ref,ref+'.json',cache]) await reject({ref:bad});
  await reject({url:url+'/'});
  await reject({from_cache:false});
  const second=path.join(dir,'reads',ref+'0'.repeat(52)+'.json');
  await save(second,record);
  await reject();
  await rm(cache);
  await reject();
  await rm(second);
  const outside=path.join(dir,'outside.json');
  await save(outside,record);
  await symlink(outside,cache);
  await reject();
});
