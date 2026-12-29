# HTTP Proxy (Vercel / Netlify)

A serverless JavaScript port of the PHP `curl_request()` proxy. It takes the same JSON input and returns the same kind of output. It deploys free on **Vercel** or **Netlify** with no build step and no dependencies.

On both platforms the URL is `https://<your-site>/api/proxy`.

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
  headers: { 'Content-Type': 'application/json', 'x-proxy-key': 'YOUR_SECRET' },
  body: JSON.stringify({ endpoint: 'https://api.example.com/data', method: 'GET' }),
});
```

## Securing it (recommended)

Without a secret this is an open proxy: anyone who finds the URL can send traffic through it. Set an environment variable in the Vercel or Netlify dashboard:

- `PROXY_SECRET`: when set, every request must include the header `x-proxy-key: <PROXY_SECRET>`; requests without it get 401.
- `CORS_ORIGIN` (optional): the value of `Access-Control-Allow-Origin`. The default is `*`. Set it to your site's origin to restrict browser calls, or to an empty value to turn off CORS.

Redeploy after you change environment variables.

## Deploy to Vercel

1. Push this folder to a GitHub repo, then on vercel.com choose **Add New → Project**, import the repo, and click **Deploy** with no build settings.
   Or use the CLI from this folder: `npx vercel` (and `npx vercel --prod` for production).
2. Add `PROXY_SECRET` under **Settings → Environment Variables**, then redeploy.

## Deploy to Netlify

1. Push this folder to a GitHub repo, then on netlify.com choose **Add new site → Import an existing project**. `netlify.toml` already holds the settings.
   Or use the CLI from this folder: `npx netlify-cli deploy --prod`.
2. Add `PROXY_SECRET` under **Site configuration → Environment variables**, then redeploy.

## Differences from the PHP version

- **Region:** `vercel.json` runs the function in Mumbai (`bom1`), close to the Indian APIs it calls. Change `regions` to move it.
- **Timeouts:** the code allows 120 s, but the platform stops a function sooner. `vercel.json` sets Vercel to 60 s, the Hobby plan's limit. Netlify's free tier allows less. Requests that take longer than the limit fail.
- **GET/HEAD bodies:** `fetch` cannot send a body with GET or HEAD, so `postParams` is ignored for those methods.
- **`hreturn` header names** come back in lowercase.
- **Only POST** is accepted on `/api/proxy` (plus OPTIONS for CORS). The PHP script read the JSON body whatever the method.

## Files

- `lib/proxy.mjs`: the proxy logic, shared by both platforms
- `api/proxy.mjs`: Vercel function
- `netlify/functions/proxy.mjs`: Netlify function
- `test/local-test.mjs`: local tests (`npm test`), which run against a local server
