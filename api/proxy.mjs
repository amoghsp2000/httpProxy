// Vercel entry point: served at /api/proxy
import { handleProxy } from '../lib/proxy.mjs';

export function POST(request) {
  return handleProxy(request);
}

export function OPTIONS(request) {
  return handleProxy(request);
}

export function GET(request) {
  return handleProxy(request);
}
