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
export const SITES_PATH = '/api/sites';
// A site may know thousands of sites but links to at most 256 of them
// (server/federation.js), and lists a sample of them to others.
export const MAX_SITES = 10_000;
export const MAX_LISTED_SITES_SAMPLE = 256;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_ANNOUNCEMENT_FETCH_BYTES = 8 * 1024;
const MAX_LIST_FETCH_BYTES = 1024 * 1024;
const MAX_LISTED_SITES = 512;
const MAX_CONCURRENT_CHECKS = 4;
// Maintenance: each round checks again the sites not checked for a while,
// drops those unreachable for too long, and reads the lists of a few sites.
export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_MAINTENANCE_DELAY_MS = 60 * 1000;
export const RECHECK_AFTER_MS = 12 * 60 * 60 * 1000;
export const DROP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const RECHECKS_PER_ROUND = 64;
const RECHECKS_AT_ONCE = 8;
const EXCHANGES_PER_ROUND = 4;
const NEW_SITES_PER_ROUND = 16;
// A full list makes room only by dropping a site that failed this many checks.
const REPLACEABLE_AFTER_FAILURES = 3;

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

// Sends a request to a site and reads a JSON answer. Only public addresses
// are contacted, checked when connecting so that DNS cannot point elsewhere
// afterwards; redirects are not followed. With allowLoopback, a site on
// this machine is also accepted, for development.
// Returns a DNS lookup for outgoing connections to sites, or throws when
// the URL itself is not allowed. The lookup refuses names that resolve to
// non-public addresses, at connection time.
export function siteConnectionLookup(url, allowLoopback = false) {
  const allowed = (address) => isPublicAddress(address) || (allowLoopback && isLoopbackAddress(address));
  if (['http:', 'ws:'].includes(url.protocol) && !allowLoopback) throw new SiteCheckError('The site must use https://.');
  const literal = url.hostname.replace(/^\[|\]$/gu, '');
  if (isIP(literal) && !allowed(literal)) throw new SiteCheckError('The site address is not a public address.');
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (addresses.length === 0 || !addresses.every(({ address }) => allowed(address))) {
        return callback(new SiteCheckError('The site address is not a public address.'));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export function requestSiteJson(siteUrl, path, {
  method = 'GET', body = undefined, maxBytes = MAX_ANNOUNCEMENT_FETCH_BYTES, allowLoopback = false, timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  const url = new URL(path, siteUrl);
  let lookup;
  try {
    lookup = siteConnectionLookup(url, allowLoopback);
  } catch (error) {
    return Promise.reject(error);
  }
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const headers = { accept: 'application/json', 'user-agent': 'Vanilla site check' };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const request = client.request(url, { method, lookup, agent: false, headers }, (response) => {
      if (response.statusCode < 200 || response.statusCode > 299) {
        response.resume();
        return request.destroy(new SiteCheckError(`The site answered ${path} with HTTP status ${response.statusCode}.`));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) request.destroy(new SiteCheckError(`The answer of the site to ${path} is too large.`));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new SiteCheckError(`The answer of the site to ${path} is not valid JSON.`));
        }
      });
    });
    const timer = setTimeout(() => request.destroy(new SiteCheckError(`The site did not answer within ${timeoutMs / 1000} seconds.`)), timeoutMs);
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(reachError(error));
    });
    request.end(payload);
  });
}

export function fetchSiteAnnouncement(siteUrl, options = {}) {
  return requestSiteJson(siteUrl, ANNOUNCEMENT_PATH, options);
}

function isSiteRecord(value) {
  return value && typeof value === 'object' && typeof value.approved_at === 'string' &&
    typeof value.checked_at === 'string' && Number.isSafeInteger(value.failures ?? 0) &&
    isRelayableAnnouncement(value.announcement) &&
    typeof value.announcement.payload?.site_url === 'string' && typeof value.announcement.payload?.server_id === 'string';
}

const siteUrlOf = (record) => record.announcement.payload.site_url;
const serverIdOf = (record) => record.announcement.payload.server_id;

