import { handleProxy } from './lib/proxy.mjs';

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') {
      return Response.json({ status: 'ok' });
    }
    if (path !== '/api/proxy') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    // A deployed Worker must never become a public open proxy by accident.
    if (!env.PROXY_SECRET && request.method === 'POST') {
      return Response.json({ error: 'Proxy secret is not configured' }, { status: 503 });
    }
    return handleProxy(request, {}, undefined, fetch, env);
  },
};
