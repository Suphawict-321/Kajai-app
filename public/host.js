import { $, esc, SHAPES, shape, logo, BRAND, ICON, connect, apiFetch, ensureAuth, getKey, sfx, music, muted, confetti } from './fx.js';

document.title = `${BRAND} · ผู้จัด`;
const app = $('#app');
const S = { pin: '', n: 0, q: null, cdTimer: null, qTimer: null, seen: new Set(), resume: JSON.parse(sessionStorage.getItem('qh') || 'null') };
const next = () => c.send({ t: 'next' });
const clearTimers = () => { clearInterval(S.cdTimer); clearInterval(S.qTimer); };
const btn = (label) => `<button class="big cta" id="next">${label}</button>`;
const bindNext = () => { const b = $('#next'); if (b) b.onclick = next; };
const pauseBtn = '<button class="big sm dark" id="pause">หยุดเกม</button>';
// Pausing throws away the answers already given to this question, so ask first.
const bindPause = () => { const b = $('#pause'); if (b) b.onclick = () => { if (confirm('หยุดเกมไว้ก่อน? คำตอบของข้อนี้จะถูกยกเลิก แล้วเริ่มข้อนี้ใหม่ตอนเล่นต่อ')) c.send({ t: 'pause' }); }; };
const settle = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn)); // let the browser paint 0 first so CSS transitions run

const muteBtn = $('#mute');
const paintMute = () => { muteBtn.innerHTML = muted.v ? ICON.mute() : ICON.vol(); };
paintMute();
muteBtn.onclick = () => { muted.v = !muted.v; paintMute(); if (muted.v) music.stop(); };
addEventListener('keydown', (e) => { if (e.target.tagName !== 'INPUT' && (e.code === 'Space' || e.code === 'Enter')) { e.preventDefault(); if ($('#next')) next(); } });

await ensureAuth(app);
// Phones cannot open "localhost", so when the host page itself was opened that way, show the machine's LAN address instead.
let joinHost = location.host;
if (['localhost', '127.0.0.1'].includes(location.hostname)) {
  try { const { addresses } = await apiFetch('/api/lan'); if (addresses[0]) joinHost = addresses[0] + (location.port ? `:${location.port}` : ''); } catch { /* keep location.host */ }
}
const c = connect(onMsg, {
  onopen: () => { if (S.resume) c.send({ t: 'host', ...S.resume }); else picker(); },
  onclose: () => music.stop(),
});

function onMsg(m) {
  switch (m.t) {
    case 'hosted':
      S.pin = m.pin; S.n = m.n; S.resume = { pin: m.pin, hostToken: m.hostToken };
      sessionStorage.setItem('qh', JSON.stringify(S.resume));
      if (!m.resumed) lobby({ count: 0, recent: [] });
      break;
    case 'err':
      if (S.resume) { S.resume = null; sessionStorage.removeItem('qh'); }
      if (m.auth) { localStorage.removeItem('pq-key'); ensureAuth(app).then(picker); } else picker(m.msg);
      break;
    case 'lobby': lobby(m); break;
    case 'cd': countdown(m); break;
    case 'preload': for (const name of m.images) new Image().src = `/img/${name}`; break; // fetch the next question's pictures during the countdown, so they are there when it opens
    case 'q': question(m); break;
    case 'tally': { const t = $('#tally'); if (t) t.textContent = `ตอบแล้ว ${m.answered}/${m.total}`; break; }
    case 'reveal': reveal(m); break;
    case 'board': board(m); break;
    case 'podium': podium(m); break;
    case 'paused': paused(m); break;
    case 'saved': { const a = $('#after'); if (a) a.innerHTML = `<span class="okmsg" style="color:var(--mint)">บันทึกผลแล้ว</span> · <a class="link" href="/admin#game-${m.id}" target="_blank">ดูผล</a> · <a class="link" href="/host" id="again">จัดเกมใหม่</a>`; break; }
  }
}

async function picker(err = '') {
  clearTimers(); music.stop();
  document.body.className = '';
  let quizzes = [];
  try { quizzes = await apiFetch('/api/quizzes'); } catch (e) { err = e.message; }
  app.innerHTML = `<div class="stack">${logo()}<h2>เลือกควิซที่จะจัด</h2></div>
    <div class="picks">${quizzes.map((q) => `<div class="card pick"><div><b>${esc(q.title)}</b><small>${q.n} ข้อ · รหัสเข้าร่วม ${esc(q.pin)}${q.pinEnabled ? '' : ' (ปิดอยู่)'}</small></div><button class="big dark" data-id="${q.id}" ${q.pinEnabled ? '' : 'disabled title="เปิดรหัสได้ที่หน้า admin"'}>จัดเกม</button></div>`).join('') || '<p class="hint">ยังไม่มีควิซ</p>'}</div>
    <div class="stack tight"><div class="err">${esc(err)}</div><a class="link" href="/admin" target="_blank">จัดการควิซและดูผลเกม</a></div>`;
  app.querySelectorAll('[data-id]').forEach((b) => { b.onclick = () => c.send({ t: 'host', quizId: +b.dataset.id, key: getKey() }); });
}

