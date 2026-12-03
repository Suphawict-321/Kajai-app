// Behavior check: a player who drops mid-question can rejoin with their token, keeps the clock and score, and can still answer.
import WebSocket from 'ws';
const PORT = process.env.PORT || 3000;
const KEY = process.env.KEY || '';
const open = () => new Promise((res) => { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`); const q = []; ws.on('message', (r) => { const m = JSON.parse(r); if (m.t === 'ping') ws.send('{"t":"pong"}'); else q.push(m); }); ws.on('open', () => res({ ws, q })); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (c, o) => c.ws.send(JSON.stringify(o));
const find = (c, t) => c.q.find((m) => m.t === t);

const quizId = (await (await fetch(`http://127.0.0.1:${PORT}/api/quizzes`, { headers: { 'x-key': KEY } })).json())[0].id;
const host = await open(); send(host, { t: 'host', quizId, key: KEY }); await wait(100);
const pin = find(host, 'hosted').pin;
const a = await open(); send(a, { t: 'join', pin, nick: 'alice' });
const b = await open(); send(b, { t: 'join', pin, nick: 'bob' }); await wait(100);
const token = find(a, 'joined').token;
send(host, { t: 'next' }); await wait(3500);           // countdown -> question 0 open
const q0 = find(a, 'q'); a.ws.close(); await wait(800); // alice drops for 0.8s
const a2 = await open(); send(a2, { t: 'join', pin, nick: 'alice', token }); await wait(150);
const snap = find(a2, 'q');
send(a2, { t: 'ans', i: 0, c: 1 }); send(b, { t: 'ans', i: 0, c: 1 }); await wait(500); // both answer -> early close
const you = find(a2, 'you');
const dup = await open(); send(dup, { t: 'join', pin, nick: 'ALICE' }); await wait(100);
const checks = {
  'rejoined with same identity': find(a2, 'joined')?.token === token,
  'snapshot shows remaining time < original': snap && snap.ms < q0.ms && snap.ms > q0.ms - 2500,
  'snapshot not marked answered': snap && snap.done === false,
  'snapshot carries the same question text as the live message': snap && snap.prompt === q0.prompt && snap.options?.join() === q0.options?.join() && snap.prompt.length > 0,
  'snapshot never carries the answer': snap && !JSON.stringify(snap).includes('correct'),
  'answer accepted after rejoin (scored)': you?.ok === true && you.pts > 0,
  'duplicate nickname rejected': find(dup, 'err')?.msg?.includes('ชื่อนี้'),
};
console.log(checks); process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
