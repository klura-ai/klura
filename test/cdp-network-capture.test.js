// Unit test for src/drivers/cdp-network-capture.ts.
//
// We pass a fake CDP session (just `on` and `send`) and simulate the
// protocol-level events, then assert the sink ends up with the right
// entries. This is the correct layer to test: the real CDP session is
// owned by Playwright and integration-tested via the browser end-to-end,
// but the filter rules (static-asset skip, GET-without-/api/ skip, redirect
// chain handling, JSON body extraction) are pure logic we own.

import test from 'node:test';
import assert from 'node:assert';

import {
  attachCdpNetworkCapture,
  isStaticAsset,
  getInterceptedFromSink,
} from '../dist/drivers/cdp-network-capture.js';

import { collectUnsavedHotXhrEndpoints } from '../dist/audit/drive/xhr-noise.js';

function makeFakeCdp() {
  const handlers = new Map();
  const sends = [];
  return {
    handlers,
    sends,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    emit(event, params) {
      const list = handlers.get(event) || [];
      for (const fn of list) fn(params);
    },
    send(method, params) {
      sends.push({ method, params });
      if (method === 'Network.enable') return Promise.resolve();
      if (method === 'Network.getResponseBody') {
        return Promise.resolve(this._responseBodies?.[params.requestId] ?? { body: null });
      }
      return Promise.resolve();
    },
  };
}

test('isStaticAsset drops css/js/image/font extensions', () => {
  assert.equal(isStaticAsset('https://x.com/a.css'), true);
  assert.equal(isStaticAsset('https://x.com/a.js'), true);
  assert.equal(isStaticAsset('https://x.com/a.PNG'), true);
  assert.equal(isStaticAsset('https://x.com/a.woff2'), true);
  assert.equal(isStaticAsset('https://x.com/api/users'), false);
  assert.equal(isStaticAsset('https://x.com/submit'), false);
});

test('response MIME type excludes passive asset reads from the capability checklist', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  for (const [pathname, method, mimeType] of [
    ['/catalog/feature.avif', 'GET', 'Image/AVIF; optional=1'],
    ['/catalog/font', 'HEAD', 'font/woff2'],
    ['/catalog/product.avif', 'GET', 'application/json'],
    ['/catalog/unknown', 'GET', undefined],
    ['/catalog/image-upload', 'POST', 'image/avif'],
  ]) {
    cdp.emit('Network.requestWillBeSent', {
      requestId: pathname,
      request: { url: 'https://x.com' + pathname, method },
      type: 'Fetch',
    });
    cdp.emit('Network.responseReceived', {
      requestId: pathname,
      response: { status: 200, mimeType },
    });
  }
  const captured = getInterceptedFromSink({ intercepted: sink });
  assert.equal(captured.length, 5);
  assert.equal(captured[0].responseMimeType, 'image/avif');
  assert.deepEqual(
    collectUnsavedHotXhrEndpoints(captured, [], '').map(({ urlPath }) => urlPath),
    ['/catalog/product.avif', '/catalog/unknown', '/catalog/image-upload'],
  );
});

test('isStaticAsset handles malformed URLs without crashing', () => {
  assert.equal(isStaticAsset('not-a-url'), false);
  assert.equal(isStaticAsset(''), false);
});

test('attach calls Network.enable first', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);
  assert.equal(cdp.sends[0].method, 'Network.enable');
});

test('XHR / Fetch / Document / EventSource / Preflight / Other types are kept', async () => {
  // Filter is by CDP resource type, not pathname pattern. Any path that
  // arrives as an agent-relevant type lands in the sink — sites using
  // `/ajax/`, `/storelocator/`, `/inventory/`, etc. (bauhaus.se) get
  // captured even though their paths lack the literal `/api/` substring.
  for (const type of ['XHR', 'Fetch', 'Document', 'EventSource', 'Preflight', 'Other']) {
    const cdp = makeFakeCdp();
    const sink = [];
    await attachCdpNetworkCapture(cdp, sink);
    cdp.emit('Network.requestWillBeSent', {
      requestId: '1',
      request: { url: 'https://x.com/some/path', method: 'GET', headers: {} },
      type,
    });
    assert.equal(sink.length, 1, `type "${type}" should be kept`);
  }
});