function lobby(m) {
  document.body.className = '';
  music.stop();
  if (!$('#lobby')) {
    S.seen.clear();
    app.innerHTML = `<div id="lobby" style="display:contents">
      <div class="stack">${logo()}<h2>เข้าร่วมที่ <b>${esc(joinHost)}</b> แล้วใส่ PIN</h2></div>
      <div class="pin pop">${S.pin}</div>
      <div class="stack"><h2 id="count"></h2><div class="bubbles" id="bubbles"></div></div>
      <div class="stack">${btn('เริ่มเกม')}<div class="hint">กด Space เพื่อไปต่อ · คลิกชื่อเพื่อนำผู้เล่นออก</div></div></div>`;
    bindNext();
  }
  $('#count').textContent = m.count ? `${m.count.toLocaleString()} คนในห้อง` : 'รอผู้เล่น...';
  $('#next').disabled = !m.count;
  const bub = $('#bubbles');
  bub.innerHTML = m.recent.map((p) => `<div class="bubble" data-id="${esc(p.id)}" title="คลิกเพื่อนำออก">${esc(p.nick)}</div>`).join(''); // server sends only the latest 12, never 100k DOM nodes
  bub.querySelectorAll('.bubble').forEach((b) => { b.onclick = () => c.send({ t: 'kick', id: b.dataset.id }); });
  if (m.recent.some((p) => !S.seen.has(p.id))) sfx.join();
  S.seen = new Set(m.recent.map((p) => p.id));
}

function countdown(m) {
  clearTimers(); music.stop();
  let s = m.sec;
  app.innerHTML = `<div class="stack tight"><h2>คำถามที่ ${m.i + 1} / ${m.n}</h2><div class="bignum pop" id="cdn"></div></div>${pauseBtn}`;
  bindPause();
  const show = () => { const n = $('#cdn'); n.textContent = s; n.classList.remove('pop'); void n.offsetWidth; n.classList.add('pop'); sfx.tick(); }; // restart the pop animation each second
  show();
  S.cdTimer = setInterval(() => { if (--s > 0) show(); else clearInterval(S.cdTimer); }, 1000);
}

function question(m) {
  clearTimers();
  S.q = m;
  const t0 = performance.now();
  sfx.go(); music.start();
  const optImgs = m.optionImages ?? [];
  const anyOptImg = optImgs.some(Boolean);
  // Tiles take what the question picture leaves: 40vh as before, 26vh under a picture, all the rest when only the options have pictures.
  // A question picture with text-only options gets the .qsplit layout: on a wide screen the picture fills the left and the options stack on the right.
  const split = m.image && !anyOptImg;
  const tilesFlex = anyOptImg && !m.image ? '1 1 0' : `0 0 ${m.image ? 26 : 40}vh`;
  const tile = (o, i) => optImgs[i]
    ? `<div class="tile host hasimg" style="background:${SHAPES[i].c}"><img class="oi" src="/img/${esc(optImgs[i])}" alt=""><div class="cap"><span class="sh">${shape(i)}</span>${esc(o)}</div></div>`
    : `<div class="tile host" style="background:${SHAPES[i].c}"><span class="sh">${shape(i)}</span>${esc(o)}</div>`;
  app.innerHTML = `<div class="bar-time" style="animation-duration:${m.ms}ms"></div>
    <div class="card qbox pop">${esc(m.prompt)}</div>
    ${split ? '<div class="qsplit">' : ''}
    ${m.image ? `<img class="qimg" src="/img/${esc(m.image)}" alt="">` : ''}
    ${split ? '<div class="qside">' : ''}
    <div class="qstat">
      <div id="left" class="bignum">${Math.ceil(m.ms / 1000)}</div>
      <div id="tally">ตอบแล้ว 0/${m.total}</div>
      <button class="big sm" id="next">ข้าม</button>
      ${pauseBtn}
    </div>
    <div class="tiles" style="--tiles:${tilesFlex}">${m.options.map(tile).join('')}</div>
    ${split ? '</div></div>' : ''}`;
  bindNext(); bindPause();
  S.qTimer = setInterval(() => { const l = $('#left'); if (l) l.textContent = Math.max(0, Math.ceil((m.ms - (performance.now() - t0)) / 1000)); }, 200);
}

