// Wiring only: static files, the JSON API, and WebSocket routing. Game rules live in game.js.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import { Game } from './game.js';
import { parseQuiz } from './quiz.js';
import { createApi } from './api.js';
import { resolveJoin } from './access.js';
import { createImages, referencedImages, IMAGE_TYPES } from './images.js';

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
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'";

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const db = openDb(process.env.DB_FILE || path.join(DATA_DIR, 'app.db'));
const images = createImages(path.join(DATA_DIR, 'uploads'));
// Delete uploaded pictures that no quiz uses any more. Runs at start and after every quiz save or delete.
const gcImages = () => { try { images.gc(referencedImages(db.quizzes())); } catch (e) { console.error('image cleanup failed', e); } };
gcImages();
if (db.quizCount() === 0) { // first run: one sample quiz so the host page is not empty
  const seed = parseQuiz(JSON.parse(fs.readFileSync(path.join(ROOT, 'quiz.json'), 'utf8')));
  if (seed.quiz) db.saveQuiz(seed.quiz);
}

// ---- auth: one shared key for hosts and admins. Players never need it. ----
const digest = (s) => createHash('sha256').update(String(s ?? '')).digest();
const isAuthed = (key) => !HOST_KEY || timingSafeEqual(digest(key), digest(HOST_KEY));
const isLive = (pin) => { const g = games.get(pin); return !!g && !!g.host && g.phase.t !== 'podium'; }; // a room being played with its host connected
const api = createApi({ db, authRequired: !!HOST_KEY, isAuthed, isLive, images, onQuizChange: gcImages });

// ---- metrics (read by the load test) ----
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const m = {};
let conns = 0;
const games = new Map();