test('capture redacts credential fields, secrets in URLs, and auth headers', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'secret-request',
    request: {
      url: 'https://x.com/api/reset?access_token=query-secret&account=keep',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer header-secret',
        cookie: 'session=cookie-secret',
      },
      postData: JSON.stringify({
        user: 'keep-me',
        variables: { newPassword: 'browser-encrypted-password', csrfToken: 'csrf-secret' },
      }),
    },
    type: 'XHR',
  });

  assert.equal(sink.length, 1);
  assert.doesNotMatch(
    JSON.stringify(sink[0]),
    /query-secret|header-secret|cookie-secret|browser-encrypted-password|csrf-secret/,
  );
  assert.match(sink[0].url, /access_token=%5BREDACTED%5D/);
  assert.equal(sink[0].headers.authorization, '[REDACTED]');
  assert.equal(sink[0].headers.cookie, '[REDACTED]');
  assert.equal(sink[0].postData.user, 'keep-me');
  assert.equal(sink[0].postData.variables.newPassword, '[REDACTED]');
  assert.equal(sink[0].postData.variables.csrfToken, '[REDACTED]');
});

test('non-data resource types (Image, Stylesheet, Script, Media, Font, etc.) are dropped', async () => {
  // Belt-and-suspenders backstop on top of isStaticAsset's extension
  // check — covers cases where the URL has no telltale extension but
  // the browser classifies it as a passive asset.
  for (const type of [
    'Stylesheet',
    'Image',
    'Media',
    'Font',
    'Script',
    'TextTrack',
    'Manifest',
    'Ping',
    'CSPViolationReport',
    'WebSocket',
  ]) {
    const cdp = makeFakeCdp();
    const sink = [];
    await attachCdpNetworkCapture(cdp, sink);
    cdp.emit('Network.requestWillBeSent', {
      requestId: '1',
      request: { url: 'https://x.com/no-extension', method: 'GET', headers: {} },
      type,
    });
    assert.equal(sink.length, 0, `type "${type}" should be dropped`);
  }
});

test('Script resources populate the separate ledger across navigations', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  const scripts = [];
  await attachCdpNetworkCapture(cdp, sink, scripts);

  cdp.emit('Network.requestWillBeSent', {
    requestId: 'script-before-nav',
    request: {
      url: 'https://assets.example.test/app.js',
      method: 'GET',
      headers: {},
    },
    type: 'Script',
    wallTime: 1_700_000_000,
  });
  cdp.emit('Network.loadingFinished', {
    requestId: 'script-before-nav',
    encodedDataLength: 1234,
  });

  // The same CDP target continues emitting resource events when its document
  // changes. An extensionless module URL must still be classified by the
  // browser's Script resource type.
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'script-after-nav',
    request: {
      url: 'https://assets.example.test/chunks/module?id=42',
      method: 'GET',
      headers: {},
    },
    type: 'Script',
    wallTime: 1_700_000_005,
  });
  cdp.emit('Network.loadingFinished', {
    requestId: 'script-after-nav',
    encodedDataLength: 5678,
  });

  assert.deepEqual(sink, [], 'passive script traffic must stay out of get_network_log');
  assert.deepEqual(scripts, [
    {
      url: 'https://assets.example.test/app.js',
      loaded_at: 1_700_000_000_000,
      bytes: 1234,
    },
    {
      url: 'https://assets.example.test/chunks/module?id=42',
      loaded_at: 1_700_000_005_000,
      bytes: 5678,
    },
  ]);
});

