// The list of Vanilla sites that this server approved. A site is approved
// when its own address serves a valid signed announcement naming that same
// address, which proves that the key holder controls the site. Nobody
// approves sites by hand, and no other server's word is trusted.
import { lookup as dnsLookup } from 'node:dns';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { dirname } from 'node:path';

import { isRelayableAnnouncement, normalizeSiteUrl, verifyServerAnnouncement } from '../src/discovery.js';

export const ANNOUNCEMENT_PATH = '/.well-known/vanilla-server.json';
export const MAX_SITES = 256;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_FETCH_BYTES = 8 * 1024;
const MAX_CONCURRENT_CHECKS = 4;

// Addresses a server must never be made to fetch from: this machine, private
// networks, and reserved ranges, including IPv6 forms that embed them. IPv4
// and IPv6 use separate lists because a BlockList also matches IPv4
// addresses against IPv6 rules for IPv4-mapped addresses.
const NON_PUBLIC_V4 = new BlockList();
const NON_PUBLIC_V6 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NON_PUBLIC_V4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) NON_PUBLIC_V6.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC_V4.check(address, 'ipv4');
  return family === 6 && !NON_PUBLIC_V6.check(address, 'ipv6');
}

function isLoopbackAddress(address) {
  return /^127\./u.test(address) || address === '::1';
}

// An error whose message can be shown to the person who submitted the site.
export class SiteCheckError extends Error {}

function reachError(error) {
  if (error instanceof SiteCheckError) return error;
  const code = String(error?.code ?? '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new SiteCheckError('The site address could not be found.');
  if (code === 'ECONNREFUSED') return new SiteCheckError('The site refused the connection.');
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/u.test(code)) return new SiteCheckError('The site does not have a valid TLS certificate.');
  return new SiteCheckError('The site could not be reached.');
}

// Fetches the announcement that a site serves. Only public addresses are
// contacted, checked when connecting so that DNS cannot point elsewhere
// afterwards; redirects are not followed. With allowLoopback, a site on
// this machine is also accepted, for development.
export function fetchSiteAnnouncement(siteUrl, { allowLoopback = false, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const allowed = (address) => isPublicAddress(address) || (allowLoopback && isLoopbackAddress(address));
  const url = new URL(ANNOUNCEMENT_PATH, siteUrl);
  if (url.protocol === 'http:' && !allowLoopback) return Promise.reject(new SiteCheckError('The site must use https://.'));
  const literal = url.hostname.replace(/^\[|\]$/gu, '');
  if (isIP(literal) && !allowed(literal)) return Promise.reject(new SiteCheckError('The site address is not a public address.'));
  const lookup = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (addresses.length === 0 || !addresses.every(({ address }) => allowed(address))) {
        return callback(new SiteCheckError('The site address is not a public address.'));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.get(url, {
      lookup, agent: false, headers: { accept: 'application/json', 'user-agent': 'Vanilla site check' },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        return request.destroy(new SiteCheckError(`The site answered ${ANNOUNCEMENT_PATH} with HTTP status ${response.statusCode}.`));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_FETCH_BYTES) request.destroy(new SiteCheckError('The site announcement is too large.'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new SiteCheckError('The site announcement is not valid JSON.'));
        }
      });
    });
    const timer = setTimeout(() => request.destroy(new SiteCheckError(`The site did not answer within ${timeoutMs / 1000} seconds.`)), timeoutMs);
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(reachError(error));
    });
  });
}

function isSiteRecord(value) {
  return value && typeof value === 'object' && typeof value.approved_at === 'string' &&
    typeof value.checked_at === 'string' && isRelayableAnnouncement(value.announcement) &&
    typeof value.announcement.payload?.site_url === 'string' && typeof value.announcement.payload?.server_id === 'string';
}

export function createSiteRegistry({
  file,
  ownServerId = null,
  maxSites = MAX_SITES,
  allowLoopback = false,
  fetchAnnouncement = (siteUrl) => fetchSiteAnnouncement(siteUrl, { allowLoopback }),
  now = Date.now,
} = {}) {
  let sites = [];
  const pending = new Map();
  let saving = Promise.resolve();

  async function save() {
    if (!file) return;
    const contents = `${JSON.stringify({ format: 'vanilla-sites', version: 1, sites }, null, 2)}\n`;
    saving = saving.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      // Writing a new file and renaming it never leaves a half-written list.
      await writeFile(`${file}.tmp`, contents, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    return saving;
  }

  async function check(siteUrl) {
    const announcement = await fetchAnnouncement(siteUrl);
    if (!isRelayableAnnouncement(announcement)) throw new SiteCheckError('The site announcement is too large.');
    let payload;
    try {
      payload = await verifyServerAnnouncement(announcement, { now: now() });
    } catch (error) {
      throw new SiteCheckError(`The site announcement is not valid: ${error.message}`);
    }
    if (payload.site_url !== siteUrl) {
      throw new SiteCheckError(payload.site_url === null
        ? 'The server at that address does not announce a Vanilla site. Start it with VANILLA_SITE_URL.'
        : `The server at that address announces another site address: ${payload.site_url}`);
    }
    if (payload.server_id === ownServerId) throw new SiteCheckError('That address is this site.');
    const time = new Date(now()).toISOString();
    // The newest proof wins: one entry per key and one per address.
    const previous = sites.find((site) => site.announcement.payload.server_id === payload.server_id ||
      site.announcement.payload.site_url === siteUrl);
    const others = sites.filter((site) => site.announcement.payload.server_id !== payload.server_id &&
      site.announcement.payload.site_url !== siteUrl);
    if (!previous && others.length >= maxSites) throw new SiteCheckError('This server keeps no more sites.');
    sites = [...others, { announcement, approved_at: previous?.approved_at ?? time, checked_at: time }];
    await save();
    return { site_url: siteUrl, server_id: payload.server_id, added: !previous };
  }

  return {
    async load() {
      if (!file) return;
      let stored;
      try {
        stored = JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw new Error(`The site list in ${file} cannot be read: ${error.message}`);
      }
      if (stored?.format !== 'vanilla-sites' || stored.version !== 1 || !Array.isArray(stored.sites)) {
        throw new Error(`The site list in ${file} has an unknown format.`);
      }
      sites = stored.sites.filter(isSiteRecord).slice(0, maxSites);
    },

    // Signed announcements of the approved sites.
    list() {
      return sites.map(({ announcement }) => structuredClone(announcement));
    },

    // Checks a submitted site address and approves it. Throws SiteCheckError
    // with a message for the submitter when the site is not approved.
    register(value) {
      let siteUrl;
      try {
        siteUrl = normalizeSiteUrl(value);
      } catch (error) {
        return Promise.reject(new SiteCheckError(error.message));
      }
      if (pending.has(siteUrl)) return pending.get(siteUrl);
      if (pending.size >= MAX_CONCURRENT_CHECKS) {
        return Promise.reject(new SiteCheckError('This server is checking other sites. Try again in a minute.'));
      }
      const promise = check(siteUrl).finally(() => pending.delete(siteUrl));
      pending.set(siteUrl, promise);
      return promise;
    },
  };
}