// ---- abuse limits ----
const failedJoins = new Map(); // ip -> { n, until }
// A whole office can share one public IP (NAT), so this must tolerate many honest typos. At 60 a minute,
// guessing one of 900,000 PINs takes days on average, which is slow enough for an internal quiz.
const JOIN_FAILS_PER_MIN = 60;
setInterval(() => { const now = Date.now(); for (const [ip, f] of failedJoins) if (f.until < now) failedJoins.delete(ip); }, 60_000).unref();
const blocked = (ip) => { const f = failedJoins.get(ip); return f && f.until > Date.now() && f.n >= JOIN_FAILS_PER_MIN; };
const failJoin = (ip) => { const now = Date.now(); const f = failedJoins.get(ip); if (!f || f.until < now) failedJoins.set(ip, { n: 1, until: now + 60_000 }); else f.n++; };
const ipOf = (req) => (TRUST_PROXY && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress;

async function serve(req, res) {
  const url = new URL(req.url, 'http://x');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', CSP);
  if (url.pathname === '/metrics') {
    const mem = process.memoryUsage();
    res.setHeader('content-type', 'application/json');
    const out = { conns, games: games.size, rssMB: Math.round(mem.rss / 1048576), loopMaxMs: +(loop.max / 1e6).toFixed(1), loopP99Ms: +(loop.percentile(99) / 1e6).toFixed(1), ...m };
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
  if (await api(req, res, url)) return;
  const pages = { '/': '/index.html', '/host': '/host.html', '/admin': '/admin.html' };
  const p = pages[url.pathname] ?? url.pathname;
  const file = path.resolve(PUB, '.' + p);
  if (!file.startsWith(PUB + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
}

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 512 });

/** A quiz keeps one PIN for good, so at most one room per quiz exists. Opening it again replaces the previous, finished or abandoned, room. */
function newGame(quiz) {
  const old = games.get(quiz.pin);
  if (old) {
    clearTimeout(old.goneTimer);
    old.dispose();
    for (const p of old.players.values()) p.conn?.close();
    games.delete(quiz.pin);
  }
  const pin = quiz.pin;
  const g = new Game(pin, quiz, {
    metrics: process.env.METRICS ? (k, v) => { m[k] = v; } : null,
    onEnd(summary) {
      try { g.host?.send(JSON.stringify({ t: 'saved', id: db.saveGame(summary) })); } catch (e) { console.error('saveGame failed', e); }
    },
  });
  games.set(pin, g);
  return g;
}

wss.on('connection', (ws, req) => {
  conns++;
  const ip = ipOf(req);
  let game = null, player = null, isHost = false;
  const send = (o) => ws.send(JSON.stringify(o));
  let tokens = 30, last = Date.now(); // message budget: burst 30, then 15 per second
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    const now = Date.now();
    tokens = Math.min(30, tokens + ((now - last) / 1000) * 15); last = now;
    if (--tokens < 0) return ws.close(1008, 'rate');
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.t) {
      case 'host': {
        if (game) return;
        if (msg.hostToken) { // resume after a refresh or network drop
          const g = games.get(String(msg.pin));
          if (!g || g.hostToken !== msg.hostToken) return send({ t: 'err', msg: 'ห้องนี้หมดอายุแล้ว' });
          clearTimeout(g.goneTimer);
          g.host?.close();
          g.host = ws; game = g; isHost = true;
          send({ t: 'hosted', pin: g.pin, hostToken: g.hostToken, title: g.quiz.title, n: g.quiz.questions.length, resumed: true });
          for (const s of g.hostSnapshot()) send(s);
          break;
        }
        if (!isAuthed(msg.key)) return send({ t: 'err', msg: 'รหัสผู้จัดไม่ถูกต้อง', auth: true });
        const quiz = Number.isInteger(msg.quizId) ? db.quiz(msg.quizId) : null;
        if (!quiz) return send({ t: 'err', msg: 'ไม่พบควิซ' });
        if (!quiz.pinEnabled) return send({ t: 'err', msg: 'รหัสเข้าร่วมของควิซนี้ถูกปิดอยู่ เปิดได้ที่หน้า admin' });
        const open = games.get(quiz.pin);
        if (open && open.host && open.phase.t !== 'podium') return send({ t: 'err', msg: 'ควิซนี้มีเกมเปิดอยู่แล้วโดยผู้จัดอีกเครื่อง' });
        game = newGame(quiz);
        game.host = ws;
        isHost = true;
        send({ t: 'hosted', pin: game.pin, hostToken: game.hostToken, title: quiz.title, n: quiz.questions.length });
        break;
      }
      case 'join': {
        if (game) return;
        if (blocked(ip)) return send({ t: 'err', msg: 'ลองผิดบ่อยเกินไป รอสักครู่แล้วลองใหม่' });
        const pin = String(msg.pin);
        const quiz = db.quizByPin(pin), g = games.get(pin);
        const out = resolveJoin({ quiz, game: g, returning: !!(g && msg.token && g.players.has(msg.token)), results: () => db.latestResults(quiz.id) });
        if (out.t === 'notfound') { failJoin(ip); return send({ t: 'err', msg: 'ไม่พบเกมนี้ ตรวจสอบ PIN อีกครั้ง' }); }
        if (out.t === 'results') return send({ t: 'results', ...out.data });
        if (out.t === 'wait') return send({ t: 'err', msg: out.over ? 'เกมนี้จบแล้ว' : 'ยังไม่เริ่มเกม รอผู้จัดเปิดห้องแล้วลองใหม่' });
        const r = g.join(ws, msg.nick, msg.token);
        if (r.err) return send({ t: 'err', msg: r.err });
        game = g; player = r.p;
        send({ t: 'joined', pin: g.pin, token: player.id, nick: player.nick });
        for (const s of g.snapshot(player)) send(s);
        break;
      }
      case 'next': if (isHost) game.next(); break;
      case 'kick': if (isHost) game.kick(String(msg.id)); break;
      case 'ans': if (player) game.answer(player, msg.i, msg.c); break;
    }
  });

  ws.on('close', () => {
    conns--;
    if (player) game.leave(player, ws);
    if (isHost && game.host === ws) { // keep the room for 5 minutes in case the host just refreshed
      game.host = null;
      const g = game;
      g.goneTimer = setTimeout(() => { g.dispose(); if (games.get(g.pin) === g) games.delete(g.pin); }, 300_000); // never delete a newer room that reused the PIN
      g.goneTimer.unref();
    }
  });
  ws.on('error', () => {});
});

// Drop sockets that stopped answering pings (phone locked, Wi-Fi gone) so ghosts never block "everyone answered".
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 30_000).unref();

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