test('Script redirects keep the final executable resource URL', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  const scripts = [];
  await attachCdpNetworkCapture(cdp, sink, scripts);

  cdp.emit('Network.requestWillBeSent', {
    requestId: 'script-redirect',
    request: { url: 'https://example.test/bundle', method: 'GET', headers: {} },
    type: 'Script',
    wallTime: 1_700_000_000,
  });
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'script-redirect',
    request: { url: 'https://cdn.example.test/bundle.v2.js', method: 'GET', headers: {} },
    type: 'Script',
    redirectResponse: {
      status: 302,
      headers: { location: 'https://cdn.example.test/bundle.v2.js' },
    },
  });
  cdp.emit('Network.loadingFinished', {
    requestId: 'script-redirect',
    encodedDataLength: 900,
  });

  assert.deepEqual(scripts, [
    {
      url: 'https://cdn.example.test/bundle.v2.js',
      loaded_at: 1_700_000_000_000,
      bytes: 900,
    },
  ]);
});

test('failed Script resources do not appear as loaded', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  const scripts = [];
  await attachCdpNetworkCapture(cdp, sink, scripts);

  cdp.emit('Network.requestWillBeSent', {
    requestId: 'failed-script',
    request: { url: 'https://assets.example.test/failed.js', method: 'GET', headers: {} },
    type: 'Script',
  });
  cdp.emit('Network.loadingFailed', { requestId: 'failed-script' });

  assert.deepEqual(scripts, []);
});

test('GET to a non-/api/ path is captured when type=XHR (regression: bauhaus /search/ajax/suggest)', async () => {
  // The prior shape filtered GETs by pathname.includes("/api/") which
  // dropped real signal on sites using /ajax/ / /storelocator/ etc.
  // The bauhaus.se discovery session lost three legitimate fetches
  // this way: /search/ajax/suggest/, /catalogsearch/ajax/suggest/,
  // /bauhaus_inventory/home/delivery/. All now pass under XHR type.
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);
  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: {
      url: 'https://www.bauhaus.se/search/ajax/suggest/?q=borrmaskin',
      method: 'GET',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
    },
    type: 'XHR',
  });
  const entries = getInterceptedFromSink({ intercepted: sink });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].url, 'https://www.bauhaus.se/search/ajax/suggest/?q=borrmaskin');
  assert.equal(entries[0].method, 'GET');
});

test('GET to /api/ still captured (no regression on api-prefixed paths)', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);
  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: {
      url: 'https://x.com/api/users',
      method: 'GET',
      headers: { accept: 'application/json' },
    },
    type: 'XHR',
  });
  const entries = getInterceptedFromSink({ intercepted: sink });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].method, 'GET');
  assert.equal(entries[0].url, 'https://x.com/api/users');
  assert.deepEqual(entries[0].headers, { accept: 'application/json' });
});

test('POST is captured regardless of URL', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: {
      url: 'https://x.com/submit',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: '{"name":"alice"}',
    },
    type: 'Fetch',
  });

  const entries = getInterceptedFromSink({ intercepted: sink });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].method, 'POST');
  assert.deepEqual(entries[0].postData, { name: 'alice' });
});

test('non-JSON postData is preserved except structurally named credential fields', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: {
      url: 'https://x.com/submit',
      method: 'POST',
      headers: {},
      postData: 'authenticity_token=abc&name=alice',
    },
  });

  assert.equal(sink[0].postData, 'authenticity_token=%5BREDACTED%5D&name=alice');
});

test('Document type sets isNavigation flag', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: {
      url: 'https://x.com/submit',
      method: 'POST',
      headers: {},
    },
    type: 'Document',
  });

  assert.equal(sink[0].isNavigation, true);
});

test('responseReceived fills status; 3xx sets redirectUrl', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/x', method: 'POST', headers: {} },
  });
  cdp.emit('Network.responseReceived', {
    requestId: '1',
    response: { status: 302, headers: { location: '/done' } },
  });
  assert.equal(sink[0].status, 302);
  assert.equal(sink[0].redirectUrl, '/done');
});

