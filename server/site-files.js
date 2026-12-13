// Serves the built web app of a Vanilla site. A path without a file
// extension gets the page of that name (/register is register.html) or else
// the app's index.html, which handles routes such as /posts/{id};
// nothing outside the site directory is ever served.
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.webp', 'image/webp'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.wasm', 'application/wasm'],
]);

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// Pages may run only the site's own scripts and styles, so text from other
// nodes can never run even if it reached the page as markup. WebAssembly is
// allowed for libsodium. Nodes connect to signaling servers that the owner
// may add, on any host, so WebSockets go anywhere; WebRTC is not governed by
// connect-src. Nothing may frame the app, post forms elsewhere, or load
// plugins.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self' wss: ws:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function createSiteFiles(directory) {
  const root = resolve(directory);

  // Returns { status, headers, body } for a GET or HEAD request path.
  return async function siteFile(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return { status: 400 };
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return { status: 400 };
    let path = resolve(root, `.${decoded}`);
    if (path !== root && !path.startsWith(root + sep)) return { status: 404 };
    if (!(await isFile(path))) {
      if (extname(decoded) !== '') return { status: 404 };
      // A page of its own, such as /register for register.html, or the app.
      const page = decoded.endsWith('/') ? null : `${path}.html`;
      path = page && await isFile(page) ? page : resolve(root, 'index.html');
      if (!(await isFile(path))) return { status: 404 };
    }
    const type = CONTENT_TYPES.get(extname(path).toLowerCase()) ?? 'application/octet-stream';
    // Vite gives built assets content-hashed names, so they never change.
    const immutable = path.startsWith(resolve(root, 'assets') + sep);
    return {
      status: 200,
      headers: {
        'content-type': type,
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        ...(type.startsWith('text/html') ? { 'content-security-policy': CONTENT_SECURITY_POLICY } : {}),
      },
      body: await readFile(path),
    };
  };
}
