// Shared proxy logic: a JavaScript port of the PHP curl_request() proxy.
// Works on any runtime with Web-standard Request/Response/fetch, including
// Cloudflare Workers and Node-based Vercel and Netlify Functions.
//
// Request body (JSON), same fields as the PHP version:
//   endpoint   (string, required)  URL to call (http/https only)
//   postParams (string | object)   string -> sent as raw body
//                                  object -> sent as JSON if headers has a JSON Content-Type,
//                                  otherwise as multipart/form-data (like PHP cURL with an array)
//   headers    (array | object)    ["Name: value", ...] like PHP, or { "Name": "value" }
//   method     (string)            default "POST"
//   hreturn    (bool)              true -> return raw status line + headers + body as octet-stream
//   akamaiCookies (object)         optional { _abck: "...", bm_sz: "...", ... } to replay
//
// Optional environment variables:
//   PROXY_SECRET  if set, callers must send header "x-proxy-key: <PROXY_SECRET>"
//   CORS_ORIGIN   value for Access-Control-Allow-Origin (default "*"); set to "" to disable CORS
//   DEFAULT_USER_AGENT  User-Agent sent when the caller's headers don't set one
//   PROXY_ALLOWED_HOSTS  comma-separated exact hosts or *.domain patterns
//
// ---------------------------------------------------------------------------
// Akamai Bot Manager notes (read before deploying):
//
// Akamai is a scoring pipeline, not a single check. It combines:
//   1. TLS fingerprint (JA3/JA4) — cipher suites, extensions, key shares, ALPN
//   2. HTTP/2 fingerprint — SETTINGS frame + pseudo-header order
//   3. Header integrity — exact set, order, casing, and cross-header coherence
//      (UA <-> sec-ch-ua <-> sec-fetch-* <-> Accept-Language)
//   4. IP reputation (datacenter vs residential)
//   5. `_abck` sensor cookie — trust marker (~0~ trusted, ~-1~ untrusted),
//      accompanied by `ak_bmsc`, `bm_sz`, `bm_s` depending on deployment
//
// This module fixes layers 3 and partially 5 (cookie jar passthrough).
// It CANNOT fix layer 1/2 by itself. On Node.js, pass a browser-impersonating
// fetch (e.g. @trishchuk/fetch or wreq-js) as the `outboundFetch` argument so
// the TLS ClientHello and HTTP/2 SETTINGS match the declared UA.
// On Cloudflare Workers, the TLS fingerprint is fixed by the platform.
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 120_000; // CURLOPT_TIMEOUT 120 (the platform's own limit may be lower)

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';

// ---------------------------------------------------------------------------
// Akamai cookie jar helpers
// ---------------------------------------------------------------------------

const AKAMAI_COOKIE_NAMES = [
  '_abck', 'ak_bmsc', 'bm_sz', 'bm_s', 'bm_sv', 'akavpau_ppsd', 's_cc', 's_sq',
];

/**
 * Extract Akamai-relevant cookies from a Response's Set-Cookie headers.
 * Returns a plain { name: value } object.
 */
export function extractAkamaiCookies(res) {
  const jar = {};
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);

  for (const line of setCookies) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (AKAMAI_COOKIE_NAMES.includes(name)) {
      jar[name] = value;
    }
  }
  return jar;
}

/**
 * Merge two cookie jars; `incoming` wins on name collision.
 */
export function mergeCookieJars(base, incoming) {
  return { ...base, ...incoming };
}

/**
 * Serialize a { name: value } jar into a Cookie header value.
 */
export function cookieJarToHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/**
 * Parse an existing Cookie header string into a { name: value } object.
 */
function parseCookieHeader(header) {
  const jar = {};
  if (!header) return jar;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) jar[name] = value;
  }
  return jar;
}

// ---------------------------------------------------------------------------
// Akamai-aware browser fingerprint generator (Chrome profiles, exact order)
// ---------------------------------------------------------------------------

// Each profile is a FULL, coherent Chrome build. Akamai checks not just
// presence but ORDER and cross-header coherence.
const CHROME_PROFILES = [
  {
    version: 131,
    platform: 'Windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaFullVersionList: '"Google Chrome";v="131.0.0.0", "Chromium";v="131.0.0.0", "Not_A Brand";v="24.0.0.0"',
    secChUaPlatform: '"Windows"',
    secChUaArch: '"x86"',
    secChUaBitness: '"64"',
    secChUaPlatformVersion: '"15.0.0"',
  },
  {
    version: 134,
    platform: 'macOS',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    secChUa: '"Google Chrome";v="134", "Chromium";v="134", "Not_A Brand";v="24"',
    secChUaFullVersionList: '"Google Chrome";v="134.0.0.0", "Chromium";v="134.0.0.0", "Not_A Brand";v="24.0.0.0"',
    secChUaPlatform: '"macOS"',
    secChUaArch: '""',
    secChUaBitness: '""',
    secChUaPlatformVersion: '"14.5.0"',
  },
  {
    version: 135,
    platform: 'Windows',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    secChUa: '"Google Chrome";v="135", "Chromium";v="135", "Not_A Brand";v="24"',
    secChUaFullVersionList: '"Google Chrome";v="135.0.0.0", "Chromium";v="135.0.0.0", "Not_A Brand";v="24.0.0.0"',
    secChUaPlatform: '"Windows"',
    secChUaArch: '"x86"',
    secChUaBitness: '"64"',
    secChUaPlatformVersion: '"15.0.0"',
  },
];

