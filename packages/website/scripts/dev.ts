import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { buildWebsite } from './build.ts';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const port = Number(process.env.PORT ?? 4173);
const host = '127.0.0.1';
const result = buildWebsite({
  siteUrl: process.env.SITE_URL ?? `http://${host}:${port}`,
});

const server = http.createServer((req, res) => {
  const urlPath = new URL(req.url ?? '/', `http://${host}:${port}`).pathname;
  const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const candidate = path.resolve(result.outDir, relPath);

  if (candidate !== result.outDir && !candidate.startsWith(`${result.outDir}${path.sep}`)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let filePath = candidate;
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(port, host, () => {
  process.stdout.write(`Serving @free-read/website at http://${host}:${port}/\n`);
});
