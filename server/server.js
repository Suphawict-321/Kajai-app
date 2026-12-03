// The Node way to run Kajai: static files, then HTTP and WebSocket handed to app.js. Game rules live in game.js.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import { createApp, SECURITY_HEADERS, MAX_MESSAGE } from './app.js';
import { createImages, IMAGE_TYPES } from './images.js';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) { // node:sqlite arrived in 22.5
  console.error(`Kajai needs Node 22.5 or newer, found ${process.version}. Install Node 22 (for example "nvm install 22") and run again.`);
  process.exit(1);
}
const { openDb } = await import('./db.js'); // imported after the version check so older Node prints the message above

const ROOT = path.resolve(import.meta.dirname, '..');
const PORTS = (process.env.PORTS || process.env.PORT || '3000').split(',').map(Number);
const PUB = path.join(ROOT, 'public');
const HOST_KEY = process.env.HOST_KEY || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ttf': 'font/ttf' };

// ---- metrics (read by the load test) ----
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const m = {};

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const images = createImages(path.join(DATA_DIR, 'uploads'));
const app = createApp({
  db: openDb(process.env.DB_FILE || path.join(DATA_DIR, 'app.db')),
  images,
  seed: JSON.parse(fs.readFileSync(path.join(ROOT, 'quiz.json'), 'utf8')),
  hostKey: HOST_KEY,
  openWhenUnset: true,
  lanAddresses: () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address),
  metrics: process.env.METRICS ? (k, v) => { m[k] = v; } : null,
});

const ipOf = (req) => (TRUST_PROXY && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress;

/**
 * Read a request body of at most `limit` bytes. Past the limit the promise rejects at once and the rest of the body is
 * thrown away unread, so the caller can still send a proper 413 on the same connection.
 */
function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false;
    const chunks = [];
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; chunks.length = 0; reject(new Error('too large')); req.resume(); } else chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

async function serve(req, res) {
  const url = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (url.pathname === '/metrics') {
    const mem = process.memoryUsage();
    res.setHeader('content-type', 'application/json');
    const out = { conns: app.connections, games: app.games.size, rssMB: Math.round(mem.rss / 1048576), loopMaxMs: +(loop.max / 1e6).toFixed(1), loopP99Ms: +(loop.percentile(99) / 1e6).toFixed(1), ...m };
    loop.reset();
    return res.end(JSON.stringify(out));
  }
  if (url.pathname.startsWith('/img/')) { // quiz pictures: the 64-hex file name is the only way to reach one
    const name = url.pathname.slice(5), file = images.path(name);
    if (!file || !fs.existsSync(file)) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('content-type', IMAGE_TYPES[name.split('.')[1]]);
    res.setHeader('cache-control', 'public, max-age=31536000, immutable'); // the name is the hash of the content, so it never changes
    return fs.createReadStream(file).pipe(res);
  }
  const out = await app.api({ method: req.method, path: url.pathname, key: req.headers['x-key'], body: (limit) => readBuffer(req, limit) });
  if (out) { res.writeHead(out.status, out.headers); return res.end(out.body); }
  const pages = { '/': '/index.html', '/host': '/host.html', '/admin': '/admin.html' };
  const p = pages[url.pathname] ?? url.pathname;
  const file = path.resolve(PUB, '.' + p);
  if (!file.startsWith(PUB + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
}

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE });
wss.on('connection', (ws, req) => {
  const session = app.connect(ws, ipOf(req));
  ws.on('message', (raw) => session.message(String(raw)));
  ws.on('close', session.closed);
  ws.on('error', () => {});
});

for (const port of PORTS) {
  const srv = http.createServer((req, res) => serve(req, res).catch(() => { res.statusCode = 500; res.end(); }));
  srv.on('upgrade', (req, sock, head) => {
    if (req.url !== '/ws') return sock.destroy();
    wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
  });
  srv.listen(port, () => console.log(`listening http://localhost:${port}  (host: /host, admin: /admin)${HOST_KEY ? '' : '  WARNING: HOST_KEY not set, anyone can host and edit'}`));
}
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