/** Game stopped mid-question so people can (re)join. Same PIN; "continue" replays the same question from the start. */
function paused(m) {
  clearTimers(); music.stop();
  document.body.className = '';
  app.innerHTML = `<div class="stack">${logo()}<h2>เกมหยุดชั่วคราวที่คำถามที่ ${m.i + 1} / ${m.n}</h2><h2>เข้าร่วมที่ <b>${esc(joinHost)}</b> แล้วใส่ PIN</h2></div>
    <div class="pin">${S.pin}</div>
    <div class="stack"><h2>เชื่อมต่ออยู่ ${m.online.toLocaleString()} / ${m.count.toLocaleString()} คน</h2></div>
    <div class="stack">${btn(`เล่นต่อคำถามที่ ${m.i + 1}`)}<div class="hint">ผู้เล่นที่หลุดให้เปิดหน้าเดิมบนเครื่องเดิม จะกลับเข้ามาพร้อมคะแนนเดิม · คำถามนี้จะเริ่มใหม่ตั้งแต่ต้น</div></div>`;
  bindNext();
}

function reveal(m) {
  clearTimers(); music.stop();
  const max = Math.max(1, ...m.dist);
  const image = m.image ?? S.q?.image;
  app.innerHTML = `<div class="card qbox">${esc(m.prompt ?? S.q?.prompt ?? '')}</div>
    ${image ? `<img class="qimg small" src="/img/${esc(image)}" alt="">` : ''}
    <div class="chart">${m.dist.map((d, i) => `<div class="col ${m.correct.includes(i) ? '' : 'wrong'}"><div class="cnt">${m.correct.includes(i) ? ICON.yes(28) : ICON.no(28)}${d.toLocaleString()}</div><div class="b" data-k="${d / max}" style="background:${SHAPES[i].c}"></div><div class="shp">${shape(i)}</div></div>`).join('')}</div>
    ${btn('ต่อไป')}`;
  bindNext();
  // The bar's full height leaves room for the count above it and the shape below, so nothing spills out of the chart.
  settle(() => document.querySelectorAll('.b').forEach((b) => { b.style.height = `max(8px, calc((100% - var(--chrome)) * ${b.dataset.k}))`; }));
  sfx.ok();
}

function board(m) {
  clearTimers(); music.stop();
  const top = Math.max(1, m.top[0]?.score ?? 1);
  app.innerHTML = `<h1>อันดับ</h1><div class="board">${m.top.map((p, i) => `<div class="row pop" style="animation-delay:${i * 120}ms"><div class="nm"><span class="rk">${i + 1}</span><span class="t">${esc(p.nick)}</span></div><div class="track"><div class="fill" data-w="${(p.score / top) * 100}">${p.score.toLocaleString()}${p.streak > 1 ? ` · ติดกัน ${p.streak}` : ''}</div></div></div>`).join('')}</div>
    ${btn(m.i >= m.n - 1 ? 'ดูผู้ชนะ' : 'คำถามถัดไป')}`;
  bindNext();
  settle(() => document.querySelectorAll('.fill').forEach((f) => { f.style.width = `max(12%, ${f.dataset.w}%)`; }));
}

function podium(m) {
  clearTimers(); music.stop();
  sessionStorage.removeItem('qh'); S.resume = null; // game is over, a refresh should return to the picker
  const order = [1, 0, 2]; // 2nd, 1st, 3rd left-to-right
  const heights = m.top.length > 3 ? ['26vh', '32vh', '21vh'] : ['38vh', '48vh', '28vh'];
  const cols = ['#c0c7d0', '#ffd23f', '#d98a4b'];
  const rest = m.top.slice(3); // places 4 and up are listed under the podium, so the MC can read every name and score
  app.innerHTML = `<h1>ผู้ชนะ (${m.top.length.toLocaleString()} คน)</h1><div class="podium${rest.length ? ' compact' : ''}">${order.map((rank, k) => {
    const p = m.top[rank];
    return p ? `<div class="step" data-h="${heights[k]}" style="background:${cols[k]};color:#14203f"><div class="medal">${p.rank}</div><div>${esc(p.nick)}</div><div>${p.score.toLocaleString()}</div></div>` : '<div class="step"></div>';
  }).join('')}</div>${rest.length ? `<ol class="winners">${rest.map((p) => `<li><span class="rk">${p.rank}</span><span class="t">${esc(p.nick)}</span><span class="sc">${p.score.toLocaleString()}</span></li>`).join('')}</ol>` : ''}<div id="after" class="hint">กำลังบันทึกผล...</div>`;
  settle(() => document.querySelectorAll('.step[data-h]').forEach((s) => { s.style.height = s.dataset.h; }));
  setTimeout(() => { sfx.fanfare(); confetti(6); }, 900);
}
