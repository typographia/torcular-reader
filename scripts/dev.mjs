// Minimal static server: no dependencies, correct MIME types, and the COOP/COEP
// headers wasm threads would need if the engine ever enables them.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';

const root = resolve(process.argv[2] || '.');
const port = Number(process.env.PORT || 8080);

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.map': 'application/json; charset=utf-8',
};

createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    // Work in POSIX separators so `/` (and Windows' `\`) both resolve, then
    // let `join`/`normalize` put the platform separators back.
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith('/')) {
      path += 'index.html';
    }
    path = normalize(path).replace(/^([/\\])+/, '');
    if (path.split(/[/\\]/).includes('..')) {
      response.writeHead(403).end('forbidden');
      return;
    }
    let file = join(root, path);
    const info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
    }
    if (!resolve(file).startsWith(root)) {
      response.writeHead(403).end('forbidden');
      return;
    }
    const body = await readFile(file);
    response.writeHead(200, {
      'content-type': types[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    });
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
}).listen(port, () => {
  console.log(`torcular-reader: http://localhost:${port}/`);
  console.log('  open a PDF, or drop one on the page');
});
