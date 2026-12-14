// Everything the Node server (server.js) and the Cloudflare Worker (worker.js) share: the rooms, what happens on a game
// socket, who is allowed to host, and the JSON API. The two callers only move bytes in and out.
import { createHash, timingSafeEqual } from 'node:crypto';
import { Game } from './game.js';
import { parseQuiz } from './quiz.js';
import { createApi } from './api.js';
import { resolveJoin } from './access.js';
import { referencedImages } from './image-rules.js';

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'",
};
export const MAX_MESSAGE = 512; // the longest thing a client ever sends is a join with a nickname and a token
const HEARTBEAT_MS = 30_000;
const HOST_GONE_MS = 300_000;
// A whole office can share one public IP (NAT), so this must tolerate many honest typos. At 60 a minute,
// guessing one of 900,000 PINs takes days on average, which is slow enough for an internal quiz.
const JOIN_FAILS_PER_MIN = 60;

/** One shared key for hosts and admins. Players never need it. `openWhenUnset` is for trying it on your own machine. */
function createAuth(hostKey, openWhenUnset) {
  const digest = (s) => createHash('sha256').update(String(s ?? '')).digest();
  return {
    required: !!hostKey || !openWhenUnset,
    unset: !hostKey && !openWhenUnset, // nobody can get in until the operator sets a key
    isAuthed: (key) => (hostKey ? timingSafeEqual(digest(key), digest(hostKey)) : openWhenUnset),
  };
}

/**
 * @param {object} o
 * @param o.db repository from repo.js
 * @param o.images image store: save, exists, gc
 * @param o.seed sample quiz used when there is no quiz at all
 * @param {string} o.hostKey
 * @param {boolean} o.openWhenUnset whether an empty hostKey lets anyone host (true) or no one (false)
 */
