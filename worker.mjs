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
    // Keep the Worker public even if an old PROXY_SECRET binding still exists.
    const proxyEnv = {
      CORS_ORIGIN: env.CORS_ORIGIN,
      DEFAULT_USER_AGENT: env.DEFAULT_USER_AGENT,
      PROXY_ALLOWED_HOSTS: env.PROXY_ALLOWED_HOSTS,
    };
    return handleProxy(request, {}, undefined, fetch, proxyEnv);
  },
};
