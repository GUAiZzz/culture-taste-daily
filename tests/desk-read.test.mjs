import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp,rm,readdir,stat,symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readPages,textPages } from '../scripts/desk-read.mjs';
import { sha256,readJson } from '../scripts/lib/files.mjs';

const source = 'https://example.org/exhibitions/paper/';
const setup = async callback => {
  const cwd = await mkdtemp(path.join(os.tmpdir(),'desk-read-'));
  try { await callback(cwd); } finally { await rm(cwd,{recursive:true,force:true}); }
};
const html = '<html><head><title>Paper &amp; Glue</title><meta property="og:image" content="/paper.jpg">'
  + '<meta property="article:published_time" content="2026-12-23"></head>'
  + '<body><nav>site navigation</nav><article><h1>Paper</h1><p>Paper &amp; glue</p>'
  + '<script>untrusted script</script><p hidden>hidden</p><div aria-hidden="true">private</div>'
  + '<a href="../books">Books</a><a href="https://127.0.0.1/private">invalid</a>'
  + '<img src="data:text/html,bad"><img src="small.jpg" srcset="small.jpg 300w, large.jpg 1200w">'
  + '书'.repeat(4700)+'</article><footer>footer content</footer></body></html>';
const response = (url,status=200,type='text/html',markup=html) => ({url,status,headers:{get:k=>k==='content-type'?type:null},
  body:{sample:async()=>markup,cancel:async()=>{}}});

test('returns bounded editorial text and safe leads, keeps one same-day private response per exact URL',()=>setup(async cwd=>{
  let calls = 0;
  const request = async (url,options) => {
    calls++;
    assert.equal(url,source);
    assert.ok(options.signal instanceof AbortSignal);
    return response(url);
  };
  const [page] = await readPages([source,source],{cwd,request});
  assert.equal(page.status,'OK');
  assert.equal(page.http_status,200);
  assert.equal(page.text.length,4500);
  assert.equal(page.next_offset,4500);
  assert.equal(page.title,'Paper & Glue');
  assert.deepEqual(page.dates,[['article:published_time','2026-12-23']]);
  assert.match(page.accessed_at,/\+08:00$/);
  assert.match(page.text,/Paper & glue/);
  assert.doesNotMatch(page.text,/untrusted|hidden|private|navigation|footer/);
  assert.deepEqual(page.links,[['https://example.org/exhibitions/books','Books']]);
  assert.deepEqual(page.images,['https://example.org/paper.jpg',source+'large.jpg',source+'small.jpg']);
  const [rest] = await readPages([source],{cwd,request,offset:page.next_offset});
  assert.equal(rest.next_offset,null);
  const texts=textPages([page,rest]);
  for (const [i,part] of [page,rest].entries()) {
    const {images,links,http_status,...expected}=part;
    assert.deepEqual(texts[i],{ref:sha256(source).slice(0,12),...expected});
  }
  assert.equal(calls,1);
  const file = path.join(cwd,'reads',sha256(source)+'.json');
  assert.equal((await stat(file)).mode & 0o777,0o600);
  const cache = await readJson(file);
  assert.equal(cache.text,page.text+rest.text);
  assert.equal(cache.url,source);
  assert.equal(cache.actually_read,undefined);
  assert.equal(cache.browser_verified_at,undefined);
}));

test('denials, redirect targets, walls and non-HTML never receive cache entries',()=>setup(async cwd=>{
  const urls = ['https://127.0.0.1/',source+'redirect',source+'image',source+'wall',source+'empty',source+'error'];
  const called = [];
  const request = async url => {
    called.push(url);
    if (url.endsWith('redirect')) return response(url,302);
    if (url.endsWith('image')) return response(url,200,'image/png');
    if (url.endsWith('wall')) return response(url,200,'text/html',html.replace('Paper &amp; Glue','Access denied'));
    if (url.endsWith('empty')) return response(url,200,'text/html','<html><body></body></html>');
    throw new Error('network failure');
  };
  const pages = await readPages(urls,{cwd,request});
  assert.deepEqual(called.sort(),urls.slice(1).sort());
  assert.equal(pages[0].status,'UNSAFE_TARGET_BLOCKED');
  assert.equal(pages[1].http_status,302);
  assert.ok(pages.every(r=>r.status!=='OK' && !r.text));
  assert.ok(textPages(pages).every(r=>!r.ref && !r.text));
  assert.deepEqual(await readdir(path.join(cwd,'reads')),[]);
}));

test('rejects bad offsets, excessive batches and cache escapes before requesting anything',()=>setup(async cwd=>{
  let calls = 0;
  const request = async url => {calls++;return response(url);};
  await assert.rejects(readPages([source],{cwd,request,offset:-1}),/INVALID_READ/);
  await assert.rejects(readPages(Array(7).fill(source),{cwd,request}),/INVALID_READ/);
  await assert.rejects(readPages([source],{cwd:process.cwd(),request}),/INSIDE_REPOSITORY/);
  await symlink(cwd,path.join(cwd,'reads'));
  await assert.rejects(readPages([source],{cwd,request}),/UNSAFE_READ_CACHE/);
  assert.equal(calls,0);
}));
