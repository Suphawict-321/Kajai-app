// Behavior checks for Phase 1 against a live server. Run the server with HOST_KEY=secret, then:  KEY=secret node loadtest/phase1.mjs
import WebSocket from 'ws';

const KEY = process.env.KEY || '';
const BASE = `127.0.0.1:${process.env.PORT || 3000}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const http = (p, o = {}) => fetch(`http://${BASE}${p}`, { ...o, headers: { 'x-key': KEY, ...(o.headers ?? {}) } });
const open = () => new Promise((res) => { const ws = new WebSocket(`ws://${BASE}/ws`); const q = []; ws.on('message', (r) => { const m = JSON.parse(r); if (m.t === 'ping') ws.send('{"t":"pong"}'); else q.push(m); }); ws.on('open', () => res({ ws, q, closed: new Promise((c) => ws.on('close', (code) => c(code))) })); });
const send = (c, o) => c.ws.send(JSON.stringify(o));
const find = (c, t) => c.q.find((m) => m.t === t);
const findLast = (c, t) => [...c.q].reverse().find((m) => m.t === t);
const checks = {};

const quizId = (await (await http('/api/quizzes')).json())[0].id;
const nQuestions = (await (await http(`/api/quizzes/${quizId}`)).json()).questions.length;

// --- auth on the websocket
const bad = await open(); send(bad, { t: 'host', quizId, key: 'wrong' }); await wait(100);
checks['ws host with wrong key is refused (only when HOST_KEY is set)'] = KEY ? find(bad, 'err')?.auth === true : true;

// --- room with host, alice, bob, carol
let host = await open(); send(host, { t: 'host', quizId, key: KEY }); await wait(100);
const { pin, hostToken } = find(host, 'hosted');
const join = async (nick) => { const c = await open(); send(c, { t: 'join', pin, nick }); await wait(60); return c; };
const alice = await join('alice'), bob = await join('bob'), carol = await join('carol');
await wait(400);
const lobby = findLast(host, 'lobby');
checks['lobby lists three players with ids'] = lobby?.count === 3 && lobby.recent.every((p) => p.id);

// --- kick
const carolId = lobby.recent.find((p) => p.nick === 'carol').id;
send(host, { t: 'kick', id: carolId }); await wait(200);
checks['kicked player is told and disconnected'] = !!find(carol, 'kicked') && (await Promise.race([carol.closed, wait(500)])) !== undefined;
checks['lobby count drops to 2 after kick'] = findLast(host, 'lobby')?.count === 2;
const carol2 = await join('carol');
checks['kicked nickname can be reused'] = !!find(carol2, 'joined');
send(host, { t: 'kick', id: find(carol2, 'joined').token }); await wait(100); // remove again so the game has exactly alice and bob

// --- host drops mid-question and resumes
send(host, { t: 'next' }); await wait(3500);
const q0 = find(host, 'q');
host.ws.close(); await wait(700);
host = await open(); send(host, { t: 'host', pin, hostToken }); await wait(200);
const snap = find(host, 'q');
checks['host resumes with same room'] = find(host, 'hosted')?.resumed === true && find(host, 'hosted').pin === pin;
checks['resumed host sees the question with less time left'] = snap?.prompt === q0.prompt && snap.ms < q0.ms && snap.ms > q0.ms - 2500;
const stranger = await open(); send(stranger, { t: 'host', pin, hostToken: 'nope' }); await wait(100);
checks['host resume with a wrong token is refused'] = !!find(stranger, 'err');

// --- play every question; alice always answers correctly, bob always wrong
const quiz = await (await http(`/api/quizzes/${quizId}`)).json();
for (let k = 0; k < nQuestions; k++) {
  if (k > 0) { send(host, { t: 'next' }); await wait(3500); } // board -> countdown -> question
  const right = quiz.questions[k].correct[0], wrong = (right + 1) % quiz.questions[k].options.length;
  send(alice, { t: 'ans', i: k, c: right }); send(bob, { t: 'ans', i: k, c: wrong });
  await wait(400);
  if (k === 0) checks['reveal after resume carries the prompt for the host'] = !!findLast(host, 'reveal')?.prompt;
  send(host, { t: 'next' }); await wait(150); // reveal -> board
}
send(host, { t: 'next' }); await wait(600); // board -> podium
const saved = find(host, 'saved');
checks['host is told the result was saved'] = Number.isInteger(saved?.id);

// --- the saved game
const g = await (await http(`/api/games/${saved.id}`)).json();
checks['saved game has two ranked players'] = g.results.length === 2 && g.results[0].nick === 'alice' && g.results[0].rank === 1 && g.results[1].nick === 'bob';
checks['alice got every question right, bob none'] = g.results[0].correct === nQuestions && g.results[1].correct === 0;
checks['per-question answer distribution is stored'] = g.questions.every((q) => q.dist.reduce((a, b) => a + b, 0) === 2);
const csvBytes = Buffer.from(await (await http(`/api/games/${saved.id}.csv`)).arrayBuffer()); // fetch().text() would strip the BOM
checks['CSV has BOM, header, and one row per player'] = csvBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) && csvBytes.toString('utf8').trim().split('\r\n').length === 3;

// --- abuse limits
const typo = await open(); // an honest office: 20 people mistype the PIN once each. Nobody is locked out.
for (let i = 0; i < 20; i++) { send(typo, { t: 'join', pin: '000000', nick: 'x' }); await wait(5); }
await wait(100);
checks['20 wrong PINs from one IP are not blocked'] = typo.q.every((m) => !m.msg.includes('บ่อยเกินไป'));
let scanner;
for (let i = 0; i < 4; i++) { scanner = await open(); for (let k = 0; k < 16; k++) { send(scanner, { t: 'join', pin: '000000', nick: 'x' }); await wait(5); } } // 4 sockets x 16, stays under the per-socket message budget
await wait(100);
checks['after 60 wrong PINs from one IP, further tries are rate limited'] = scanner.q.at(-1).msg.includes('บ่อยเกินไป');
const flood = await open();
for (let i = 0; i < 80; i++) send(flood, { t: 'ans', i: 0, c: 0 });
checks['message flood closes the socket'] = (await Promise.race([flood.closed, wait(1000)])) === 1008;

console.log(checks);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
