// Local test: starts a small upstream server and calls handleProxy directly.
// Run with: npm test
import http from 'node:http';
import dns from 'node:dns';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { POST as vercelPost } from '../api/proxy.mjs';
import { handleProxy, isPublicIPv4 } from '../lib/proxy.mjs';
import worker from '../worker.mjs';
import { nodeFetch, publicIPv4Dispatcher } from '../lib/node-outbound.mjs';

const upstream = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'https://example.com/next' });
      return res.end();
    }
    if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      return res.end(zlib.gzipSync('compressed hello'));
    }
    res.writeHead(req.url === '/teapot' ? 418 : 200, {
      'Content-Type': 'application/json',
      'Set-Cookie': ['a=1', 'b=2'],
    });
    res.end(JSON.stringify({ method: req.method, headers: req.headers, body }));
  });
});

await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${upstream.address().port}`;
const publicBase = 'https://api.example.com';
// Use the same HTTP client as Vercel, Netlify and the standalone server.
const localFetch = (url, options) => nodeFetch(new URL(url.pathname + url.search, base), options);
const localHandler = (request) => handleProxy(request, {}, publicIPv4Dispatcher, localFetch);

const call = (payload, extraHeaders = {}, handler = localHandler) =>
  handler(new Request('http://localhost/api/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ ...payload, endpoint: payload.endpoint?.replace(base, publicBase) }),
  }));

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.log(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
}

function assertBrowserHeaders(headers) {
  assert.match(headers['user-agent'], /^Mozilla\/5\.0 .*Firefox\//);
  assert.equal(headers.accept, '*/*');
  assert.equal(headers['accept-language'], 'en-US,en;q=0.5');
  assert.equal(headers['sec-fetch-dest'], 'empty');
  assert.equal(headers['sec-fetch-mode'], 'cors');
  assert.equal(headers['sec-fetch-site'], undefined);
}

await test('outbound GET and POST include browser defaults', async () => {
  for (const method of ['GET', 'POST']) {
    const r = await call({ endpoint: `${base}/echo`, method });
    assertBrowserHeaders((await r.json()).headers);
  }
});

await test('header lists override browser defaults and missing values are filled in', async () => {
  const r = await call({
    endpoint: `${base}/echo`,
    headers: ['user-agent: CustomClient', 'Accept: application/json', 'Accept-Language: fr'],
  });
  const { headers } = await r.json();
  assert.equal(headers['user-agent'], 'CustomClient');
  assert.equal(headers.accept, 'application/json');
  assert.equal(headers['accept-language'], 'fr');
  assert.equal(headers['sec-fetch-dest'], 'empty');
  assert.equal(headers['sec-fetch-mode'], 'cors');
});

await test('mixed-case object headers survive the Node transport', async () => {
  const r = await call({
    endpoint: `${base}/echo`,
    headers: { 'sEc-Fetch-MoDe': 'same-origin', 'Sec-Fetch-Dest': 'image', ACCEPT: 'image/png' },
  });
  const { headers } = await r.json();
  assert.equal(headers['sec-fetch-mode'], 'same-origin');
  assert.equal(headers['sec-fetch-dest'], 'image');
  assert.equal(headers.accept, 'image/png');
  assert.equal(headers['accept-language'], 'en-US,en;q=0.5');
});

await test('Vercel rejects private destination before fetch', async () => {
  const r = await call({ endpoint: 'http://127.0.0.1/echo' }, {}, vercelPost);
  assert.equal(r.status, 403);
});

await test('missing endpoint -> 400', async () => {
  const r = await call({});
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: 'Endpoint is required' });
});

await test('non-http protocol rejected', async () => {
  const r = await call({ endpoint: 'file:///etc/passwd' });
  assert.equal(r.status, 400);
});

await test('POST string body + PHP-style headers', async () => {
  const r = await call({
    endpoint: `${base}/echo`,
    postParams: '{"x":1}',
    headers: ['Content-Type: application/json', 'X-Test: hello'],
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/json');
  const d = await r.json();
  assert.equal(d.method, 'POST');
  assert.equal(d.body, '{"x":1}');
  assert.equal(d.headers['x-test'], 'hello');
});

await test('object postParams -> multipart/form-data', async () => {
  const r = await call({ endpoint: `${base}/echo`, postParams: { name: 'abc', n: 5 } });
  const d = await r.json();
  assert.match(d.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.match(d.body, /name="name"\r\n\r\nabc/);
});

await test('object postParams + JSON Content-Type -> JSON body', async () => {
  const postParams = { list: ['A'], n: 1, flag: true };
  const r = await call({ endpoint: `${base}/echo`, postParams, headers: ['content-type: application/json'] });
  const d = await r.json();
  assert.equal(d.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(d.body), postParams);
});

await test('custom method + object headers', async () => {
  const r = await call({ endpoint: `${base}/echo`, method: 'put', headers: { 'X-A': 'b' }, postParams: 'z' });
  const d = await r.json();
  assert.equal(d.method, 'PUT');
  assert.equal(d.headers['x-a'], 'b');
});

await test("caller's own User-Agent is kept", async () => {
  const d = await (await call({ endpoint: `${base}/echo`, method: 'GET', headers: ['User-Agent: MyApp/1.0'] })).json();
  assert.equal(d.headers['user-agent'], 'MyApp/1.0');
});

await test('DEFAULT_USER_AGENT env overrides the default', async () => {
  process.env.DEFAULT_USER_AGENT = 'EnvAgent/2.0';
  try {
    const d = await (await call({ endpoint: `${base}/echo`, method: 'GET' })).json();
    assert.equal(d.headers['user-agent'], 'EnvAgent/2.0');
  } finally {
    delete process.env.DEFAULT_USER_AGENT;
  }
});

await test('GET drops body', async () => {
  const r = await call({ endpoint: `${base}/echo`, method: 'GET', postParams: 'ignored' });
  const d = await r.json();
  assert.equal(d.method, 'GET');
  assert.equal(d.body, '');
});

await test('upstream status passed through', async () => {
  const r = await call({ endpoint: `${base}/teapot`, method: 'GET' });
  assert.equal(r.status, 418);
});

await test('redirect not followed', async () => {
  const r = await call({ endpoint: `${base}/redirect`, method: 'GET' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://example.com/next');
});

await test('gzip decoded', async () => {
  const r = await call({ endpoint: `${base}/gzip`, method: 'GET' });
  assert.equal(await r.text(), 'compressed hello');
});

await test('hreturn -> raw headers + body as octet-stream', async () => {
  const r = await call({ endpoint: `${base}/echo`, method: 'GET', hreturn: true });
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  const t = await r.text();
  assert.match(t, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(t, /set-cookie: a=1\r\nset-cookie: b=2/);
  assert.match(t, /\r\n\r\n\{"method":"GET"/);
});

await test('unreachable host -> 502', async () => {
  const r = await call({ endpoint: `${base}/echo` }, {}, (request) =>
    handleProxy(request, {}, undefined, () => { throw new Error('unreachable'); }));
  assert.equal(r.status, 502);
  assert.ok((await r.json()).error);
});

await test('private, local, and alternate-IP destinations are blocked', async () => {
  for (const endpoint of [
    'http://127.0.0.1/', 'http://0x7f000001/', 'http://10.0.0.1/',
    'http://[::1]/', 'http://localhost/', 'http://service.internal/',
  ]) {
    assert.equal((await call({ endpoint })).status, 403, endpoint);
  }
  assert.equal(isPublicIPv4('8.8.8.8'), true);
  assert.equal(isPublicIPv4('169.254.169.254'), false);
  assert.equal(isPublicIPv4('172.16.0.1'), false);
});

await test('Node dispatcher rejects private DNS answers at connection time', async () => {
  const originalLookup = dns.lookup;
  dns.lookup = (_host, _options, callback) => callback(null, '127.0.0.1', 4);
  try {
    await assert.rejects(nodeFetch('http://rebind.example/', {
      dispatcher: publicIPv4Dispatcher,
      signal: AbortSignal.timeout(1000),
    }), /fetch failed/);
  } finally {
    dns.lookup = originalLookup;
  }
});

await test('destination allowlist matches exact hosts or subdomains', async () => {
  process.env.PROXY_ALLOWED_HOSTS = 'api.example.com,*.allowed.example';
  try {
    assert.equal((await call({ endpoint: `${base}/echo` })).status, 200);
    assert.equal((await call({ endpoint: 'https://evil.example.com/' })).status, 403);
  } finally {
    delete process.env.PROXY_ALLOWED_HOSTS;
  }
});

await test('PROXY_SECRET enforced', async () => {
  process.env.PROXY_SECRET = 's3cret';
  try {
    assert.equal((await call({ endpoint: `${base}/echo` })).status, 401);
    assert.equal((await call({ endpoint: `${base}/echo` }, { 'x-proxy-key': 's3cret' })).status, 200);
  } finally {
    delete process.env.PROXY_SECRET;
  }
});

await test('OPTIONS preflight', async () => {
  const r = await handleProxy(new Request('http://localhost/api/proxy', { method: 'OPTIONS' }));
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
});

await test('Worker routes health and proxy methods', async () => {
  const env = { CORS_ORIGIN: 'https://app.example.com' };
  const health = await worker.fetch(new Request('https://cloud.thinklabs.pro/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await worker.fetch(new Request('https://cloud.thinklabs.pro/nope'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://cloud.thinklabs.pro/api/proxy'), env)).status, 405);
  const preflight = await worker.fetch(new Request('https://cloud.thinklabs.pro/api/proxy', { method: 'OPTIONS' }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), env.CORS_ORIGIN);
});

await test('Worker accepts POST without a proxy key', async () => {
  const request = () => new Request('https://cloud.thinklabs.pro/api/proxy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const response = await worker.fetch(request(), { PROXY_SECRET: 'old-binding' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Endpoint is required' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, { headers }) => Response.json(Object.fromEntries(headers));
  try {
    const publicRequest = new Request('https://cloud.thinklabs.pro/api/proxy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://api.example.com/', method: 'GET' }),
    });
    const result = await worker.fetch(publicRequest, { PROXY_SECRET: 'old-binding' });
    assert.equal(result.status, 200);
    assertBrowserHeaders(await result.json());
    const custom = await call({
      endpoint: publicBase,
      headers: { 'Accept-Language': 'es', 'sec-fetch-mode': 'same-origin' },
    }, {}, (req) => worker.fetch(req, { DEFAULT_USER_AGENT: 'WorkerAgent/1.0' }));
    const headers = await custom.json();
    assert.equal(headers['user-agent'], 'WorkerAgent/1.0');
    assert.equal(headers['accept-language'], 'es');
    assert.equal(headers['sec-fetch-mode'], 'same-origin');
    assert.equal(headers['sec-fetch-dest'], 'empty');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

upstream.close();
console.log(`\n${passed} passed`);
