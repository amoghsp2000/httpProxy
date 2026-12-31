# HTTP Proxy (Cloudflare Workers / Vercel / Netlify)

A serverless JavaScript port of the PHP `curl_request()` proxy. It takes the same JSON input and returns the same kind of output. It deploys on **Cloudflare Workers**, **Vercel**, or **Netlify**. Run `npm install` for local use.

Vercel, Netlify, Cloudflare Workers and the standalone Node.js server use the same outbound defaults. The proxy fills in missing `User-Agent` (Firefox on Windows), `Accept` (`*/*`), `Accept-Language` (`en-US,en;q=0.5`), `Sec-Fetch-Dest` (`empty`) and `Sec-Fetch-Mode` (`cors`) headers. Values in the JSON `headers` field take precedence regardless of capitalization. Upstream services can still enforce authentication, access policies and rate limits.

Node.js deployments resolve hostnames to IPv4, equivalent to PHP cURL's `CURLOPT_IPRESOLVE => CURL_IPRESOLVE_V4`.

On all three platforms the URL is `https://<your-site>/api/proxy`.

## Request

`POST /api/proxy` with a JSON body:

| Field        | Type              | Default  | Meaning |
|--------------|-------------------|----------|---------|
| `endpoint`   | string (required) |          | URL to call (http/https only) |
| `postParams` | string or object  | `null`   | A string is sent as the raw body. An object is sent as JSON if `headers` sets a JSON `Content-Type`; otherwise as `multipart/form-data`, as PHP cURL does with an array. |
| `headers`    | array or object   | `[]`     | `["Name: value", ...]` as in PHP, or `{ "Name": "value" }` |
| `method`     | string            | `"POST"` | Any HTTP method |
| `hreturn`    | bool              | `false`  | `true` returns the status line, headers and body together as `application/octet-stream` |

The response has the upstream status code and `Content-Type`. Redirects are not followed: the 3xx status and `Location` header are passed back. If the upstream can't be reached, the response is `502 {"error": "..."}`.

```bash
curl -X POST https://<your-site>/api/proxy \
  -H "Content-Type: application/json" \
  -d '{
    "endpoint": "https://httpbin.org/post",
    "method": "POST",
    "headers": ["Content-Type: application/json", "Authorization: Bearer abc"],
    "postParams": "{\"hello\":\"world\"}"
  }'
```

```js
const res = await fetch('https://<your-site>/api/proxy', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ endpoint: 'https://api.example.com/data', method: 'GET' }),
});
```

## Paytm dashboard requests

The proxy forwards Paytm's response; it cannot turn a dashboard login into a merchant API credential. In particular, `https://dashboard.paytm.com/api/v4/order/list` currently returns Paytm's `403 Access Denied` response (`Server: AkamaiGHost`) when called from a server, both directly and through this proxy. Changing the proxy's headers or Vercel region by itself does not grant access to that private dashboard endpoint. `https://accounts.paytm.com/login/validate/otp` belongs to the interactive login flow; a GET request to it returns `404 API not found`, and this proxy does not manage a browser login session.

