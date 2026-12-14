// Pure game logic. No sockets, no DB. One Game = one single-writer actor.
// Phase is a discriminated union: lobby -> countdown -> question -> reveal -> board -> (countdown | podium)
// The host may pause during countdown or question: -> paused -> countdown of the same question, which starts over.
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { DEFAULT_WINNERS } from './quiz.js';

const COUNTDOWN_MS = 3000;
const GRACE_MS = 300; // network jitter allowance after the deadline
const TALLY_MS = 250; // host-facing counters are coalesced to 4 Hz

/** Faster correct answer = more points (500..1000), plus a streak bonus (max +500). */
export function score(limitMs, elapsedMs, streakBefore) {
  const t = Math.min(elapsedMs, limitMs) / limitMs;
  return Math.round(1000 * (1 - t / 2)) + Math.min(streakBefore, 5) * 100;
}

const NICK_RE = /^[^\p{C}<>]{1,16}$/u;

export class Game {
  /**
   * @param {{id?:number,title:string,questions:{prompt:string,options:string[],correct:number[],sec:number}[]}} quiz
   * @param {{metrics?:(k:string,v:number)=>void, onEnd?:(summary:object)=>void}} hooks
   */
  constructor(pin, quiz, { metrics, onEnd } = {}) {
    this.pin = pin;
    this.quiz = quiz;
    this.metrics = metrics;
    this.onEnd = onEnd;
    this.hostToken = randomBytes(12).toString('hex');
    this.phase = { t: 'lobby' };
    this.players = new Map(); // id (== reconnect token) -> Player
    this.nicks = new Set();
    this.host = null; // conn: { send(string), close() }
    this.i = -1;
    this.connected = 0;
    this.answered = 0;
    this.openedAt = 0;
    this.deadlineAt = 0;
    this.startedAt = 0;
    this.sorted = [];
    this.dists = [];
    this.timer = null;
    this.dirty = null;
    this.recent = [];
    this.hostQ = null; // last host-facing messages, replayed to a host that reconnects
    this.revealMsg = null;
    this.boardMsg = null;
    this.podiumMsg = null;
    this.winners = new Set(); // the players named on the final screen
  }

  // ---- transport helpers (serialize once, send many) ----
  _host(obj) { this.host?.send(JSON.stringify(obj)); }
  _players(obj) {
    const s = JSON.stringify(obj);
    for (const p of this.players.values()) p.conn?.send(s);
  }
  _all(obj) { this._players(obj); this._host(obj); }
  /** The question as a phone sees it: text and the question picture, if there is one. `correct` must never appear here. */
  _playerQ(q, ms) {
    const m = { t: 'q', i: this.i, opts: q.options.length, prompt: q.prompt, options: q.options, ms };
    if (q.image) m.image = q.image; // only when there is one, so a text quiz sends no extra bytes
    return m;
  }
  _stamp(o) { if (this.metrics) o.ts = Date.now(); return o; }
  _lobbyMsg() { return { t: 'lobby', count: this.players.size, recent: this.recent }; }
  /** Who is in the room, for the two host screens that show it. Decided when it is sent, so a join never pulls the host out of a question. */
  _hostRoom() {
    if (this.phase.t === 'lobby') this._host(this._lobbyMsg());
    else if (this.phase.t === 'paused') this._host(this._pausedMsg());
  }
  _pausedMsg() { return { t: 'paused', i: this.i, n: this.quiz.questions.length, count: this.players.size, online: this.connected }; }

  // ---- membership ----
  join(conn, rawNick, token) {
    let p = token && this.players.get(token);
    if (p) {
      if (p.conn) p.conn.close(); else this.connected++;
      p.conn = conn;
    } else {
      const nick = String(rawNick ?? '').trim();
      if (!NICK_RE.test(nick)) return { err: 'ชื่อต้องยาว 1-16 ตัวอักษร' };
      const key = nick.toLowerCase();
      if (this.nicks.has(key)) return { err: 'ชื่อนี้มีคนใช้แล้ว' };
      this.nicks.add(key);
      p = { id: randomBytes(8).toString('hex'), nick, score: 0, streak: 0, choice: -1, ms: 0, rank: 0, gain: 0, na: true, last: null, answers: [], conn };
      this.players.set(p.id, p);
      this.connected++;
      this.recent.push({ id: p.id, nick });
      if (this.recent.length > 12) this.recent.shift();
    }
    this._dirty(() => this._hostRoom());
    return { p };
  }

  leave(p, conn) {
    if (p.conn !== conn) return; // already replaced by a reconnect
    p.conn = null;
    this.connected--;
    if (this.phase.t === 'question' && this.connected > 0 && this.answered >= this.connected) this._close();
    if (this.phase.t === 'paused') this._dirty(() => this._hostRoom());
  }

