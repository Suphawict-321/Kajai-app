// The Cloudflare way to run Kajai. Cloudflare serves public/ itself (wrangler.jsonc); this Worker gets only the paths
// that need the game, and hands them all to one Durable Object, so every room lives in the same memory just as it does
// in server.js. Its SQLite holds quizzes, results and pictures.
import { DurableObject } from 'cloudflare:workers';
import { createApp, SECURITY_HEADERS } from './app.js';
import { createRepo } from './repo.js';
import { createSqlImages } from './sql-images.js';
import { IMAGE_TYPES } from './image-rules.js';
import seed from '../quiz.json';

const driver = (storage) => ({
  exec: (script) => { storage.sql.exec(script); },
  all: (query, ...args) => storage.sql.exec(query, ...args).toArray(),
  tx: (fn) => storage.transactionSync(fn),
});

const notFound = () => new Response('not found', { status: 404, headers: SECURITY_HEADERS });

/** The request body, refused with Error('too large') as soon as it passes `limit`. */
async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = driver(ctx.storage);
    this.metrics = {};
    this.images = createSqlImages(sql);
    this.app = createApp({
      db: createRepo(sql),
      images: this.images,
      seed,
      hostKey: env.HOST_KEY || '',
      openWhenUnset: false, // on the internet, no key means nobody can host or edit
      metrics: env.METRICS ? (k, v) => { this.metrics[k] = v; } : null,
    });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/ws') return this.openSocket(request);
    if (pathname.startsWith('/img/')) { // quiz pictures: the 64-hex name is the only way to reach one
      const name = pathname.slice(5), data = this.images.read(name);
      if (!data) return notFound();
      return new Response(data, { headers: { ...SECURITY_HEADERS, 'content-type': IMAGE_TYPES[name.split('.')[1]], 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    if (pathname === '/metrics' && this.env.METRICS) return Response.json({ conns: this.app.connections, games: this.app.games.size, ...this.metrics });
    const out = await this.app.api({ method: request.method, path: pathname, key: request.headers.get('x-key') ?? undefined, body: (limit) => readBody(request, limit) });
    return out ? new Response(out.body, { status: out.status, headers: { ...SECURITY_HEADERS, ...out.headers } }) : notFound();
  }

  openSocket(request) {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept(); // not the hibernation API: a room is live state, so the object has to stay in memory
    // A Worker socket throws when used after it closed. One page that just left must not stop a broadcast to the rest.
    const socket = {
      send: (text) => { try { server.send(text); } catch { /* already closed */ } },
      close: (code, reason) => { try { server.close(code, reason); } catch { /* already closed */ } },
    };
    const session = this.app.connect(socket, request.headers.get('cf-connecting-ip') ?? 'local');
    server.addEventListener('message', (e) => { if (typeof e.data === 'string') session.message(e.data); else socket.close(1003, 'text only'); });
    server.addEventListener('close', () => { socket.close(1000); session.closed(); });
    server.addEventListener('error', () => session.closed());
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!/^\/(ws$|metrics$|api\/|img\/)/.test(pathname)) return notFound(); // a missing page need not wake the game
    // One object for everything. The hint places it near the players when it is first created.
    return env.HUB.get(env.HUB.idFromName('main'), { locationHint: 'apac' }).fetch(request);
  },
};
