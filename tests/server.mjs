// Static file server used by the browser tests: serves the production build in
// dist/ plus tests/fixtures/ from a single origin, so the app can fetch fixtures
// directly (no proxy) and load the vendored bergamot wasm.

import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.rss': 'application/rss+xml; charset=utf-8',
  '.atom': 'application/atom+xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.epub': 'application/epub+zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.gz': 'application/gzip',
};

export function createStaticServer(options = {}) {
  const root = resolve(options.root ?? join(process.cwd(), 'dist'));
  const fixtures = resolve(options.fixtures ?? join(process.cwd(), 'tests', 'fixtures'));

  return createServer(async (req, res) => {
    let pathname = '/index.html';
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname) || '/';
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    if (pathname === '/') pathname = '/index.html';

    const base = pathname.startsWith('/fixtures/') ? fixtures : root;
    const relative = pathname.startsWith('/fixtures/') ? pathname.slice('/fixtures/'.length) : pathname.slice(1);
    const filePath = normalize(join(base, relative));

    if (!filePath.startsWith(base)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';

    try {
      const info = await stat(filePath);
      if (info.isDirectory()) return void res.writeHead(404).end('not found');

      // Fixtures use FIXTURE_HOST so feed links point at whatever port the test
      // server ended up on.
      if (pathname.startsWith('/fixtures/') && /^(text\/|application\/(xml|rss\+xml|atom\+xml|json))/.test(type)) {
        const origin = `http://${req.headers.host}`;
        const body = (await readFile(filePath, 'utf8')).replaceAll('FIXTURE_HOST', origin);
        const buffer = Buffer.from(body, 'utf8');
        res.writeHead(200, {
          'content-type': type,
          'content-length': buffer.byteLength,
          'access-control-allow-origin': '*',
          'cache-control': 'no-store',
        });
        res.end(buffer);
        return;
      }

      res.writeHead(200, {
        'content-type': type,
        'content-length': info.size,
        'access-control-allow-origin': '*',
        'cache-control': pathname.startsWith('/fixtures/') ? 'no-store' : 'public, max-age=3600',
      });
      createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
  });
}

export function listen(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolvePort) => {
    server.listen(port, host, () => {
      const address = server.address();
      resolvePort(typeof address === 'object' && address ? address.port : port);
    });
  });
}
