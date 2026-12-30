// Vercel entry point: served at /api/proxy
import { handleProxy } from '../lib/proxy.mjs';
import { Agent, fetch as undiciFetch } from 'undici';

// Equivalent to CURLOPT_IPRESOLVE => CURL_IPRESOLVE_V4 for hostname resolution.
const ipv4Dispatcher = new Agent({ connect: { family: 4 } });

const browserHeaders = {
  'User-Agent': process.env.DEFAULT_USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
  'Accept': '*/*',
  'Accept-Language': 'en-US,en;q=0.5',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
};

export function POST(request) {
  return handleProxy(request, browserHeaders, ipv4Dispatcher, undiciFetch);
}

export function OPTIONS(request) {
  return handleProxy(request);
}

export function GET(request) {
  return handleProxy(request);
}
