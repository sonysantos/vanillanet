// Tells whether the site now serves a newer app than the one running in
// this page. A production build names its scripts by a hash of their
// content (/assets/index-<hash>.js), so a page whose module scripts differ
// from the site's current index.html runs an older or newer build. Nodes
// and servers that announce a higher protocol version than this app speaks
// are a hint to check at once; only the site's own page decides, since a
// reload helps only once this site serves the new app, and an announcement
// from another node may say anything.

const MAX_PAGE_BYTES = 512 * 1024;

// The module scripts of a page, as paths, in order.
export function moduleScriptPaths(html, base = 'http://localhost/') {
  const paths = [];
  for (const [tag] of html.matchAll(/<script\b[^>]*>/giu)) {
    if (!/\btype\s*=\s*["']?module["']?/iu.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu);
    const value = src?.[1] ?? src?.[2] ?? src?.[3];
    if (value) paths.push(new URL(value, base).pathname);
  }
  return paths;
}

// Whether the page the site serves now runs other module scripts than these.
export function servesOtherApp(html, runningPaths) {
  const served = moduleScriptPaths(html);
  return served.length > 0 && runningPaths.length > 0 &&
    (served.length !== runningPaths.length || served.some((path, index) => path !== runningPaths[index]));
}

// Whether announcements name a higher peer or signaling protocol version.
export function announcesNewerProtocol({ nodeAnnouncements = [], serverAnnouncements = [], peerVersion, signalingVersion }) {
  return nodeAnnouncements.some(({ payload }) => payload?.protocol_version > peerVersion) ||
    serverAnnouncements.some(({ payload }) => payload?.signaling_version > signalingVersion);
}

// Fetches the site's page and compares it with the running scripts. Any
// failure, such as being offline, counts as no news.
export async function checkForNewerApp({ runningPaths, fetch = globalThis.fetch, url = '/' }) {
  try {
    const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'text/html' } });
    if (!response.ok || !/^text\/html/iu.test(response.headers.get('content-type') ?? '')) return false;
    const html = await response.text();
    return html.length <= MAX_PAGE_BYTES && servesOtherApp(html, runningPaths);
  } catch {
    return false;
  }
}