test('redirect chain: same requestId reused, prev entry finalized', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  // First hop
  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/a', method: 'POST', headers: {} },
  });
  // Second hop piggybacks redirectResponse for hop 1
  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/b', method: 'GET', headers: {} },
    redirectResponse: { status: 303, headers: { location: '/api/b' } },
  });

  assert.equal(sink.length, 2);
  assert.equal(sink[0].status, 303);
  assert.equal(sink[0].redirectUrl, '/api/b');
  assert.equal(sink[1].url, 'https://x.com/api/b');
});

test('loadingFinished fetches JSON response body', async () => {
  const cdp = makeFakeCdp();
  cdp._responseBodies = {
    1: { body: '{"ok":true,"id":42}' },
  };
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/x', method: 'POST', headers: {} },
  });
  cdp.emit('Network.responseReceived', {
    requestId: '1',
    response: { status: 200, headers: {} },
  });
  cdp.emit('Network.loadingFinished', { requestId: '1' });

  // getResponseBody is async — wait a tick
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sink[0].responseBody, { ok: true, id: 42 });
});

test('loadingFinished stores non-JSON body as raw string (HTML, form, plain)', async () => {
  // Non-JSON bodies used to be silently dropped ("leave responseBody
  // null"). Diagnostic dumps need them preserved so grep / text_contains
  // can find the message literal regardless of Content-Type.
  const cdp = makeFakeCdp();
  cdp._responseBodies = {
    1: { body: '<html>hi</html>' },
  };
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/x', method: 'POST', headers: {} },
  });
  cdp.emit('Network.responseReceived', {
    requestId: '1',
    response: { status: 200, headers: {} },
  });
  cdp.emit('Network.loadingFinished', { requestId: '1' });

  await new Promise((r) => setImmediate(r));
  assert.strictEqual(sink[0].responseBody, '<html>hi</html>');
});

test('loadingFinished clips oversized bodies with a marker', async () => {
  // A ~400 KB HTML dump would blow memory on chatty long-lived sessions.
  // The capture caps at 256 KB and appends a marker so the caller can tell
  // a clipped body apart from a naturally-short one.
  const cdp = makeFakeCdp();
  const giant = 'x'.repeat(400 * 1024);
  cdp._responseBodies = {
    1: { body: giant },
  };
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/api/huge', method: 'POST', headers: {} },
  });
  cdp.emit('Network.responseReceived', {
    requestId: '1',
    response: { status: 200, headers: {} },
  });
  cdp.emit('Network.loadingFinished', { requestId: '1' });

  await new Promise((r) => setImmediate(r));
  const stored = sink[0].responseBody;
  assert.strictEqual(typeof stored, 'string');
  assert.ok(stored.length > 256 * 1024, 'stored must include marker suffix');
  assert.ok(stored.length < 260 * 1024, 'stored must not include the whole 400 KB');
  assert.match(stored, /responseBody clipped at 262144 bytes/);
  const [captured] = getInterceptedFromSink({intercepted: sink});
  assert.equal(captured.responseBody_truncated, true);
  assert.equal(captured.responseBodyFormat, 'text');
});

test('Static asset requests are dropped even if POST', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);

  cdp.emit('Network.requestWillBeSent', {
    requestId: '1',
    request: { url: 'https://x.com/style.css', method: 'POST', headers: {} },
  });
  assert.equal(sink.length, 0);
});

