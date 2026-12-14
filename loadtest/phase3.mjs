// Pictures: upload, serve, validation, and where they reach. Needs a running server.
//   PORT=3100 DATA_DIR=<temp> HOST_KEY=secret node server/server.js     then     PORT=3100 KEY=secret node loadtest/phase3.mjs
import WebSocket from 'ws';

const KEY = process.env.KEY || '';
const BASE = `127.0.0.1:${process.env.PORT || 3000}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (p, o = {}) => fetch(`http://${BASE}${p}`, { ...o, headers: { 'x-key': KEY, ...(o.headers ?? {}) } });
const json = (p, method, body) => call(p, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const upload = (buf, headers = {}) => call('/api/images', { method: 'POST', body: buf, headers: { 'content-type': 'image/jpeg', ...headers } });
const open = () => new Promise((res) => { const ws = new WebSocket(`ws://${BASE}/ws`); const q = []; ws.on('message', (r) => { const m = JSON.parse(r); if (m.t === 'ping') ws.send('{"t":"pong"}'); else q.push(m); }); ws.on('open', () => res({ ws, q })); });
const send = (c, o) => c.ws.send(JSON.stringify(o));
const find = (c, t) => c.q.find((m) => m.t === t);
const checks = {};

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a picture of a cat')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a picture of a dog')]);

// --- upload
checks['upload needs the host key (only when HOST_KEY is set)'] = KEY ? (await fetch(`http://${BASE}/api/images`, { method: 'POST', body: JPG })).status === 401 : true;
const up = await upload(JPG);
const { name: cat } = await up.json();
checks['a JPEG uploads and is named by hash'] = up.status === 201 && /^[0-9a-f]{64}\.jpg$/.test(cat);
checks['the same picture again gives the same name'] = (await (await upload(JPG)).json()).name === cat;
checks['a PNG uploads under its real type'] = (await (await upload(PNG, { 'content-type': 'image/png' })).json()).name.endsWith('.png');
const svg = await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));
checks['an SVG sent as image/jpeg is refused by its bytes'] = svg.status === 415;
checks['HTML sent as an image is refused'] = (await upload(Buffer.from('<html><script>alert(1)</script></html>'))).status === 415;
checks['an empty upload is refused'] = (await upload(Buffer.alloc(0))).status === 400;
const big = await upload(Buffer.concat([JPG, Buffer.alloc(2 * 1024 * 1024)]));
checks['a file over 2 MB gets a clear 413'] = big.status === 413 && (await big.json()).err.includes('2 MB');
checks['the server still answers normally after the oversize upload'] = (await call('/api/quizzes')).status === 200;

// --- serving
const img = await fetch(`http://${BASE}/img/${cat}`);
checks['picture is served without a key, with its real content type'] = img.status === 200 && img.headers.get('content-type') === 'image/jpeg';
checks['picture is cached for a year and cannot be sniffed as something else'] = img.headers.get('cache-control').includes('immutable') && img.headers.get('x-content-type-options') === 'nosniff';
checks['served bytes equal the uploaded bytes'] = Buffer.from(await img.arrayBuffer()).equals(JPG);
checks['unknown but well-formed name is 404'] = (await fetch(`http://${BASE}/img/${'0'.repeat(64)}.jpg`)).status === 404;
checks['path tricks are 404'] = (await Promise.all(['/img/..%2fpackage.json', '/img/../package.json', `/img/${cat}/..`, `/img/${'a'.repeat(64)}.svg`, '/img/'].map((p) => fetch(`http://${BASE}${p}`)))).every((r) => r.status === 404);

// --- quizzes with pictures
const dog = (await (await upload(PNG, { 'content-type': 'image/png' })).json()).name;
const withPics = { title: 'Pics', questions: [{ prompt: 'Which animal?', image: cat, options: ['cat', ''], optionImages: [null, dog], correct: [0], sec: 5 }] };
const made = await json('/api/quizzes', 'POST', withPics);
const quizId = (await made.json()).id;
const got = await (await call(`/api/quizzes/${quizId}`)).json();
checks['quiz with pictures saves and reads back'] = made.status === 201 && got.questions[0].image === cat && got.questions[0].optionImages[1] === dog && got.questions[0].options[1] === '';
checks['quiz naming a picture that was never uploaded is refused'] = (await json('/api/quizzes', 'POST', { ...withPics, title: 'x', questions: [{ ...withPics.questions[0], image: '1'.repeat(64) + '.jpg' }] })).status === 400;
checks['quiz with a bad picture name is refused'] = (await json('/api/quizzes', 'POST', { ...withPics, questions: [{ ...withPics.questions[0], image: '../../etc/passwd' }] })).status === 400;
const plain = await json('/api/quizzes', 'POST', { title: 'Plain', questions: [{ prompt: 'p', options: ['a', 'b'], correct: [0], sec: 5 }] });
const plainGot = await (await call(`/api/quizzes/${(await plain.json()).id}`)).json();
checks['quiz without pictures still saves and has null pictures'] = plain.status === 201 && plainGot.questions[0].image === null && plainGot.questions[0].optionImages.length === 2;
checks['picture is still served after the quiz is saved (cleanup keeps used pictures)'] = (await fetch(`http://${BASE}/img/${cat}`)).status === 200 && (await fetch(`http://${BASE}/img/${dog}`)).status === 200;

// --- where the pictures go in a game
const host = await open(); send(host, { t: 'host', quizId, key: KEY }); await wait(150);
const pin = find(host, 'hosted').pin;
const player = await open(); send(player, { t: 'join', pin, nick: 'p1' }); await wait(150);
send(host, { t: 'next' }); await wait(300);
const pre = find(host, 'preload');
checks['host is told which pictures to preload during the countdown'] = pre?.images?.length === 2 && pre.images.includes(cat) && pre.images.includes(dog);
await wait(3300);
const hq = find(host, 'q');
checks['the host question carries the question and option pictures'] = hq?.image === cat && hq.optionImages[1] === dog && hq.optionImages[0] === null;
const pq = find(player, 'q');
checks['the player question carries the text and the question picture, no option pictures and no answer'] = Object.keys(pq).sort().join() === 'i,image,ms,options,opts,prompt,t' && pq.image === cat && pq.prompt === hq.prompt && pq.options.join() === hq.options.join() && !JSON.stringify(pq).includes(dog) && !JSON.stringify(pq).includes('correct');
checks['the player preloads only the question picture'] = JSON.stringify(find(player, 'preload')?.images) === JSON.stringify([cat]);
send(player, { t: 'ans', i: 0, c: 0 }); await wait(400);
checks['the reveal for the host keeps the question picture'] = find(host, 'reveal')?.image === cat;
host.ws.close(); await wait(200);
const host2 = await open(); send(host2, { t: 'host', pin, hostToken: find(host, 'hosted').hostToken }); await wait(200);
checks['a host that reconnects at the reveal still gets the picture'] = find(host2, 'reveal')?.image === cat;

console.log(checks);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
