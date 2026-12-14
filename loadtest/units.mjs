// No server needed.  node loadtest/units.mjs   (set SCRATCH to a writable temp dir; defaults to the OS temp dir)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveJoin } from '../server/access.js';
import { createHash } from 'node:crypto';
import { openDb, nodeDriver } from '../server/db.js';
import { createSqlImages } from '../server/sql-images.js';
import { createApp, SECURITY_HEADERS } from '../server/app.js';
import { createImages, referencedImages, sniff, IMAGE_NAME, MAX_IMAGE_BYTES } from '../server/images.js';
import { parseQuiz } from '../server/quiz.js';
import { Game } from '../server/game.js';

const checks = {};
const live = { phase: { t: 'question' } }, over = { phase: { t: 'podium' } };
const quiz = (o = {}) => ({ pinEnabled: true, resultsPublic: true, ...o });
const R = { players: [] };
const run = (i) => resolveJoin({ results: () => R, returning: false, ...i }).t;

// --- the PIN rule table
checks['unknown PIN is not found'] = run({ quiz: null, game: null }) === 'notfound';
checks['PIN that is off answers like an unknown one'] = run({ quiz: quiz({ pinEnabled: false }), game: live }) === 'notfound';
checks['PIN that is off, results on, game over: still not found'] = run({ quiz: quiz({ pinEnabled: false }), game: over }) === 'notfound';
checks['live game: player joins'] = run({ quiz: quiz(), game: live }) === 'join';
checks['PIN off but player already in the room may return'] = resolveJoin({ quiz: quiz({ pinEnabled: false }), game: live, returning: true, results: () => R }).t === 'join';
checks['game over: new player sees results'] = run({ quiz: quiz(), game: over }) === 'results';
checks['game over: player who was in it may reconnect'] = resolveJoin({ quiz: quiz(), game: over, returning: true, results: () => R }).t === 'join';
checks['no live room but an old game exists: results'] = run({ quiz: quiz(), game: null }) === 'results';
checks['results switched off: nothing to see (over)'] = JSON.stringify(resolveJoin({ quiz: quiz({ resultsPublic: false }), game: over, returning: false, results: () => R })) === '{"t":"wait","over":true}';
checks['no live room and no old game: wait'] = JSON.stringify(resolveJoin({ quiz: quiz(), game: null, returning: false, results: () => null })) === '{"t":"wait","over":false}';
let asked = false;
resolveJoin({ quiz: quiz({ resultsPublic: false }), game: over, returning: false, results: () => { asked = true; return R; } });
checks['results are not even loaded when switched off'] = asked === false;

// --- migration of a database made before fixed PINs
const dir = fs.mkdtempSync(path.join(process.env.SCRATCH || os.tmpdir(), 'pq-'));
const file = path.join(dir, 'old.db');
const old = new DatabaseSync(file);
old.exec('CREATE TABLE quizzes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL)');
for (const t of ['A', 'B', 'C']) old.prepare('INSERT INTO quizzes (title, json, updated_at) VALUES (?, ?, 1)').run(t, JSON.stringify({ title: t, questions: [{ prompt: 'p', options: ['1', '2'], correct: [0], sec: 10 }] }));
old.close();
const db = openDb(file);
const pins = db.quizzes().map((x) => x.pin);
checks['migration gave every old quiz a 6-digit PIN'] = pins.length === 3 && pins.every((p) => /^\d{6}$/.test(p));
checks['migrated PINs are unique'] = new Set(pins).size === 3;
checks['migrated quizzes default to open with results shown'] = db.quizzes().every((x) => x.pinEnabled && x.resultsPublic);
checks['old quiz content survives migration'] = db.quizzes().every((x) => x.questions.length === 1);
const again = openDb(file);
checks['reopening keeps the same PINs'] = JSON.stringify(again.quizzes().map((x) => x.pin)) === JSON.stringify(pins);

