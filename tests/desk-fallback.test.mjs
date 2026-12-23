import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectFallback } from '../scripts/lib/desk-fallback.mjs';
import { fallback } from '../scripts/lib/daily-package.mjs';
import { sha256 } from '../scripts/lib/files.mjs';

test('fallback inspection rejects invalid dates or indices before rendering', async()=>{
  for (const [date,index] of [['2026-02-29',0],['2026-01-01<script>',0],['2026-01-01',-1],
    ['2026-01-01',1.5],['2026-01-01','0'],[null,0]]) {
    await assert.rejects(inspectFallback(date,index),{code:'FALLBACK_INVALID_INPUT'});
  }
});

test('offline browser decodes the exact publication SVG, including the two localized messages',async()=>{
  const date='2024-02-29';
  for (const index of [undefined,9]) {
    const result=await inspectFallback(date,index);
    assert.equal(result.sha256,sha256(fallback(index??0,date)));
    assert.equal(result.date,date);
    assert.equal(result.index,index??0);
    assert.match(result.verified_at,/\+08:00$/);
    assert.ok(Date.parse(result.verified_at)<=Date.now());
    assert.deepEqual(result.size,[1200,800]);
    assert.deepEqual(result.visible_text,['CULTURE & TASTE · 2024-02-29 · '+(index===9?'10':'01'),
      '图片暂不可用，请打开官方来源','Image unavailable. Open the official source.']);
    assert.ok(result.contrast>=4.5);
    assert.equal(result.boxes.length,3);
    let bottom=0;
    for (const {x,y,width,height} of result.boxes) {
      assert.ok(width>0 && height>0 && x>=0 && y>=bottom && x+width<=1200 && y+height<=800);
      bottom=y+height;
    }
    assert.equal(result.image.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(result.image.readUInt32BE(16),1200);
    assert.equal(result.image.readUInt32BE(20),800);
  }
});
