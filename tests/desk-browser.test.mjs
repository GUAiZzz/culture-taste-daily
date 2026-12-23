import test from 'node:test';
import assert from 'node:assert/strict';
import { browserRead } from '../scripts/lib/desk-browser.mjs';

const url = 'https://museum.example.org/events/installation';
const document = '<!doctype html><title>Public gallery</title><body>Light on paper';
const reply = (html, status=200, type='text/html; charset=utf-8', cancel=async()=>{}) => ({
  url,status,headers:{get:key=>key==='content-type'?type:null},
  body:{sample:async()=>html,cancel}
});

test('unsafe destinations cannot reach the transport', async () => {
  let attempts = 0;
  for (const target of ['http://example.org/', 'https://user:pass@example.org/',
    'https://localhost/', 'https://example.org/?token=123', 'https://127.0.0.1/',
    'https://example.org:8443/']) {
    await assert.rejects(browserRead(target,{request:async()=>attempts++}),{code:'UNSAFE_TARGET_BLOCKED'});
  }
  assert.equal(attempts,0);
});

test('one intercepted GET renders bounded visible text, without scripts or subrequests', async () => {
  const calls = [];
  const request = async (target,options) => {
    calls.push({target,...options});
    return reply('<title>Public gallery</title><body><nav>Site menu</nav><main>Light on paper'
      + '<script>document.body.innerText="executed"</script>'
      + '<img src="/asset"><iframe src="/frame"></iframe><p hidden>private</p>'
      + '<div>Studio &amp; Light</div><div>' + 'x'.repeat(5200) + '</div>');
  };
  const observed = await browserRead(url,{request});
  assert.equal(calls.length,1);
  assert.equal(calls[0].target,url);
  assert.equal(calls[0].method,'GET');
  assert.deepEqual(Object.keys(calls[0].headers).sort(),['accept','user-agent']);
  assert.ok(calls[0].headers['user-agent']);
  assert.equal(observed.url,url);
  assert.match(observed.verified_at,/\+08:00$/);
  assert.ok(Date.parse(observed.verified_at)<=Date.now());
  assert.equal(observed.title,'Public gallery');
  assert.equal(observed.text.length,5000);
  assert.match(observed.text,/^Light on paper Studio & Light /);
  assert.doesNotMatch(observed.text,/executed|private|Site menu/);
});

test('a redirect, challenge, denial or invalid page never confers a browser observation', async () => {
  for (const [code,html,status,type] of [
    ['BROWSER_REDIRECT',document,302],
    ['HTTP_403',document,403],
    ['BROWSER_NOT_HTML',document,200,'application/json'],
    ['BROWSER_REDIRECT','<meta http-equiv="Refresh" content="0; url=/another">'+document],
    ['BROWSER_ACCESS_LIMITED','<title>Just a moment</title><body>Verify you are human'],
    ['BROWSER_ACCESS_LIMITED','<title>Gallery</title><body><script>load()</script>']
  ]) {
    let calls=0;
    const request = async () => { calls++; return reply(html,status,type); };
    await assert.rejects(browserRead(url,{request}),{code});
    assert.equal(calls,1);
  }
});

test('transport errors do not leak messages or trigger retries', async () => {
  let calls=0;
  const request=async()=>{ calls++; throw new Error('private details'); };
  await assert.rejects(browserRead(url,{request}),{code:'BROWSER_TRANSPORT',message:'BROWSER_TRANSPORT'});
  assert.equal(calls,1);
});