For your own merchant transactions, use Paytm's documented, signed server APIs with your merchant MID and API key. Paytm's [Transaction Status API](https://www.paytmpayments.com/docs/jscheckout-verify-payment/) checks a known order ID. Its [VAN Order List API](https://www.paytmpayments.com/docs/api/order-list-api/) describes listing eligible virtual account orders by date range. Obtain API details from your merchant dashboard's Developer Settings, if your account has access. The proxy can forward a correctly signed request to those endpoints, but it cannot create a valid signature without your merchant credentials. Keep the API key on your server; do not send it to this proxy or commit it to the repository.

If your account only has dashboard login, use Paytm's dashboard export or request API access from Paytm. An OTP or dashboard session cookie is not a substitute for a merchant API key.

## Securing it (recommended)

The Cloudflare Worker accepts requests without a proxy key. Vercel and Netlify retain their existing optional `PROXY_SECRET` authentication. Configure the following settings as runtime environment variables or Worker bindings when needed:

- `PROXY_SECRET` (Vercel and Netlify only): when set, callers must include `x-proxy-key: <PROXY_SECRET>`; requests without it get 401. The Cloudflare Worker ignores this binding, including one left from an earlier deployment.
- `CORS_ORIGIN` (optional): the value of `Access-Control-Allow-Origin`. The default is `*`. Set it to your site's origin to restrict browser calls, or to an empty value to turn off CORS.
- `DEFAULT_USER_AGENT` (optional) overrides the default user agent when the caller omits `User-Agent` from `headers`.
- `PROXY_ALLOWED_HOSTS` (optional): comma-separated exact hostnames or `*.example.com` subdomain patterns. When set, other destinations return 403. Do not include URL schemes or ports.

The proxy only accepts HTTP and HTTPS destinations, rejects IP literals and local names, and never follows redirects. Node deployments also reject non-public IPv4 DNS answers when the outbound socket connects. Cloudflare Workers [block private and internal DNS targets at the edge](https://developers.cloudflare.com/workers/runtime-apis/fetch/). CORS controls browser access and does not authenticate callers.

## Deploy to Cloudflare Workers

1. In `wrangler.toml`, set `name` to the **exact name of the Worker already attached to `cloud.thinklabs.pro`**. Deploying a different name creates another Worker and does not update the existing domain. The `main` entry points to `worker.mjs`; the Worker handles `/api/proxy` and `GET /health` itself. Leave the existing custom domain attached to that Worker.
2. No proxy secret is needed. If a `PROXY_SECRET` binding exists from an earlier deployment, remove it from the Worker's **Settings → Variables and Secrets**. Set `PROXY_ALLOWED_HOSTS` and `CORS_ORIGIN` there if needed.
3. For Cloudflare Workers Builds connected to this repository, use **Root directory:** `/` (repository root), **Build command:** blank, **Deploy command:** `npx wrangler deploy`. Dependency installation is automatic. The Cloudflare project must be a **Worker**, not a Pages static site with `public` as its output directory. For a manual deploy, run `npm install` then `npx wrangler deploy` from the repository root.
4. Check `GET https://cloud.thinklabs.pro/health` for `{"status":"ok"}`. `GET /api/proxy` returns 405; send the documented JSON as `POST /api/proxy` without a proxy key.

For local testing, run `npm run worker:dev`; `npm run worker:check` bundles the Worker without deploying. The local script disables Wrangler's automatic `.env` loading so unrelated project credentials are not injected into the Worker.

Redeploy after you change environment variables.

## Deploy to Vercel

1. Push this folder to a GitHub repo, then on vercel.com choose **Add New → Project**, import the repo, and click **Deploy** with no build settings.
   Or use the CLI from this folder: `npx vercel` (and `npx vercel --prod` for production).
2. Add `PROXY_SECRET` under **Settings → Environment Variables**, then redeploy.

## Deploy to Netlify

1. Push this folder to a GitHub repo, then on netlify.com choose **Add new site → Import an existing project**. `netlify.toml` already holds the settings.
   Or use the CLI from this folder: `npx netlify-cli deploy --prod`.
2. Add `PROXY_SECRET` under **Site configuration → Environment variables**, then redeploy.

## Self-host on Node.js

Run `npm ci --omit=dev` and `npm start` with Node.js 20 or newer. The server listens on `127.0.0.1:8800` by default; set `PORT` to change it. Put a reverse proxy such as Caddy in front for HTTPS. It serves `GET /health` and `POST /api/proxy`, and accepts requests without a proxy key. The same destination restrictions and DNS checks used by Vercel and Netlify apply.

## Differences from the PHP version

- **Region:** `vercel.json` runs the function in Mumbai (`bom1`), close to the Indian APIs it calls. Change `regions` to move it.
- **Timeouts:** the code allows 120 s, but the platform stops a function sooner. `vercel.json` sets Vercel to 60 s, the Hobby plan's limit. Netlify's free tier allows less. Requests that take longer than the limit fail.
- **GET/HEAD bodies:** `fetch` cannot send a body with GET or HEAD, so `postParams` is ignored for those methods.
- **`hreturn` header names** come back in lowercase.
- **Only POST** is accepted on `/api/proxy` (plus OPTIONS for CORS). The PHP script read the JSON body whatever the method.

## Files

- `lib/proxy.mjs`: the proxy logic, shared by all platforms
- `lib/node-outbound.mjs`: public IPv4 DNS enforcement for Node deployments
- `api/proxy.mjs`: Vercel function
- `netlify/functions/proxy.mjs`: Netlify function
- `worker.mjs` and `wrangler.toml`: Cloudflare Worker and deployment configuration
- `server.mjs`: standalone Node.js server for self-hosting
- `test/local-test.mjs`: local tests (`npm test`), which run against a local server