export function createApp({ db, images, seed, hostKey = '', openWhenUnset = false, lanAddresses, metrics = null }) {
  const games = new Map();
  const sessions = new Set();
  const auth = createAuth(hostKey, openWhenUnset);

  // Delete uploaded pictures that no quiz uses any more. Runs at start and after every quiz save or delete.
  const gcImages = () => { try { images.gc(referencedImages(db.quizzes())); } catch (e) { console.error('image cleanup failed', e); } };
  gcImages();
  if (db.quizCount() === 0) { // first run: one sample quiz so the host page is not empty
    const r = parseQuiz(seed);
    if (r.quiz) db.saveQuiz(r.quiz);
  }

  const isLive = (pin) => { const g = games.get(pin); return !!g && !!g.host && g.phase.t !== 'podium'; }; // a room being played with its host connected
  const api = createApi({ db, auth, isLive, images, lanAddresses, onQuizChange: gcImages });

  // ---- abuse limits ----
  const failedJoins = new Map(); // ip -> { n, until }
  const blocked = (ip) => { const f = failedJoins.get(ip); return f && f.until > Date.now() && f.n >= JOIN_FAILS_PER_MIN; };
  const failJoin = (ip) => { const now = Date.now(); const f = failedJoins.get(ip); if (!f || f.until < now) failedJoins.set(ip, { n: 1, until: now + 60_000 }); else f.n++; };

  // ---- heartbeat: one timer, only while someone is connected ----
  // Drop sockets that stopped answering (phone locked, Wi-Fi gone) so ghosts never block "everyone answered".
  // The server asks and the page answers from its message handler, which browsers do not throttle in a background tab.
  // The answers are also the incoming traffic that keeps a quiet room in a Durable Object's memory.
  let heartbeat = null;
  const beat = () => {
    const now = Date.now();
    for (const [ip, f] of failedJoins) if (f.until < now) failedJoins.delete(ip);
    for (const s of sessions) {
      if (!s.alive) { s.drop(); continue; }
      s.alive = false;
      s.socket.send('{"t":"ping"}');
    }
  };

  /** A quiz keeps one PIN for good, so at most one room per quiz exists. Opening it again replaces the previous, finished or abandoned, room. */
  function newGame(quiz) {
    const pin = quiz.pin;
    const old = games.get(pin);
    if (old) {
      clearTimeout(old.goneTimer);
      old.dispose();
      for (const p of old.players.values()) p.conn?.close();
      games.delete(pin);
    }
    const g = new Game(pin, quiz, {
      metrics,
      onEnd(summary) {
        try { g.host?.send(JSON.stringify({ t: 'saved', id: db.saveGame(summary) })); } catch (e) { console.error('saveGame failed', e); }
      },
    });
    games.set(pin, g);
    return g;
  }

  /**
   * One connected page.
   * @param socket {send(string), close(code?, reason?), terminate?()}; this object is also how a Game addresses the page
   * @returns {{message(text: string): void, closed(): void}} the caller forwards incoming text and the disconnect
   */
  function connect(socket, ip) {
    let game = null, player = null, isHost = false;
    const send = (o) => socket.send(JSON.stringify(o));
    let tokens = 30, last = Date.now(); // message budget: burst 30, then 15 per second

    function closed() {
      if (!sessions.delete(session)) return; // dropped by the heartbeat and then reported closed: count it once
      if (!sessions.size) { clearInterval(heartbeat); heartbeat = null; }
      if (player) game.leave(player, socket);
      if (isHost && game.host === socket) { // keep the room for 5 minutes in case the host just refreshed
        game.host = null;
        const g = game;
        g.goneTimer = setTimeout(() => { g.dispose(); if (games.get(g.pin) === g) games.delete(g.pin); }, HOST_GONE_MS); // never delete a newer room that reused the PIN
        g.goneTimer.unref?.();
      }
    }

    const session = {
      socket,
      alive: true,
      drop() { if (socket.terminate) socket.terminate(); else socket.close(1001, 'timeout'); closed(); }, // a dead page may never confirm the close
    };
    sessions.add(session);
    heartbeat ??= setInterval(beat, HEARTBEAT_MS);

    function message(raw) {
      session.alive = true;
      const now = Date.now();
      tokens = Math.min(30, tokens + ((now - last) / 1000) * 15); last = now;
      if (--tokens < 0) return socket.close(1008, 'rate');
      if (raw.length > MAX_MESSAGE) return socket.close(1009, 'too big');
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      switch (msg?.t) {
        case 'host': {
          if (game) return;
          if (msg.hostToken) { // resume after a refresh or network drop
            const g = games.get(String(msg.pin));
            if (!g || g.hostToken !== msg.hostToken) return send({ t: 'err', msg: 'ห้องนี้หมดอายุแล้ว' });
            clearTimeout(g.goneTimer);
            g.host?.close();
            g.host = socket; game = g; isHost = true;
            send({ t: 'hosted', pin: g.pin, hostToken: g.hostToken, title: g.quiz.title, n: g.quiz.questions.length, resumed: true });
            for (const s of g.hostSnapshot()) send(s);
            break;
          }
          if (!auth.isAuthed(msg.key)) return send({ t: 'err', msg: 'รหัสผู้จัดไม่ถูกต้อง', auth: true });
          const quiz = Number.isInteger(msg.quizId) ? db.quiz(msg.quizId) : null;
          if (!quiz) return send({ t: 'err', msg: 'ไม่พบควิซ' });
          if (!quiz.pinEnabled) return send({ t: 'err', msg: 'รหัสเข้าร่วมของควิซนี้ถูกปิดอยู่ เปิดได้ที่หน้า admin' });
          const open = games.get(quiz.pin);
          if (open && open.host && open.phase.t !== 'podium') return send({ t: 'err', msg: 'ควิซนี้มีเกมเปิดอยู่แล้วโดยผู้จัดอีกเครื่อง' });
          game = newGame(quiz);
          game.host = socket;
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
          const r = g.join(socket, msg.nick, msg.token);
          if (r.err) return send({ t: 'err', msg: r.err });
          game = g; player = r.p;
          send({ t: 'joined', pin: g.pin, token: player.id, nick: player.nick });
          for (const s of g.snapshot(player)) send(s);
          break;
        }
        case 'next': if (isHost) game.next(); break;
        case 'kick': if (isHost) game.kick(String(msg.id)); break;
        case 'pause': if (isHost) game.pause(); break;
        case 'ans': if (player) game.answer(player, msg.i, msg.c); break;
      }
    }

    return { message, closed };
  }

  return { api, connect, games, get connections() { return sessions.size; } };
}
