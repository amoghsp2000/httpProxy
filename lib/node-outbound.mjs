import dns from 'node:dns';
import { Agent, fetch } from 'undici';
import { isPublicIPv4 } from './proxy.mjs';

// Validate the actual DNS answer used by the socket. This avoids a separate
// check/fetch DNS lookup race and keeps private networks unreachable.
export const publicIPv4Dispatcher = new Agent({
  connect: {
    family: 4,
    lookup(hostname, options, callback) {
      dns.lookup(hostname, { ...options, family: 4, all: false }, (error, address, family) => {
        if (error) return callback(error);
        if (!isPublicIPv4(address)) return callback(new Error('Destination resolves to a non-public address'));
        callback(null, address, family);
      });
    },
  },
});

export { fetch as nodeFetch };