// --- settings
const id = db.quizzes()[0].id, pin0 = db.quiz(id).pin;
checks['quizByPin finds the quiz'] = db.quizByPin(pin0)?.id === id;
checks['a new quiz gets its own PIN'] = (() => { const n = db.saveQuiz({ title: 'N', questions: [] }); return /^\d{6}$/.test(db.quiz(n).pin) && !pins.includes(db.quiz(n).pin); })();
checks['editing a quiz keeps its PIN'] = (() => { db.saveQuiz({ title: 'A2', questions: [] }, id); return db.quiz(id).pin === pin0; })();
const u = db.updatePin(id, { enabled: false });
checks['switching the PIN off leaves the other switch alone'] = u.pinEnabled === false && u.resultsPublic === true && u.pin === pin0;
checks['switching results off works'] = db.updatePin(id, { resultsPublic: false }).resultsPublic === false;
const r = db.updatePin(id, { regenerate: true });
checks['regenerate changes the PIN and keeps switches'] = r.pin !== pin0 && /^\d{6}$/.test(r.pin) && r.pinEnabled === false && r.resultsPublic === false;
checks['old PIN no longer finds the quiz'] = db.quizByPin(pin0) === null;
checks['unknown quiz id gives null'] = db.updatePin(9999, { enabled: true }) === null;

// --- results for players: most recent game, ranking only
const game = (endedAt, players) => ({ pin: '1', quizId: id, title: 'T', startedAt: 1, endedAt, questions: [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 5, dist: [1, 0] }], players });
db.saveGame(game(100, [{ nick: 'old', rank: 1, score: 5, correct: 1, answers: [[0, 1, 5]] }]));
db.saveGame(game(200, [{ nick: 'zed', rank: 1, score: 900, correct: 1, answers: [[0, 1, 900]] }, { nick: 'amy', rank: 2, score: 700, correct: 1, answers: [[0, 2, 700]] }]));
const lr = db.latestResults(id);
checks['latestResults is the most recent game'] = lr.players.map((p) => p.nick).join() === 'zed,amy' && lr.of === 2;
checks['latestResults carries no answers or questions text'] = !JSON.stringify(lr).includes('answers') && !JSON.stringify(lr).includes('"prompt"');
checks['quiz with no games has no results'] = db.latestResults(db.quizzes().find((x) => x.id !== id).id) === null;

// --- images: what the store accepts, and what it refuses
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-bytes')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-bytes')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
checks['sniff recognises JPEG, PNG and WebP by their first bytes'] = sniff(JPG) === 'jpg' && sniff(PNG) === 'png' && sniff(WEBP) === 'webp';
checks['sniff refuses SVG, HTML, GIF, text and a RIFF file that is not WebP'] = ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html><script>alert(1)</script>', 'GIF89a....', 'hello world!!', 'RIFF\\0\\0\\0\\0WAVEfmt '].every((t) => sniff(Buffer.from(t)) === null);
const imgs = createImages(path.join(dir, 'uploads'));
const saved = imgs.save(JPG);
checks['saved image is named by the hash of its bytes'] = saved.name === `${createHash('sha256').update(JPG).digest('hex')}.jpg` && IMAGE_NAME.test(saved.name);
checks['the same picture twice is one file'] = imgs.save(JPG).name === saved.name && fs.readdirSync(imgs.dir).length === 1;
checks['stored file holds exactly the uploaded bytes'] = fs.readFileSync(imgs.path(saved.name)).equals(JPG);
checks['file over 2 MB is refused'] = imgs.save(Buffer.concat([JPG, Buffer.alloc(MAX_IMAGE_BYTES)])).err === 'toolarge';
checks['file of exactly 2 MB is accepted'] = !!imgs.save(Buffer.concat([JPG, Buffer.alloc(MAX_IMAGE_BYTES - JPG.length)])).name;
checks['non-image bytes are refused whatever the client calls them'] = imgs.save(Buffer.from('<svg onload=alert(1)>')).err === 'type';
checks['empty upload is refused'] = imgs.save(Buffer.alloc(0)).err === 'empty';
checks['nothing is left half-written'] = fs.readdirSync(imgs.dir).every((n) => IMAGE_NAME.test(n));
checks['path traversal and odd names find nothing'] = ['../x', '..%2f..%2fetc', 'abc.jpg', saved.name.toUpperCase(), saved.name + '/..', `${'a'.repeat(64)}.svg`].every((n) => imgs.path(n) === null && !imgs.exists(n));
checks['exists is true for a stored name'] = imgs.exists(saved.name);

// --- cleanup of pictures no quiz uses
const png = imgs.save(PNG).name, webp = imgs.save(WEBP).name;
const used = referencedImages([{ questions: [{ image: saved.name, optionImages: [null, png] }, { image: null }] }]);
checks['referencedImages collects question and option pictures'] = used.size === 2 && used.has(saved.name) && used.has(png);
checks['a young unreferenced picture survives (it may be mid-edit)'] = imgs.gc(used).length === 0 && imgs.exists(webp);
const later = createImages(imgs.dir, () => Date.now() + 2 * 3600 * 1000);
const before = fs.readdirSync(imgs.dir).length; // saved, png, webp, and the 2 MB file from the size check
const gone = later.gc(used);
checks['an old unreferenced picture is deleted, used ones stay'] = before === 4 && gone.length === 2 && gone.includes(webp) && !later.exists(webp) && later.exists(saved.name) && later.exists(png);

