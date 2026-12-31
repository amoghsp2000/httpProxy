// Vercel entry point: served at /api/proxy
import { handleProxy } from '../lib/proxy.mjs';
import { publicIPv4Dispatcher, nodeFetch } from '../lib/node-outbound.mjs';

export function POST(request) {
  return handleProxy(request, {}, publicIPv4Dispatcher, nodeFetch);
}

export function OPTIONS(request) {
  return handleProxy(request);
}

export function GET(request) {
  return handleProxy(request);
}