  /** Host removes a player. Lobby only, so scores and rankings never change under anyone. */
  kick(id) {
    const p = this.players.get(id);
    if (!p || this.phase.t !== 'lobby') return;
    if (p.conn) { p.conn.send(JSON.stringify({ t: 'kicked' })); p.conn.close(); this.connected--; p.conn = null; }
    this.players.delete(id);
    this.nicks.delete(p.nick.toLowerCase());
    this.recent = this.recent.filter((r) => r.id !== id);
    this._host(this._lobbyMsg());
  }

  /** What a (re)joining player needs to see right now. */
  snapshot(p) {
    const ph = this.phase.t;
    if (ph === 'countdown') return [{ t: 'cd', i: this.i, n: this.quiz.questions.length, sec: 1 }];
    if (ph === 'question') {
      const q = this.quiz.questions[this.i];
      return [{ ...this._playerQ(q, Math.max(0, this.deadlineAt - performance.now())), done: p.choice >= 0 }];
    }
    if (ph === 'reveal' || ph === 'board') return p.last ? [JSON.parse(p.last)] : [];
    if (ph === 'podium') return [this._endMsg(p)];
    if (ph === 'paused') return [{ t: 'paused', i: this.i }];
    return [{ t: 'lobby' }];
  }

  /** What a host that reconnected needs to see right now. */
  hostSnapshot() {
    switch (this.phase.t) {
      case 'lobby': return [this._lobbyMsg()];
      case 'countdown': return [{ t: 'cd', i: this.i, n: this.quiz.questions.length, sec: 1 }];
      case 'question': return [{ ...this.hostQ, ms: Math.max(0, this.deadlineAt - performance.now()), total: this.connected }, { t: 'tally', answered: this.answered, total: this.connected }];
      case 'reveal': return [this.revealMsg];
      case 'board': return [this.boardMsg];
      case 'podium': return [this.podiumMsg];
      case 'paused': return [this._pausedMsg()];
    }
  }

  // ---- host commands ----
  next() {
    switch (this.phase.t) {
      case 'lobby': if (this.players.size) this._countdown(0); break;
      case 'question': this._close(); break; // host skip
      case 'reveal': this._board(); break;
      case 'board': (this.i >= this.quiz.questions.length - 1) ? this._podium() : this._countdown(this.i + 1); break;
      case 'paused': this._countdown(this.i); break; // resume: the interrupted question starts over
    }
  }

  /**
   * Host stops the game in the middle of a question (or its countdown), so people can (re)join.
   * Answers already given to this question are thrown away: nobody scored on it yet, and everyone starts it again together.
   */
  pause() {
    if (this.phase.t !== 'question' && this.phase.t !== 'countdown') return;
    clearTimeout(this.timer);
    clearTimeout(this.dirty); this.dirty = null; // a tally still waiting would hold back room updates
    this.answered = 0;
    for (const p of this.players.values()) { p.choice = -1; p.ms = 0; }
    this.phase = { t: 'paused' };
    this._players({ t: 'paused', i: this.i });
    this._host(this._pausedMsg());
  }

  // ---- player command ----
  answer(p, qi, c) {
    if (this.phase.t !== 'question' || qi !== this.i || p.choice >= 0) return;
    const now = performance.now();
    const q = this.quiz.questions[this.i];
    if (now > this.deadlineAt + GRACE_MS || !Number.isInteger(c) || c < 0 || c >= q.options.length) return;
    p.choice = c;
    p.ms = Math.min(now - this.openedAt, q.sec * 1000);
    this.answered++;
    this._dirty(() => this._host({ t: 'tally', answered: this.answered, total: this.connected }));
    if (this.answered >= this.connected) this._close();
  }

  // ---- phases ----
  _countdown(i) {
    if (i === 0) this.startedAt = Date.now();
    this.i = i;
    this.phase = { t: 'countdown' };
    this._all({ t: 'cd', i, n: this.quiz.questions.length, sec: COUNTDOWN_MS / 1000 });
    const q = this.quiz.questions[i];
    const pics = [q.image, ...(q.optionImages ?? [])].filter(Boolean);
    if (pics.length) this._host({ t: 'preload', images: pics }); // lets the host screen fetch the pictures before the question opens
    if (q.image) this._players({ t: 'preload', images: [q.image] }); // phones fetch the question picture during the countdown too, so it is there when the question opens
    this._after(COUNTDOWN_MS, () => this._open());
  }

