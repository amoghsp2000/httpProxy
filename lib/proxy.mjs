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
//
// Optional environment variables:
//   PROXY_SECRET  if set, callers must send header "x-proxy-key: <PROXY_SECRET>"
//   CORS_ORIGIN   value for Access-Control-Allow-Origin (default "*"); set to "" to disable CORS
//   DEFAULT_USER_AGENT  User-Agent sent when the caller's headers don't set one
//                       (default: Firefox on Windows)
//   PROXY_ALLOWED_HOSTS  comma-separated exact hosts or *.domain patterns
//
// Anti-bot note: the header defaults below (Client Hints, Sec-Fetch-*, Accept-Encoding,
// Priority) make outgoing requests look like a real Chrome fetch. However, header
// changes alone CANNOT defeat TLS (JA3/JA4) or HTTP/2 SETTINGS fingerprinting.
// - On Node.js, pair this with a browser-impersonating fetch library (e.g. wreq-js)
//   passed via the `outboundFetch` argument so the TLS handshake also matches.
// - On Cloudflare Workers, the TLS fingerprint is controlled by the platform and
//   cannot be changed from user code.

const TIMEOUT_MS = 120_000; // CURLOPT_TIMEOUT 120 (the platform's own limit may be lower)

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';

// ---------------------------------------------------------------------------
// Anti-bot: coherent browser fingerprint generator
// ---------------------------------------------------------------------------

// Chrome major versions we can emulate. Update as new versions ship.
const CHROME_VERSIONS = [131, 132, 133, 134, 135];

// Platforms with matching UA platform tokens and sec-ch-ua-platform values.
const PLATFORMS = [
  {
    name: 'Windows',
    secChUaPlatform: '"Windows"',
    uaPlatform: 'Windows NT 10.0; Win64; x64',
    arch: '"x86"',
    bitness: '"64"',
    platformVersion: '"15.0.0"',
  },
  {
    name: 'macOS',
    secChUaPlatform: '"macOS"',
    uaPlatform: 'Macintosh; Intel Mac OS X 10_15_7',
    arch: '""',
    bitness: '""',
    platformVersion: '"14.5.0"',
  },
  {
    name: 'Linux',
    secChUaPlatform: '"Linux"',
    uaPlatform: 'X11; Linux x86_64',
    arch: '""',
    bitness: '""',
    platformVersion: '""',
  },
];

const ACCEPT_LANGUAGES = [
  'en-US,en;q=0.9',
  'en-US,en;q=0.8',
  'en-GB,en;q=0.9',
  'en;q=0.9',
];

function randomChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Generate a coherent set of Chrome browser headers for a given version+platform.
 * User-Agent, sec-ch-ua, and sec-ch-ua-full-version-list are all derived from
 * the same version, so they never contradict each other.
 */
export function getBrowserHeaders(version = 131, platform = PLATFORMS[0]) {
  const major = version;
  const fullVersion = `${major}.0.0.0`;
  const ua = `Mozilla/5.0 (${platform.uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVersion} Safari/537.36`;

  return {
    'User-Agent': ua,
    'sec-ch-ua': `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': platform.secChUaPlatform,
    'sec-ch-ua-full-version-list': `"Google Chrome";v="${fullVersion}", "Chromium";v="${fullVersion}", "Not_A Brand";v="24.0.0.0"`,
    'sec-ch-ua-arch': platform.arch,
    'sec-ch-ua-bitness': platform.bitness,
    'sec-ch-ua-model': '""',
    'sec-ch-ua-platform-version': platform.platformVersion,
    'Accept': '*/*',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': randomChoice(ACCEPT_LANGUAGES),
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Priority': 'u=1, i',
    'DNT': '1',
  };
}

/**
 * Pick a random Chrome version + platform and return the coherent header set.
 * Helps avoid static fingerprint patterns across requests.
 */
export function randomizeBrowserHeaders() {
  const version = randomChoice(CHROME_VERSIONS);
  const platform = randomChoice(PLATFORMS);
  return getBrowserHeaders(version, platform);
}

// ---------------------------------------------------------------------------
// Existing helpers (unchanged)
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
  for (const [name, value] of Object.entries(defaults)) {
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

export async function handleProxy(request, defaultHeaders = {}, dispatcher, outboundFetch = fetch, env = globalThis.process?.env ?? {}) {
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

  if (!endpoint) {
    return json(400, { error: 'Endpoint is required' }, env);
  }

  // CURLOPT_PROTOCOLS => HTTP | HTTPS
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

  const headers = buildHeaders(input.headers ?? []);

  // 1. Caller-supplied headers win.
  // 2. Platform default headers (if any) fill remaining gaps.
  // 3. Anti-bot browser fingerprint fills whatever is still missing.
  setMissingHeaders(headers, defaultHeaders);
  setMissingHeaders(headers, randomizeBrowserHeaders());

  // Final User-Agent fallback (only reached if the caller disabled fingerprinting
  // by pre-setting every header above — which is fine, we respect their choice).
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', env.DEFAULT_USER_AGENT || DEFAULT_USER_AGENT);
  }

  // fetch cannot send a body with GET or HEAD, so it is dropped for those methods
  const body = method === 'GET' || method === 'HEAD' ? undefined : buildBody(postParams, headers);

  let res;
  try {
    res = await outboundFetch(url, {
      ...(dispatcher ? { dispatcher } : {}),
      method,
      headers,
      body,
      redirect: 'manual', // CURLOPT_FOLLOWLOCATION => false
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const cause = err?.cause?.message || err?.cause?.code;
    const message = err?.name === 'TimeoutError'
      ? `Operation timed out after ${TIMEOUT_MS} milliseconds`
      : cause ? `${err.message}: ${cause}` : String(err?.message || err);
    return json(502, { error: message }, env);
  }

  // fetch already decompressed gzip/br/deflate (CURLOPT_ENCODING => ''), like cURL does
  if (hreturn) {
    // Raw mode always carries the headers as a body, so 204/205/304 are reported as 200
    const status = [204, 205, 304].includes(res.status) ? 200 : res.status;
    return new Response(await rawWithHeaders(res), {
      status,
      headers: { 'Content-Type': 'application/octet-stream', ...corsHeaders(env) },
    });
  }

  const outHeaders = { ...corsHeaders(env) };
  const contentType = res.headers.get('content-type');
  if (contentType) outHeaders['Content-Type'] = contentType;
  // Pass redirect targets through, since redirects are not followed
  const location = res.headers.get('location');
  if (location) outHeaders['Location'] = location;

  // A Response with status 204/205/304 may not carry a body
  const nullBody = [204, 205, 304].includes(res.status);
  return new Response(nullBody ? null : await res.arrayBuffer(), { status: res.status, headers: outHeaders });
}