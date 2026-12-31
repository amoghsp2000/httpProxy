import { createServer } from 'node:http';
import { handleProxy } from './lib/proxy.mjs';
import { nodeFetch, publicIPv4Dispatcher } from './lib/node-outbound.mjs';

const port = Number(process.env.PORT ?? 8800);
const proxyEnv = {
  CORS_ORIGIN: process.env.CORS_ORIGIN,
  DEFAULT_USER_AGENT: process.env.DEFAULT_USER_AGENT,
  PROXY_ALLOWED_HOSTS: process.env.PROXY_ALLOWED_HOSTS,
};

createServer(async (incoming, outgoing) => {
  try {
    const pathname = new URL(incoming.url, 'http://localhost').pathname;
    let response;
    if (pathname === '/health' && incoming.method === 'GET') {
      response = Response.json({ status: 'ok' });
    } else if (pathname !== '/api/proxy') {
      response = Response.json({ error: 'Not found' }, { status: 404 });
    } else {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const request = new Request('http://localhost/api/proxy', {
        method: incoming.method,
        headers: incoming.headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      response = await handleProxy(request, {}, publicIPv4Dispatcher, nodeFetch, proxyEnv);
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    outgoing.writeHead(500, { 'Content-Type': 'application/json' });
    outgoing.end(JSON.stringify({ error: 'Internal server error' }));
  }
}).listen(port, '127.0.0.1');