// --- quiz validation with pictures
const base = (q) => ({ title: 'T', questions: [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 10, ...q }] });
const ok = (q, o) => parseQuiz(base(q), o);
checks['old-shape quiz (no picture fields) gets null pictures'] = (() => { const r = ok({}); const q = r.quiz.questions[0]; return q.image === null && q.optionImages.join() === ',' && q.optionImages.length === 2; })();
checks['question and option pictures are kept'] = (() => { const r = ok({ image: saved.name, optionImages: [png, null] }); return r.quiz.questions[0].image === saved.name && r.quiz.questions[0].optionImages[0] === png; })();
checks['an option may be a picture with no text'] = !!ok({ options: ['', 'b'], optionImages: [png, null] }).quiz;
checks['an option with neither text nor picture is refused'] = !!ok({ options: ['', 'b'] }).err;
checks['a badly formed picture name is refused'] = !!ok({ image: 'x.jpg' }).err && !!ok({ image: '../../etc/passwd' }).err && !!ok({ image: 5 }).err;
checks['a picture that is not in the store is refused'] = !!ok({ image: saved.name }, { imageExists: () => false }).err;
checks['picture list must match the option count'] = !!ok({ optionImages: [png] }).err && !!ok({ optionImages: 'x' }).err;
checks['option text over 100 characters is refused'] = !!ok({ options: ['x'.repeat(101), 'b'] }).err;

// --- the picture store used on Cloudflare (same rules, rows instead of files)
const raw = new DatabaseSync(':memory:');
let clock = Date.now();
const sqlImgs = createSqlImages(nodeDriver(raw), () => clock);
const s1 = sqlImgs.save(JPG).name, s2 = sqlImgs.save(PNG).name;
checks['sql store names a picture like the file store does'] = s1 === saved.name && sqlImgs.save(JPG).name === s1;
checks['sql store returns exactly the uploaded bytes'] = Buffer.from(sqlImgs.read(s1)).equals(JPG);
checks['sql store refuses non-images and odd names'] = sqlImgs.save(Buffer.from('<svg>')).err === 'type' && !sqlImgs.exists('../x') && sqlImgs.read('../x') === null;
checks['sql store keeps a young unreferenced picture'] = sqlImgs.gc(new Set()).length === 0;
clock += 2 * 3600 * 1000;
checks['sql store deletes only old unreferenced pictures'] = sqlImgs.gc(new Set([s1])).join() === s2 && sqlImgs.exists(s1) && !sqlImgs.exists(s2);

// --- who may host: on your own machine an unset key means everyone, on the internet it means no one
const appWith = (o) => createApp({ db: openDb(':memory:'), images: sqlImgs, seed: { title: 'S', questions: [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 10 }] }, ...o });
const get = (app, key, p = '/api/quizzes') => app.api({ method: 'GET', path: p, key });
const closedApp = appWith({ hostKey: '', openWhenUnset: false });
checks['no key set and closed: the API refuses everyone'] = (await get(closedApp, undefined)).status === 401 && (await get(closedApp, '')).status === 401;
checks['no key set and closed: the page is told why'] = JSON.parse((await get(closedApp, '', '/api/auth')).body).unset === true;
const sent = [];
const sock = { send: (m) => sent.push(JSON.parse(m)), close() {} };
const session = closedApp.connect(sock, 'ip');
session.message(JSON.stringify({ t: 'host', quizId: 1, key: '' }));
checks['no key set and closed: nobody can open a room'] = sent[0]?.t === 'err' && closedApp.games.size === 0;
session.closed();
checks['no key set but open (local use): the API answers'] = (await get(appWith({ openWhenUnset: true }), undefined)).status === 200;
const keyed = appWith({ hostKey: 'secret' });
checks['with a key set only that key works'] = (await get(keyed, 'secret')).status === 200 && (await get(keyed, 'nope')).status === 401;
checks['a new database is seeded with the sample quiz'] = JSON.parse((await get(keyed, 'secret')).body)[0]?.title === 'S';

