// Fixed PIN per quiz, results-only after the game, admin switches. Needs a running server.
//   PORT=3100 DATA_DIR=<temp> HOST_KEY=secret node server/server.js      then      PORT=3100 KEY=secret node loadtest/phase2.mjs
import WebSocket from 'ws';

const KEY = process.env.KEY || '';
const BASE = `127.0.0.1:${process.env.PORT || 3000}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const http = (p, o = {}) => fetch(`http://${BASE}${p}`, { ...o, headers: { 'x-key': KEY, 'content-type': 'application/json', ...(o.headers ?? {}) } });
const open = () => new Promise((res) => { const ws = new WebSocket(`ws://${BASE}/ws`); const q = []; ws.on('message', (r) => { const m = JSON.parse(r); if (m.t === 'ping') ws.send('{"t":"pong"}'); else q.push(m); }); ws.on('open', () => res({ ws, q, closed: new Promise((c) => ws.on('close', c)) })); });
const send = (c, o) => c.ws.send(JSON.stringify(o));
const last = (c, t) => [...c.q].reverse().find((m) => m.t === t);
const checks = {};
const one = { questions: [{ prompt: 'p', options: ['ถูก', 'ผิด'], correct: [0], sec: 5 }] };
const mk = async (title) => (await (await http('/api/quizzes', { method: 'POST', body: JSON.stringify({ title, ...one }) })).json()).id;
const info = async (id) => (await (await http('/api/quizzes')).json()).find((q) => q.id === id);
const patch = (id, body) => http(`/api/quizzes/${id}/pin`, { method: 'PATCH', body: JSON.stringify(body) });
const hostOf = async (quizId) => { const h = await open(); send(h, { t: 'host', quizId, key: KEY }); await wait(120); return h; };
const joinAs = async (pin, nick, token) => { const c = await open(); send(c, { t: 'join', pin, nick, token }); await wait(150); return c; };

const A = await mk('Quiz A'), B = await mk('Quiz B');
const pinA = (await info(A)).pin, pinB = (await info(B)).pin;
checks['two quizzes have different 6-digit PINs'] = /^\d{6}$/.test(pinA) && /^\d{6}$/.test(pinB) && pinA !== pinB;

// --- the PIN is the same every time the quiz is hosted
let h1 = await hostOf(A);
checks['hosting uses the quiz PIN, not a random one'] = last(h1, 'hosted')?.pin === pinA;
checks['a second host cannot take a quiz that is already open'] = !!last(await hostOf(A), 'err');
checks['players cannot join before they are let in: wrong PIN is not found'] = (await joinAs('000000', 'x')).q.at(-1).msg.includes('ไม่พบ');

// --- play to the podium
const alice = await joinAs(pinA, 'alice'), bob = await joinAs(pinA, 'bob');
const tokenA = last(alice, 'joined').token;
send(h1, { t: 'next' }); await wait(3500);
send(alice, { t: 'ans', i: 0, c: 0 }); send(bob, { t: 'ans', i: 0, c: 1 }); await wait(400);
send(h1, { t: 'next' }); await wait(150); send(h1, { t: 'next' }); await wait(500); // reveal -> board -> podium
checks['game finished and was saved'] = Number.isInteger(last(h1, 'saved')?.id);

// --- after the game
const carol = await joinAs(pinA, 'carol');
const res = last(carol, 'results');
checks['new player entering the PIN after the game sees the ranking'] = res?.players?.map((p) => p.nick).join() === 'alice,bob' && !last(carol, 'joined');
checks['results show rank, score and correct count only'] = Object.keys(res.players[0]).sort().join() === 'correct,nick,rank,score' && !JSON.stringify(res).includes('prompt');
checks['player who was in the game can still reconnect'] = !!last(await joinAs(pinA, 'alice', tokenA), 'joined');

await patch(A, { resultsPublic: false });
checks['results switched off: player is told the game is over'] = (await joinAs(pinA, 'carol')).q.at(-1).msg === 'เกมนี้จบแล้ว';
await patch(A, { resultsPublic: true, enabled: false });
checks['PIN switched off: new player gets the same answer as for an unknown PIN'] = (await joinAs(pinA, 'carol')).q.at(-1).msg === (await joinAs('000000', 'carol')).q.at(-1).msg;
checks['PIN switched off: the host cannot open the quiz'] = (await hostOf(A)).q.at(-1).msg.includes('ปิดอยู่');
checks['PIN switched off: a player already in the game may reconnect'] = !!last(await joinAs(pinA, 'alice', tokenA), 'joined');
await patch(A, { enabled: true });

// --- a finished room does not block the next session, a live one does, regenerate respects both
const h2 = await hostOf(A); // h1 is at the podium, so this replaces it
checks['quiz can be hosted again after the game ended, same PIN'] = last(h2, 'hosted')?.pin === pinA;
checks['listing marks the quiz as live'] = (await info(A)).live === true;
checks['regenerate is refused while a game is open'] = (await patch(A, { regenerate: true })).status === 409;
h2.ws.close(); await wait(250);
checks['listing no longer says live once the host is gone'] = (await info(A)).live === false;
const rg = await (await patch(A, { regenerate: true })).json();
checks['regenerate works when nothing is live and returns a new PIN'] = /^\d{6}$/.test(rg.pin) && rg.pin !== pinA;
checks['old PIN is dead after regenerate'] = (await joinAs(pinA, 'carol')).q.at(-1).msg.includes('ไม่พบ');
checks['host now opens the quiz under the new PIN'] = last(await hostOf(A), 'hosted')?.pin === rg.pin;

// --- quizzes are independent
const hb = await hostOf(B);
checks['another quiz can be open at the same time with its own PIN'] = last(hb, 'hosted')?.pin === pinB;
const hc = await mk('Quiz C'); const pinC = (await info(hc)).pin;
checks['PIN of a quiz nobody has opened yet: wait, not found'] = (await joinAs(pinC, 'dave')).q.at(-1).msg.includes('ยังไม่เริ่ม');

console.log(checks);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
