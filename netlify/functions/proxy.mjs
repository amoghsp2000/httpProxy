// Netlify entry point: served at /api/proxy
import { handleProxy } from '../../lib/proxy.mjs';

export default (request) => handleProxy(request);

export const config = { path: '/api/proxy' };
