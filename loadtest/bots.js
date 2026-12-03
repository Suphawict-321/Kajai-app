// Child process: owns `count` bot players. Reports delivery latency of server broadcasts.
import WebSocket from 'ws';

const [pin, portsCsv, countStr, tag] = process.argv.slice(2);
const ports = portsCsv.split(',');
const count = +countStr;
const lat = { q: {}, reveal: {} }; // index -> number[]
let joined = 0, errors = 0, open = 0;

function bot(k) {
  const ws = new WebSocket(`ws://127.0.0.1:${ports[k % ports.length]}/ws`, { perMessageDeflate: false });
  ws.on('open', () => { open++; ws.send(JSON.stringify({ t: 'join', pin, nick: `${tag}-${k}` })); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    switch (m.t) {
      case 'ping': ws.send('{"t":"pong"}'); break;
      case 'joined': if (++joined === count) process.send({ ready: true }); break;
      case 'err': errors++; break;
      case 'q':
        if (m.ts) (lat.q[m.i] ??= []).push(Date.now() - m.ts);
        setTimeout(() => ws.send(JSON.stringify({ t: 'ans', i: m.i, c: (Math.random() * m.opts) | 0 })), 200 + Math.random() * 2800);
        break;
      case 'reveal': break;
      case 'you': break;
      case 'end': if (++ended === count) process.send({ done: true, lat, errors }); break;
    }
  });
  ws.on('error', () => { errors++; });
}
let ended = 0;

// ramp: macOS caps the accept queue at kern.ipc.somaxconn (128) per listening port. Bursts above it
// drop SYNs, and each drop costs a 1s+ retransmit. Keep (procs x batch / ports) well under 128.
let k = 0;
const tick = setInterval(() => {
  for (let j = 0; j < 40 && k < count; j++) bot(k++);
  if (k >= count) clearInterval(tick);
}, 50);
