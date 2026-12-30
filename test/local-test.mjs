// Local test: starts a small upstream server and calls handleProxy directly.
// Run with: npm test
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { POST as vercelPost } from '../api/proxy.mjs';
import { handleProxy } from '../lib/proxy.mjs';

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

const call = (payload, extraHeaders = {}, handler = handleProxy) =>
  handler(new Request('http://localhost/api/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(payload),
  }));

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { console.log(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
}

await test('Vercel sends browser fetch headers by default', async () => {
  const r = await call({ endpoint: `${base}/echo`, method: 'GET' }, {}, vercelPost);
  const { headers } = await r.json();
  assert.match(headers['user-agent'], /^Mozilla\/5\.0 .*Firefox\//);
  assert.equal(headers.accept, '*/*');
  assert.equal(headers['accept-language'], 'en-US,en;q=0.5');
  assert.equal(headers['sec-fetch-dest'], 'empty');
  assert.equal(headers['sec-fetch-mode'], 'cors');
  assert.equal(headers['sec-fetch-site'], undefined);
});

await test('Vercel preserves caller headers over browser defaults', async () => {
  const r = await call({
    endpoint: `${base}/echo`,
    headers: ['user-agent: CustomClient', 'Accept: application/json', 'Accept-Language: fr'],
  }, {}, vercelPost);
  const { headers } = await r.json();
  assert.equal(headers['user-agent'], 'CustomClient');
  assert.equal(headers.accept, 'application/json');
  assert.equal(headers['accept-language'], 'fr');
});

await test('Vercel resolves localhost to the IPv4-only upstream', async () => {
  const endpoint = `${base.replace('127.0.0.1', 'localhost')}/echo`;
  const r = await call({ endpoint, method: 'GET' }, {}, vercelPost);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).method, 'GET');
});

await test('Vercel uses fetch compatible with its IPv4 dispatcher', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('global fetch should not be used'); };
  try {
    const r = await call({ endpoint: `${base}/echo`, method: 'GET' }, {}, vercelPost);
    assert.equal(r.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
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

await test('default User-Agent added when caller sets none', async () => {
  const d = await (await call({ endpoint: `${base}/echo`, method: 'GET' })).json();
  assert.match(d.headers['user-agent'], /^Mozilla\/5\.0 .*Chrome\//);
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
  const r = await call({ endpoint: 'http://127.0.0.1:1/' });
  assert.equal(r.status, 502);
  assert.ok((await r.json()).error);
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

upstream.close();
console.log(`\n${passed} passed`);
