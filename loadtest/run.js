// Usage: METRICS=1 PORTS=3000,3001,3002 node server/server.js   (terminal 1)
//        node loadtest/run.js <players> <ports csv> [procs]        (terminal 2; add KEY=<HOST_KEY> if the server has one)
import { fork } from 'node:child_process';
import WebSocket from 'ws';

const N = +(process.argv[2] || 1000);
const ports = (process.argv[3] || '3000').split(',');
const PROCS = +(process.argv[4] || 4);
const base = `http://127.0.0.1:${ports[0]}`;
const KEY = process.env.KEY || '';
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN; };
const metrics = () => fetch(`${base}/metrics`).then((r) => r.json());

const baseline = await metrics(); // also resets the loop-delay window
const host = new WebSocket(`ws://127.0.0.1:${ports[0]}/ws`);
const send = (o) => host.send(JSON.stringify(o));
await new Promise((r) => host.on('open', r));
const quizId = (await (await fetch(`${base}/api/quizzes`, { headers: { 'x-key': KEY } })).json())[0].id;
host.on('message', (raw) => { if (JSON.parse(raw).t === 'ping') send({ t: 'pong' }); });
send({ t: 'host', quizId, key: KEY });
const pin = await new Promise((r) => host.on('message', (raw) => { const m = JSON.parse(raw); if (m.t === 'hosted') r(m.pin); }));
console.log(`game ${pin}: spawning ${N} bots over ${PROCS} procs, ports ${ports.join(',')}`);

const t0 = Date.now();
const per = Math.ceil(N / PROCS);
let ready = 0, finished = 0;
const results = [];
const kids = Array.from({ length: PROCS }, (_, k) => {
  const n = Math.min(per, N - k * per);
  const kid = fork(new URL('./bots.js', import.meta.url), [pin, ports.join(','), String(n), `p${k}`]);
  kid.on('message', (m) => { if (m.ready) ready++; if (m.done) { results.push(m); finished++; } });
  return kid;
});

let lobbyCount = 0, qNo = 0;
const rows = [];
host.on('message', async (raw) => {
  const m = JSON.parse(raw);
  if (m.t === 'lobby') lobbyCount = m.count;
  if (m.t === 'reveal') {
    await new Promise((r) => setTimeout(r, 300));
    rows.push({ q: m.i + 1, ...(await metrics()) });
    send({ t: 'next' });
  }
  if (m.t === 'board') send({ t: 'next' });
  if (m.t === 'podium') setTimeout(finish, 1500);
});

while (!(ready === PROCS && lobbyCount >= N)) {
  await new Promise((r) => setTimeout(r, 200));
  if (Date.now() - t0 > 120_000) { console.log(`join timeout: ready=${ready}/${PROCS} lobby=${lobbyCount}/${N}`); kids.forEach((k) => k.kill()); process.exit(1); }
}
const joinS = ((Date.now() - t0) / 1000).toFixed(1);
const afterJoin = await metrics();
console.log(`joined ${lobbyCount}/${N} in ${joinS}s · server rss ${afterJoin.rssMB} MB (+${((afterJoin.rssMB - baseline.rssMB) * 1024 / N).toFixed(1)} KB/conn over baseline ${baseline.rssMB} MB) · conns ${afterJoin.conns}`);
send({ t: 'next' });

async function finish() {
  while (finished < PROCS) await new Promise((r) => setTimeout(r, 200));
  console.log('\nq | q-broadcast delivery ms (p50 / p99 / max) | server: sendMs  revealComputeMs  revealSendMs  loopP99  loopMax  rssMB');
  for (const row of rows) {
    const arr = results.flatMap((r) => r.lat.q[row.q - 1] ?? []);
    console.log(`${row.q} | ${pct(arr, 50)} / ${pct(arr, 99)} / ${Math.max(...arr)}  (n=${arr.length}) | ${row.questionSendMs?.toFixed(0)}  ${row.revealComputeMs?.toFixed(0)}  ${row.revealSendMs?.toFixed(0)}  ${row.loopP99Ms}  ${row.loopMaxMs}  ${row.rssMB}`);
  }
  console.log(`errors: ${results.reduce((s, r) => s + r.errors, 0)}`);
  kids.forEach((k) => k.kill());
  process.exit(0);
}