const ACCEPT_LANGUAGES = ['en-US,en;q=0.9', 'en-GB,en;q=0.9', 'en;q=0.9'];

function randomChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Return an ORDERED array of [name, value] pairs matching a real Chrome fetch.
 * Order matters: Akamai compares the emitted header sequence against known
 * browser profiles. Use this with `new Headers(orderedPairs)` or pass the
 * pairs directly where the runtime preserves order.
 */
export function getOrderedBrowserHeaders(profile = randomChoice(CHROME_PROFILES)) {
  const langs = randomChoice(ACCEPT_LANGUAGES);
  return [
    ['User-Agent', profile.ua],
    ['Accept', 'application/json, text/plain, */*'],
    ['Accept-Language', langs],
    ['Accept-Encoding', 'gzip, deflate, br, zstd'],
    ['sec-ch-ua', profile.secChUa],
    ['sec-ch-ua-mobile', '?0'],
    ['sec-ch-ua-platform', profile.secChUaPlatform],
    ['sec-ch-ua-full-version-list', profile.secChUaFullVersionList],
    ['sec-ch-ua-arch', profile.secChUaArch],
    ['sec-ch-ua-bitness', profile.secChUaBitness],
    ['sec-ch-ua-model', '""'],
    ['sec-ch-ua-platform-version', profile.secChUaPlatformVersion],
    ['Sec-Fetch-Site', 'same-origin'],
    ['Sec-Fetch-Mode', 'cors'],
    ['Sec-Fetch-Dest', 'empty'],
    ['Priority', 'u=1, i'],
    ['DNT', '1'],
  ];
}

/**
 * Randomize the Chrome profile and Accept-Language, returning an ordered pair list.
 */
export function randomizeOrderedBrowserHeaders() {
  return getOrderedBrowserHeaders(randomChoice(CHROME_PROFILES));
}

// ---------------------------------------------------------------------------
// Existing helpers
// ---------------------------------------------------------------------------

function corsHeaders(env) {
  const origin = env.CORS_ORIGIN ?? '*';
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-proxy-key',
    'Access-Control-Expose-Headers': '*',
  };
}

function json(status, data, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env) },
  });
}

// Only public IPv4 addresses may be used by the Node DNS dispatcher. Workers
// independently reject private DNS answers at the edge.
export function isPublicIPv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b, c] = parts.map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || (b === 168))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

function allowedDestination(url, env) {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // URL canonicalizes alternate IPv4 spellings, so these checks also cover
  // numeric, hex and octal forms of localhost and private IPv4 addresses.
  if (host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|test|invalid|lan|onion)$/.test(host) || host.endsWith('.home.arpa')) return false;
  const allowed = env.PROXY_ALLOWED_HOSTS;
  if (!allowed) return true;
  return allowed.split(',').map((entry) => entry.trim().toLowerCase()).some((entry) =>
    entry === host || (entry.startsWith('*.') && host.endsWith(entry.slice(1)) && host !== entry.slice(2)));
}

// PHP-style ["Name: value"] list or a plain object -> Headers
function buildHeaders(input) {
  const headers = new Headers();
  if (Array.isArray(input)) {
    for (const line of input) {
      if (typeof line !== 'string') continue;
      const i = line.indexOf(':');
      if (i <= 0) continue;
      const value = line.slice(i + 1).trim();
      // cURL drops a header given as "Name:" with no value; do the same
      if (value !== '') headers.append(line.slice(0, i).trim(), value);
    }
  } else if (input && typeof input === 'object') {
    for (const [name, value] of Object.entries(input)) {
      if (value !== null && value !== undefined) headers.append(name, String(value));
    }
  }
  return headers;
}

function setMissingHeaders(headers, defaults) {
  // defaults can be an object OR an ordered array of [name, value]
  const entries = Array.isArray(defaults) ? defaults : Object.entries(defaults);
  for (const [name, value] of entries) {
    if (!headers.has(name)) headers.set(name, value);
  }
}

// Mirrors CURLOPT_POSTFIELDS: string -> raw body, array/object -> multipart/form-data.
// Unlike cURL, an object is sent as JSON when the caller set a JSON Content-Type.
function buildBody(postParams, headers) {
  if (postParams === null || postParams === undefined) return undefined;
  if (typeof postParams === 'string') return postParams;
  if (typeof postParams === 'object') {
    if (/^application\/([\w.-]+\+)?json\b/i.test(headers.get('content-type') ?? '')) {
      return JSON.stringify(postParams);
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(postParams)) {
      form.append(key, typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));
    }
    // Let fetch set the multipart boundary; a caller-supplied Content-Type would break it
    headers.delete('content-type');
    return form;
  }
  return String(postParams);
}