// --- pause in the middle of a question, let people (re)join, then play the same question again
{
  const conn = () => { const c = { got: [], send: (m) => c.got.push(JSON.parse(m)), close() {} }; return c; };
  const g = new Game('111111', { title: 'P', questions: [0, 1].map((k) => ({ prompt: `q${k}`, options: ['a', 'b'], correct: [0], sec: 30 })) });
  const host = conn(); g.host = host;
  const ca = conn(), cb = conn();
  const a = g.join(ca, 'amy').p, b = g.join(cb, 'bob').p;
  g.next(); g._open(); // lobby -> countdown -> question 0 without waiting for the timer
  g.answer(a, 0, 0); g.answer(b, 0, 1);
  g.next(); g.next(); g.next(); g._open(); // reveal, board, countdown 1, question 1
  const before = a.score;
  g.answer(a, 1, 0);
  g.pause();
  checks['pause stops the question'] = g.phase.t === 'paused' && g.i === 1;
  checks['pause throws away answers to the interrupted question'] = a.choice === -1 && g.answered === 0 && a.score === before && a.answers[1] === undefined;
  checks['pause tells players and the host'] = ca.got.at(-1).t === 'paused' && host.got.at(-1).t === 'paused' && host.got.at(-1).i === 1 && host.got.at(-1).online === 2;
  g.answer(a, 1, 0);
  checks['no answers are taken while paused'] = a.choice === -1;
  g.leave(b, cb);
  const cb2 = conn();
  const back = g.join(cb2, '', b.id).p;
  checks['a player who dropped comes back with the same score'] = back === b && b.score === 0 && g.connected === 2;
  checks['a returning player sees the pause'] = g.snapshot(back)[0].t === 'paused';
  const cc = conn();
  const c = g.join(cc, 'cat').p;
  checks['a new player can join while paused'] = !!c && c.score === 0 && g.players.size === 3;
  checks['a host that reconnects sees the pause'] = g.hostSnapshot()[0].t === 'paused' && g.hostSnapshot()[0].count === 3;
  g.pause();
  checks['pausing twice does nothing'] = g.phase.t === 'paused';
  g.next();
  checks['continue counts down to the same question'] = g.phase.t === 'countdown' && g.i === 1;
  g.pause();
  checks['the countdown can be paused too'] = g.phase.t === 'paused' && g.i === 1;
  g.next(); g._open();
  g.answer(a, 1, 0);
  checks['after continuing the question takes answers again'] = a.choice === 0 && g.answered === 1;
  g.dispose();
  const lobby = new Game('222222', { title: 'L', questions: [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 5 }] });
  lobby.pause();
  checks['the lobby cannot be paused'] = lobby.phase.t === 'lobby';
}

// --- how many winners the final screen names
{
  const qs = [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 30 }];
  const end = (winners, players) => {
    const g = new Game('333333', { title: 'W', winners, questions: qs });
    const host = { got: [], send: (m) => host.got.push(JSON.parse(m)), close() {} };
    g.host = host;
    const conns = Array.from({ length: players }, (_, k) => { const c = { got: [], send: (m) => c.got.push(JSON.parse(m)), close() {} }; g.join(c, `p${k}`); return c; });
    g.next(); g._open(); g.next(); g.next(); g.next(); // question, reveal, board, podium
    g.dispose();
    return { top: host.got.find((m) => m.t === 'podium').top, won: conns.filter((c) => c.got.find((m) => m.t === 'end').win).length };
  };
  const five = end(5, 8);
  checks['the final screen names as many players as there are prizes'] = five.top.length === 5 && five.won === 5 && five.top.every((p) => p.rank && p.nick && Number.isInteger(p.score));
  checks['fewer players than prizes: everyone is named'] = end(10, 2).top.length === 2;
  checks['a quiz without the setting names three'] = end(undefined, 6).top.length === 3;
  checks['winner count is saved, defaults to 3 and is limited to 1-10'] = parseQuiz({ title: 't', winners: 7, questions: qs }).quiz.winners === 7 && parseQuiz({ title: 't', questions: qs }).quiz.winners === 3 && [0, 11, 2.5, '5'].every((w) => !!parseQuiz({ title: 't', winners: w, questions: qs }).err);
}

// --- Cloudflare serves the pages itself, so its header file must say what the server says
const headerFile = fs.readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
checks['public/_headers matches the headers the server sends'] = Object.entries(SECURITY_HEADERS).every(([k, v]) => headerFile.includes(`${k}: ${v}\n`));

fs.rmSync(dir, { recursive: true, force: true });
console.log(checks);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