  _open() {
    const q = this.quiz.questions[this.i];
    const ms = q.sec * 1000;
    this.phase = { t: 'question' };
    this.answered = 0;
    for (const p of this.players.values()) p.choice = -1;
    this.openedAt = performance.now();
    this.deadlineAt = this.openedAt + ms;
    const t0 = performance.now();
    // Players get the question, its picture and the option text, never the answer. One shared message, serialized once.
    this._players(this._stamp(this._playerQ(q, ms)));
    // Option pictures go to the host screen only.
    this.hostQ = { t: 'q', i: this.i, n: this.quiz.questions.length, prompt: q.prompt, image: q.image ?? null, options: q.options, optionImages: q.optionImages ?? q.options.map(() => null), ms, total: this.connected };
    this._host(this.hostQ);
    this.metrics?.('questionSendMs', performance.now() - t0);
    this._after(ms + GRACE_MS, () => this._close());
  }

  _close() {
    if (this.phase.t !== 'question') return;
    clearTimeout(this.timer);
    const t0 = performance.now();
    const q = this.quiz.questions[this.i];
    const lim = q.sec * 1000;
    const dist = new Array(q.options.length).fill(0);
    for (const p of this.players.values()) {
      const answered = p.choice >= 0;
      if (answered) dist[p.choice]++;
      p.gain = 0;
      p.na = !answered;
      if (answered && q.correct.includes(p.choice)) {
        p.gain = score(lim, p.ms, p.streak);
        p.streak++;
        p.score += p.gain;
      } else {
        p.streak = 0;
      }
      p.answers[this.i] = answered ? [p.choice, Math.round(p.ms), p.gain] : null;
    }
    this.dists[this.i] = dist;
    this.sorted = [...this.players.values()].sort((a, b) => b.score - a.score);
    let r = 0;
    this.sorted.forEach((p, k) => { if (k === 0 || p.score !== this.sorted[k - 1].score) r = k + 1; p.rank = r; });
    this.phase = { t: 'reveal' };
    const t1 = performance.now();
    const total = this.players.size;
    for (const p of this.players.values()) {
      p.last = JSON.stringify({ t: 'you', ok: p.gain > 0, na: p.na, pts: p.gain, score: p.score, rank: p.rank, streak: p.streak, of: total });
      p.conn?.send(p.last);
    }
    this._players(this._stamp({ t: 'reveal', i: this.i, correct: q.correct, dist }));
    this.revealMsg = { t: 'reveal', i: this.i, correct: q.correct, dist, prompt: q.prompt, image: q.image ?? null }; // host also needs the prompt after a reconnect
    this._host(this.revealMsg);
    this.metrics?.('revealComputeMs', t1 - t0);
    this.metrics?.('revealSendMs', performance.now() - t1);
  }

  _board() {
    this.phase = { t: 'board' };
    this.boardMsg = { t: 'board', i: this.i, n: this.quiz.questions.length, top: this.sorted.slice(0, 5).map((p) => ({ nick: p.nick, score: p.score, streak: p.streak })) };
    this._host(this.boardMsg);
  }

  _podium() {
    this.phase = { t: 'podium' };
    // A tie at the last place goes to whoever joined first, so the list is never longer than the number of prizes.
    const top = this.sorted.slice(0, this.quiz.winners ?? DEFAULT_WINNERS);
    this.winners = new Set(top);
    this.podiumMsg = { t: 'podium', top: top.map((p) => ({ rank: p.rank, nick: p.nick, score: p.score })), of: this.players.size };
    this._host(this.podiumMsg);
    for (const p of this.players.values()) p.conn?.send(JSON.stringify(this._endMsg(p)));
    this.onEnd?.(this.summary());
  }

  _endMsg(p) { return { t: 'end', rank: p.rank, score: p.score, of: this.players.size, win: this.winners.has(p) }; }

  /** Everything worth keeping after the game. Plain data, no connections. */
  summary() {
    return {
      pin: this.pin,
      quizId: this.quiz.id ?? null,
      title: this.quiz.title,
      startedAt: this.startedAt,
      endedAt: Date.now(),
      questions: this.quiz.questions.map((q, k) => ({ prompt: q.prompt, options: q.options, correct: q.correct, sec: q.sec, dist: this.dists[k] ?? null })),
      players: this.sorted.map((p) => ({
        nick: p.nick, rank: p.rank, score: p.score,
        correct: p.answers.reduce((n, a) => n + (a && a[2] > 0 ? 1 : 0), 0),
        answers: this.quiz.questions.map((_, k) => p.answers[k] ?? null), // [choice, ms, points] or null
      })),
    };
  }

  // ---- timers: one per game, never per player ----
  _after(ms, fn) { clearTimeout(this.timer); this.timer = setTimeout(fn, ms); }
  _dirty(fn) { if (!this.dirty) this.dirty = setTimeout(() => { this.dirty = null; fn(); }, TALLY_MS); }
  dispose() { clearTimeout(this.timer); clearTimeout(this.dirty); }
}
