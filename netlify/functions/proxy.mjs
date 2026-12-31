// Netlify entry point: served at /api/proxy
import { handleProxy } from '../../lib/proxy.mjs';
import { publicIPv4Dispatcher, nodeFetch } from '../../lib/node-outbound.mjs';

export default (request) => handleProxy(request, {}, publicIPv4Dispatcher, nodeFetch);

export const config = { path: '/api/proxy' };
