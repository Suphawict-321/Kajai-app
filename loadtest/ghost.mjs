// A client that never answers pings must be dropped by the server within ~60s; a normal client must stay.
import WebSocket from 'ws';
const KEY = process.env.KEY || '';
const t0 = Date.now();
const mk = (opts) => new Promise((res) => { const ws = new WebSocket('ws://127.0.0.1:3000/ws', opts); const q = []; ws.on('message', (r) => q.push(JSON.parse(r))); ws.on('open', () => res({ ws, q, closedAt: new Promise((c) => ws.on('close', () => c(Date.now() - t0))) })); });
const quizId = (await (await fetch('http://127.0.0.1:3000/api/quizzes', { headers: { 'x-key': KEY } })).json())[0].id;
const host = await mk(); host.ws.send(JSON.stringify({ t: 'host', quizId, key: KEY })); await new Promise((r) => setTimeout(r, 150));
const pin = host.q.find((m) => m.t === 'hosted').pin;
const ghost = await mk({ autoPong: false }), live = await mk();
ghost.ws.send(JSON.stringify({ t: 'join', pin, nick: 'ghost' })); live.ws.send(JSON.stringify({ t: 'join', pin, nick: 'live' }));
const ghostClosed = await Promise.race([ghost.closedAt, new Promise((r) => setTimeout(() => r(null), 75_000))]);
const liveOpen = live.ws.readyState === WebSocket.OPEN;
console.log({ ghostClosedAfterMs: ghostClosed, liveStillOpen: liveOpen });
process.exit(ghostClosed && ghostClosed <= 70_000 && liveOpen ? 0 : 1);
