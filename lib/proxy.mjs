// Shared proxy logic: a JavaScript port of the PHP curl_request() proxy.
// Works on any runtime with Web-standard Request/Response/fetch (Node 18+),
// which is what both Vercel and Netlify Functions use.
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
//                       (default: the Chrome on Windows string below)

const TIMEOUT_MS = 120_000; // CURLOPT_TIMEOUT 120 (the platform's own limit may be lower)

// Without this, fetch sends "User-Agent: node", which some APIs reject
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

function corsHeaders() {
  const origin = process.env.CORS_ORIGIN ?? '*';
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-proxy-key',
    'Access-Control-Expose-Headers': '*',
  };
}

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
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

export async function handleProxy(request, defaultHeaders = {}, dispatcher, outboundFetch = fetch) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'POST') {
    return json(405, { error: 'Use POST with a JSON body' });
  }

  const secret = process.env.PROXY_SECRET;
  if (secret && request.headers.get('x-proxy-key') !== secret) {
    return json(401, { error: 'Unauthorized' });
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
    return json(400, { error: 'Endpoint is required' });
  }

  // CURLOPT_PROTOCOLS => HTTP | HTTPS
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return json(400, { error: 'Invalid endpoint URL' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return json(400, { error: 'Only http and https endpoints are allowed' });
  }

  const headers = buildHeaders(input.headers ?? []);
  for (const [name, value] of Object.entries(defaultHeaders)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  if (!headers.has('user-agent')) {
    headers.set('user-agent', process.env.DEFAULT_USER_AGENT || DEFAULT_USER_AGENT);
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
    return json(502, { error: message });
  }

  // fetch already decompressed gzip/br/deflate (CURLOPT_ENCODING => ''), like cURL does
  if (hreturn) {
    // Raw mode always carries the headers as a body, so 204/205/304 are reported as 200
    const status = [204, 205, 304].includes(res.status) ? 200 : res.status;
    return new Response(await rawWithHeaders(res), {
      status,
      headers: { 'Content-Type': 'application/octet-stream', ...corsHeaders() },
    });
  }

  const outHeaders = { ...corsHeaders() };
  const contentType = res.headers.get('content-type');
  if (contentType) outHeaders['Content-Type'] = contentType;
  // Pass redirect targets through, since redirects are not followed
  const location = res.headers.get('location');
  if (location) outHeaders['Location'] = location;

  // A Response with status 204/205/304 may not carry a body
  const nullBody = [204, 205, 304].includes(res.status);
  return new Response(nullBody ? null : await res.arrayBuffer(), { status: res.status, headers: outHeaders });
}