function statusLine(res) {
  return `HTTP/1.1 ${res.status}${res.statusText ? ' ' + res.statusText : ''}`;
}

// Rebuild what cURL returns with CURLOPT_HEADER: status line, headers, blank line, body
async function rawWithHeaders(res) {
  const lines = [statusLine(res)];
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const [name, value] of res.headers) {
    if (name === 'set-cookie') continue;
    lines.push(`${name}: ${value}`);
  }
  for (const c of setCookies) lines.push(`set-cookie: ${c}`);
  const head = new TextEncoder().encode(lines.join('\r\n') + '\r\n\r\n');
  const body = new Uint8Array(await res.arrayBuffer());
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export async function handleProxy(
  request,
  defaultHeaders = {},
  dispatcher,
  outboundFetch = fetch,
  env = globalThis.process?.env ?? {}
) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
  }
  if (request.method !== 'POST') {
    return json(405, { error: 'Use POST with a JSON body' }, env);
  }

  const secret = env.PROXY_SECRET;
  if (secret && request.headers.get('x-proxy-key') !== secret) {
    return json(401, { error: 'Unauthorized' }, env);
  }

  let input;
  try {
    input = await request.json();
  } catch {
    input = null;
  }
  input = input && typeof input === 'object' ? input : {};

  const endpoint = input.endpoint ?? '';
  const postParams = input.postParams ?? null;
  const method = String(input.method ?? 'POST').toUpperCase();
  const hreturn = Boolean(input.hreturn ?? false);
  const akamaiCookies = input.akamaiCookies ?? null;

  if (!endpoint) return json(400, { error: 'Endpoint is required' }, env);

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return json(400, { error: 'Invalid endpoint URL' }, env);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return json(400, { error: 'Only http and https endpoints are allowed' }, env);
  }
  if (!allowedDestination(url, env)) {
    return json(403, { error: 'Destination is not allowed' }, env);
  }

  // ---- Header assembly (order preserved where the caller supplied it) ----
  const headers = buildHeaders(input.headers ?? []);

  // 1. Caller headers win.
  // 2. Platform defaults fill gaps.
  // 3. Akamai-coherent Chrome profile fills whatever is still missing.
  setMissingHeaders(headers, defaultHeaders);
  setMissingHeaders(headers, randomizeOrderedBrowserHeaders());

  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', env.DEFAULT_USER_AGENT || DEFAULT_USER_AGENT);
  }

  // ---- Cookie jar passthrough (Akamai _abck / bm_sz / ak_bmsc) ----
  if (akamaiCookies && typeof akamaiCookies === 'object') {
    const existing = parseCookieHeader(headers.get('cookie') || '');
    const merged = mergeCookieJars(existing, akamaiCookies);
    headers.set('Cookie', cookieJarToHeader(merged));
  }

  // fetch cannot send a body with GET or HEAD
  const body = method === 'GET' || method === 'HEAD' ? undefined : buildBody(postParams, headers);

  let res;
  try {
    res = await outboundFetch(url, {
      ...(dispatcher ? { dispatcher } : {}),
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const cause = err?.cause?.message || err?.cause?.code;
    const message = err?.name === 'TimeoutError'
      ? `Operation timed out after ${TIMEOUT_MS} milliseconds`
      : cause ? `${err.message}: ${cause}` : String(err?.message || err);
    return json(502, { error: message }, env);
  }

  // ---- Capture Akamai cookies from the response for the caller ----
  const responseAkamaiCookies = extractAkamaiCookies(res);

  if (hreturn) {
    const status = [204, 205, 304].includes(res.status) ? 200 : res.status;
    const responseHeaders = {
      'Content-Type': 'application/octet-stream',
      ...corsHeaders(env),
    };
    if (Object.keys(responseAkamaiCookies).length) {
      responseHeaders['X-Akamai-Cookies'] = JSON.stringify(responseAkamaiCookies);
    }
    return new Response(await rawWithHeaders(res), {
      status,
      headers: responseHeaders,
    });
  }

  const outHeaders = { ...corsHeaders(env) };
  const contentType = res.headers.get('content-type');
  if (contentType) outHeaders['Content-Type'] = contentType;
  const location = res.headers.get('location');
  if (location) outHeaders['Location'] = location;

  // Surface the Akamai cookie jar so the caller can replay it on the next hop.
  if (Object.keys(responseAkamaiCookies).length) {
    outHeaders['X-Akamai-Cookies'] = JSON.stringify(responseAkamaiCookies);
  }

  const nullBody = [204, 205, 304].includes(res.status);
  return new Response(nullBody ? null : await res.arrayBuffer(), {
    status: res.status,
    headers: outHeaders,
  });
}