test('remembers whether a complete browser answer was JSON or encoded data', async () => {
  const cdp = makeFakeCdp();
  cdp._responseBodies = { json: {body:'{"amount":1234}'}, binary:{body:'1234',base64Encoded:true} };
  const sink=[];
  await attachCdpNetworkCapture(cdp,sink);
  for (const id of Object.keys(cdp._responseBodies)) {
    cdp.emit('Network.requestWillBeSent',{requestId:id,request:{url:'https://x.com/api/'+id,method:'GET',headers:{}}});
    cdp.emit('Network.loadingFinished',{requestId:id});
  }
  await new Promise(resolve=>setImmediate(resolve));
  const [json,binary]=getInterceptedFromSink({intercepted:sink});
  assert.deepEqual(json.responseBody,{amount:1234});
  assert.equal(json.responseBodyFormat,'json');
  assert.equal(binary.responseBody,'1234');
  assert.equal(binary.responseBodyFormat,'base64');
  assert.equal(json.responseBody_truncated,false);
  assert.equal(binary.responseBody_truncated,false);
});


test('document extra-info correlates direct network hops without retaining credential values', async () => {
  const cases = [
    {name:'early', early:true, want:'absent'},
    {name:'late', want:'absent'},
    {name:'cookie', headers:{Cookie:'fixture-private'}, want:'present'},
    {name:'associated cookie sent', associated:[{blockedReasons:[]}], want:'present'},
    {name:'associated cookie blocked', associated:[{blockedReasons:['SecureOnly']}], want:'absent'},
    {name:'missing cookie disposition', associated:null, want:'unconfirmed'},
    {name:'invalid cookie disposition', associated:[{}], want:'unconfirmed'},
    {name:'auth', headers:{Authorization:'fixture-private'}, want:'present'},
    {name:'custom', headers:{'X-Unreviewed':'fixture-private'}, want:'unconfirmed'},
    {name:'missing', skip:true, want:'unconfirmed'},
    {name:'duplicate', duplicate:true, want:'unconfirmed'},
    {name:'redirect', redirect:true, want:'unconfirmed'},
    {name:'service worker', fromServiceWorker:true, want:'unconfirmed'},
    {name:'disk cache', fromDiskCache:true, want:'unconfirmed'},
    {name:'revalidated', wireStatus:304, want:'unconfirmed'},
  ];
  for (const sample of cases) {
    const cdp=makeFakeCdp(), sink=[], requestId='test', url='https://public.test/items';
    await attachCdpNetworkCapture(cdp,sink);
    const extra=()=>cdp.emit('Network.requestWillBeSentExtraInfo',{
      requestId, associatedCookies: sample.associated === undefined ? [] : sample.associated, headers:{Host:'public.test',Accept:'text/html',...sample.headers},
    });
    const response=()=>cdp.emit('Network.responseReceivedExtraInfo',{requestId,statusCode:sample.wireStatus ?? 200,
      headers:{'set-cookie':'fixture=fixture-private; Secure'}});
    if(sample.early){extra();response();}
    cdp.emit('Network.requestWillBeSent',{requestId,type:'Document',request:{method:'GET',url,headers:{}},
      ...(sample.redirect ? {redirectResponse:{status:302,headers:{location:url}}} : {})});
    cdp.emit('Network.responseReceived',{requestId,hasExtraInfo:true,response:{status:200,mimeType:'text/html',
      fromServiceWorker:sample.fromServiceWorker,fromDiskCache:sample.fromDiskCache}});
    if(!sample.early){if(!sample.skip)extra();response();}
    if(sample.duplicate)extra();
    const [doc]=getInterceptedFromSink({intercepted:sink});
    assert.equal(doc.documentCredentialHeaders,sample.want,sample.name);
    assert.ok(doc.responseSetCookie,sample.name);
    assert.ok(!JSON.stringify(doc).includes('fixture-private'),sample.name);
  }
});

