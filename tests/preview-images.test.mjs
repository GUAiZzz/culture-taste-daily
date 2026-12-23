import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyPreviewImages} from '../scripts/lib/preview-images.mjs';

const img = id=>({id,external_image_url:'https://images.example.org/'+id+'.png'});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const response = (status=200,data=png,policy=null)=>({status,headers:{get:()=>policy},
  body:{cancel:async()=>{},raster:async()=>({type:'image/png',data})}});

test('browser image gate rejects unsafe URLs without connecting',async()=>{
  let calls=0;
  for (const url of ['http://untrusted.example.org/i','https://127.0.0.1/i','https://a.local/i','https://reader.test/img']) {
    await assert.rejects(verifyPreviewImages([{id:'bad',external_image_url:url}],{request:async()=>calls++}),/INVALID_PREVIEW_IMAGE/);
  }
  assert.equal(calls,0);
});

test('an outer request timeout is retried even with a numeric DOMException cause',async()=>{
  let calls=0;
  const request=async()=>{
    if (!calls++) throw Object.assign(new Error('timeout'),{code:'ABORT_ERR',cause:{code:23}});
    return response();
  };
  const [verified]=await verifyPreviewImages([img('transient')],{request,sleep:async()=>{}});
  assert.equal(calls,2);assert.deepEqual(verified.size,[1,1]);
});

test('embedded image must fully decode, no cookie or referrer, retry only transient failures',async()=>{
  const calls=[], headers=[];
  const request=async (url,opts)=>{
    calls.push(url);
    headers.push(opts.headers);
    return calls.length===1 ? response(503) : response();
  };
  const results=await verifyPreviewImages([img('cover'),{...img('cover'),id:'same'}],{request,sleep:async()=>{}});
  assert.deepEqual(calls,[img('cover').external_image_url,img('cover').external_image_url]);
  assert.ok(headers.every(h=>h['user-agent'] && h.accept.includes('image/') && !h.cookie && !h.referer && !h.authorization));
  assert.deepEqual(results,[{id:'cover',size:[1,1]},{id:'same',size:[1,1]}]);
});

test('an image range probe alone cannot clear a denial, redirect, cross-site block or corrupt raster',async()=>{
  const seen=[];
  const request=async url=>{
    seen.push(url);
    if (url.endsWith('limited.png')) return response(403);
    if (url.endsWith('redirect.png')) return response(302);
    if (url.endsWith('policy.png')) return response(200,png,'same-origin');
    return response(200,Buffer.from('this is not a picture'));
  };
  const ids=['limited','redirect','policy','broken'];
  await assert.rejects(verifyPreviewImages(ids.map(img),{request}),error=>{
    for (const reason of ['limited HTTP_403','redirect HTTP_302','policy EMBED_DENIED','broken DECODE_FAILED'])
      assert.ok(error.message.includes(reason),error.message);
    return true;
  });
  assert.deepEqual(seen.sort(),ids.map(id=>img(id).external_image_url).sort());
});