export function createSiteRegistry({
  file,
  ownServerId = null,
  // This site's own address. When set, the registry introduces this site
  // to every site it newly approves, so that the other site learns it too.
  ownSiteUrl = null,
  maxSites = MAX_SITES,
  allowLoopback = false,
  requestJson = (siteUrl, path, options) => requestSiteJson(siteUrl, path, { ...options, allowLoopback }),
  now = Date.now,
  random = Math.random,
} = {}) {
  let sites = [];
  const pending = new Map();
  let saving = Promise.resolve();
  let maintaining = null;
  let timers = [];
  // A linked site proves its key at its own address all the time, so it
  // needs no other check. Set by the federation.
  let isLinked = () => false;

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

  // Fetches a site's announcement from the site itself and checks that it
  // names that address. Returns the announcement and its payload.
  async function prove(siteUrl) {
    const announcement = await requestJson(siteUrl, ANNOUNCEMENT_PATH, { maxBytes: MAX_ANNOUNCEMENT_FETCH_BYTES });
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
    return { announcement, payload };
  }

  // Stores a proven site. The newest proof wins: one entry per key and one
  // per address. A full list makes room only by dropping a site that keeps
  // failing, so new sites cannot push out working ones.
  function store(siteUrl, announcement, payload) {
    const time = new Date(now()).toISOString();
    const previous = sites.find((site) => serverIdOf(site) === payload.server_id || siteUrlOf(site) === siteUrl);
    let others = sites.filter((site) => serverIdOf(site) !== payload.server_id && siteUrlOf(site) !== siteUrl);
    if (!previous && others.length >= maxSites) {
      const failing = others.filter(({ failures = 0 }) => failures >= REPLACEABLE_AFTER_FAILURES);
      if (failing.length === 0) throw new SiteCheckError('This server keeps no more sites.');
      const worst = failing.reduce((left, right) => (right.failures > left.failures ? right : left));
      others = others.filter((site) => site !== worst);
    }
    sites = [...others, { announcement, approved_at: previous?.approved_at ?? time, checked_at: time, failures: 0 }];
    return !previous;
  }

  function introduce(siteUrl) {
    if (!ownSiteUrl) return;
    requestJson(siteUrl, SITES_PATH, { method: 'POST', body: { url: ownSiteUrl } }).catch(() => {});
  }

  async function approve(siteUrl) {
    const { announcement, payload } = await prove(siteUrl);
    const added = store(siteUrl, announcement, payload);
    await save();
    if (added) introduce(siteUrl);
    return { site_url: siteUrl, server_id: payload.server_id, added };
  }

  // Checks a stored site again. A site that cannot prove its address any
  // more counts a failure, and one without a successful check for
  // DROP_AFTER_MS is dropped.
  async function recheck(record) {
    const siteUrl = siteUrlOf(record);
    try {
      const { announcement, payload } = await prove(siteUrl);
      store(siteUrl, announcement, payload);
    } catch {
      if (!sites.includes(record)) return;
      if (now() - Date.parse(record.checked_at) >= DROP_AFTER_MS) {
        sites = sites.filter((site) => site !== record);
      } else {
        sites = sites.map((site) => (site === record ? { ...site, failures: (site.failures ?? 0) + 1 } : site));
      }
    }
  }

  // Reads the list of another site and returns the addresses of sites that
  // are not known here. Their announcements are only a hint: each one must
  // still prove its own address before it is stored.
  async function unknownSitesListedBy(siteUrl) {
    const answer = await requestJson(siteUrl, SITES_PATH, { maxBytes: MAX_LIST_FETCH_BYTES });
    if (!Array.isArray(answer?.sites)) return [];
    const found = [];
    for (const announcement of answer.sites.slice(0, MAX_LISTED_SITES)) {
      let payload;
      try {
        payload = await verifyServerAnnouncement(announcement, { now: now() });
      } catch {
        continue;
      }
      const url = payload.site_url;
      if (url === null || payload.server_id === ownServerId || url === ownSiteUrl ||
        sites.some((site) => siteUrlOf(site) === url || serverIdOf(site) === payload.server_id)) continue;
      found.push(url);
    }
    return found;
  }

  function shuffled(values) {
    const copy = [...values];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [copy[index], copy[other]] = [copy[other], copy[index]];
    }
    return copy;
  }

  async function maintain() {
    const time = now();
    const stale = sites
      .filter((site) => !isLinked(serverIdOf(site)))
      .filter((site) => time - Date.parse(site.checked_at) >= RECHECK_AFTER_MS || (site.failures ?? 0) > 0)
      .sort((left, right) => Date.parse(left.checked_at) - Date.parse(right.checked_at))
      .slice(0, RECHECKS_PER_ROUND);
    for (let index = 0; index < stale.length; index += RECHECKS_AT_ONCE) {
      await Promise.all(stale.slice(index, index + RECHECKS_AT_ONCE).map(recheck));
    }

    const sources = shuffled(sites.filter(({ failures = 0 }) => failures === 0)).slice(0, EXCHANGES_PER_ROUND);
    const candidates = new Set();
    for (const site of sources) {
      try {
        for (const url of await unknownSitesListedBy(siteUrlOf(site))) candidates.add(url);
      } catch {
        // An unreachable site shows up in its own next check.
      }
    }
    for (const url of [...candidates].slice(0, NEW_SITES_PER_ROUND)) {
      try {
        const { announcement, payload } = await prove(url);
        if (store(url, announcement, payload)) introduce(url);
      } catch {
        // Not proven, or no room: the site may be found again later.
      }
    }
    await save();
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
      sites = stored.sites.filter(isSiteRecord).slice(0, maxSites).map((site) => ({ failures: 0, ...site }));
    },

    // Signed announcements of the approved sites.
    list() {
      return sites.map(({ announcement }) => structuredClone(announcement));
    },

    // Announcements of up to `count` random sites whose last check worked.
    sample(count = MAX_LISTED_SITES_SAMPLE) {
      return shuffled(sites.filter(({ failures = 0 }) => failures === 0)).slice(0, count)
        .map(({ announcement }) => structuredClone(announcement));
    },

    // Server IDs and addresses of the approved sites.
    entries() {
      return sites.map((site) => ({ serverId: serverIdOf(site), siteUrl: siteUrlOf(site), failures: site.failures ?? 0 }));
    },

    has(serverId, siteUrl) {
      return sites.some((site) => serverIdOf(site) === serverId && (siteUrl === undefined || siteUrlOf(site) === siteUrl));
    },

    useLinkCheck(check) {
      isLinked = check;
    },

    // A link to a site proved its key at the site's address: that counts as
    // a successful check, and a newer announcement from the link replaces
    // the stored one when it names the same address.
    async markLinked(serverId, announcement = null) {
      const record = sites.find((site) => serverIdOf(site) === serverId);
      if (!record) return;
      let replacement = record.announcement;
      if (announcement && isRelayableAnnouncement(announcement)) {
        try {
          const payload = await verifyServerAnnouncement(announcement, { now: now() });
          if (payload.server_id === serverId && payload.site_url === siteUrlOf(record) &&
            Date.parse(payload.issued_at) > Date.parse(record.announcement.payload.issued_at)) replacement = announcement;
        } catch {
          // The stored announcement stays.
        }
      }
      sites = sites.map((site) => (site === record
        ? { ...site, announcement: replacement, checked_at: new Date(now()).toISOString(), failures: 0 } : site));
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
      const promise = approve(siteUrl).finally(() => pending.delete(siteUrl));
      pending.set(siteUrl, promise);
      return promise;
    },

    // Runs one maintenance round; rounds never overlap.
    maintain() {
      maintaining ??= maintain().finally(() => { maintaining = null; });
      return maintaining;
    },

    start({ intervalMs = MAINTENANCE_INTERVAL_MS, firstDelayMs = FIRST_MAINTENANCE_DELAY_MS } = {}) {
      const run = () => { this.maintain().catch(() => {}); };
      const first = setTimeout(run, firstDelayMs);
      const every = setInterval(run, intervalMs);
      first.unref?.();
      every.unref?.();
      timers = [first, every];
    },

    async stop() {
      for (const timer of timers) clearTimeout(timer);
      timers = [];
      await maintaining;
      await saving;
    },
  };
}