test('ordered public HTML retains complete documents within a bounded replay budget', async () => {
  const cdp = makeFakeCdp();
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink, undefined, url => url.startsWith('https://public.test/'));
  async function capture(body, options = {}) {
    const requestId = String(sink.length);
    const url = options.url ?? 'https://public.test/record/' + requestId;
    cdp.emit('Network.requestWillBeSent', {requestId, type:options.type ?? 'Document',
      request:{method:'GET', url, headers:{}}});
    cdp.emit('Network.requestWillBeSentExtraInfo', {requestId, associatedCookies:[],
      headers:{Host:new URL(url).host, ...options.headers}});
    cdp.emit('Network.responseReceived', {requestId, hasExtraInfo:true,
      response:{status:200, mimeType:'text/html', charset:options.charset}});
    cdp.emit('Network.responseReceivedExtraInfo', {requestId, statusCode:200, headers:{}});
    cdp._responseBodies ??= {};
    cdp._responseBodies[requestId] = {body, base64Encoded:options.encoded === true};
    cdp.emit('Network.loadingFinished', {requestId});
    await new Promise(resolve => setImmediate(resolve));
    return sink.at(-1);
  }
  const calendar = '<!doctype html><meta charset="UTF-8"><p>Mässa</p>' + ' '.repeat(208_000) + '<p>Slut</p>';
  const encoded = Buffer.from(calendar).toString('base64');
  const options = {encoded:true,url:'https://other.test/calendar'};
  const decoded = await capture(encoded,options);
  assert.equal(decoded.responseBodyFormat,'text');
  assert.equal(decoded.responseBody_truncated,false);
  assert.equal(decoded.responseBody,calendar);
  for (const settings of [{charset:'windows-1252'}, {headers:{Cookie:'private'}}, {type:'Fetch'}]) {
    assert.equal((await capture(encoded,{...options,...settings})).responseBodyFormat,'base64');
  }
  const invalid = Buffer.from([0xff,0xfe,0xff]).toString('base64');
  assert.equal((await capture(invalid,{...options,charset:'utf-8'})).responseBodyFormat,'base64');
  const html = '<!doctype html>' + ' '.repeat(990_000) + '<title>Tail</title>';
  for (const options of [{url:'https://other.test/record'}, {headers:{Cookie:'private'}}, {type:'Fetch'}]) {
    assert.equal((await capture(html, options)).responseBody_truncated, true);
  }
  assert.equal((await capture('é'.repeat(510_000))).responseBody_truncated, true);
  for (let i = 0; i < 4; i++) {
    const doc = await capture(html);
    assert.equal(doc.responseBody, html);
    assert.equal(doc.responseBody_truncated, false);
  }
  assert.equal((await capture(html)).responseBody_truncated, true);
});

test('a JSON answer Chrome base64-wraps is kept as JSON; other encoded data stays base64', async () => {
  const cdp = makeFakeCdp();
  const b64 = text => Buffer.from(text, 'utf8').toString('base64');
  cdp._responseBodies = {
    wrapped: { body: b64('{"data":{"stories":[{"headline":"Värld"}]}}'), base64Encoded: true },
    list: { body: b64(' [1,2]'), base64Encoded: true },
    notjson: { body: b64('{"broken":'), base64Encoded: true },
    image: { body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]).toString('base64'), base64Encoded: true },
  };
  const sink = [];
  await attachCdpNetworkCapture(cdp, sink);
  for (const id of Object.keys(cdp._responseBodies)) {
    cdp.emit('Network.requestWillBeSent', { requestId: id, request: { url: 'https://x.com/api/' + id, method: 'GET', headers: {} } });
    cdp.emit('Network.loadingFinished', { requestId: id });
  }
  await new Promise(resolve => setImmediate(resolve));
  const [wrapped, list, notjson, image] = getInterceptedFromSink({ intercepted: sink });
  assert.deepEqual(wrapped.responseBody, { data: { stories: [{ headline: 'Värld' }] } });
  assert.equal(wrapped.responseBodyFormat, 'json');
  assert.deepEqual(list.responseBody, [1, 2]);
  assert.equal(notjson.responseBodyFormat, 'base64');
  assert.equal(image.responseBodyFormat, 'base64');
});
