// Run every check, each against a fresh server with an empty database that is thrown away afterwards.
//   node loadtest/suite.mjs node     the Node server (server/server.js)
//   node loadtest/suite.mjs cloud    the Cloudflare Worker, locally in `wrangler dev`
// Add test names to run only those:  node loadtest/suite.mjs cloud phase1 ghost
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = process.env.PORT || '3100';
const KEY = 'secret';
const [target = 'node', ...only] = process.argv.slice(2);
const TESTS = { units: null, phase1: ['phase1.mjs'], phase2: ['phase2.mjs'], phase3: ['phase3.mjs'], reconnect: ['reconnect.mjs'], ghost: ['ghost.mjs'], load: ['run.js', '200', PORT, '2'] };
const SERVERS = {
  node: (dir, metrics) => [process.execPath, ['--no-warnings', 'server/server.js'], { PORT, DATA_DIR: dir, HOST_KEY: KEY, ...(metrics && { METRICS: '1' }) }],
  cloud: (dir, metrics) => ['node_modules/.bin/wrangler', ['dev', '--port', PORT, '--ip', '127.0.0.1', '--persist-to', dir, '--var', `HOST_KEY:${KEY}`, ...(metrics ? ['--var', 'METRICS:1'] : []), '--show-interactive-dev-session=false'], { WRANGLER_SEND_METRICS: 'false' }],
};
if (!SERVERS[target]) throw new Error('target must be "node" or "cloud"');

const up = () => fetch(`http://127.0.0.1:${PORT}/api/auth`).then((r) => r.ok, () => false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, env) => new Promise((res) => {
  let out = '';
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env } });
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => res({ code, out }));
});

async function startServer(dir, metrics) {
  if (await up()) throw new Error(`something already listens on port ${PORT}; set PORT to a free one`);
  const [cmd, args, env] = SERVERS[target](dir, metrics);
  const log = fs.openSync(path.join(dir, 'server.log'), 'w');
  const server = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', log, log], detached: true });
  const stop = async () => {
    try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already gone */ } // the group: wrangler starts children
    for (let i = 0; i < 50 && await up(); i++) await sleep(100);
  };
  for (let i = 0; i < 150; i++) { if (await up()) return { stop }; await sleep(200); }
  await stop();
  throw new Error(`server did not start:\n${fs.readFileSync(path.join(dir, 'server.log'), 'utf8')}`);
}

let failed = 0;
for (const name of only.length ? only : Object.keys(TESTS)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kajai-'));
  const server = TESTS[name] && await startServer(dir, name === 'load'); // metrics add fields to messages, so only the load test turns them on
  const [file, ...args] = TESTS[name] ?? ['units.mjs'];
  const { code, out } = await run(process.execPath, ['--no-warnings', `loadtest/${file}`, ...args], { PORT, KEY, SCRATCH: dir });
  if (server) await server.stop();
  const passed = (out.match(/: true/g) ?? []).length;
  console.log(`${code === 0 ? 'pass' : 'FAIL'}  ${name}${passed ? `  (${passed} checks)` : ''}`);
  if (code !== 0 || name === 'ghost' || name === 'load') console.log(out.trim().split('\n').filter((l) => !l.endsWith(': true,')).join('\n'));
  if (code !== 0) { failed++; if (server) console.log('--- server log\n' + fs.readFileSync(path.join(dir, 'server.log'), 'utf8').slice(-3000)); }
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
