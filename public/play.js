import { $, esc, SHAPES, shape, logo, BRAND, ICON, connect, sfx, confetti } from './fx.js';

document.title = BRAND;
const app = $('#app');
const saved = JSON.parse(sessionStorage.getItem('qp') || 'null'); // survives refresh / wifi drop
const S = { pin: saved?.pin ?? '', nick: saved?.nick ?? '', token: saved?.token ?? '', q: null, cdTimer: null };

const c = connect(onMsg, {
  onopen: () => { if (S.token) c.send({ t: 'join', pin: S.pin, nick: S.nick, token: S.token }); else joinForm(); },
});

function onMsg(m) {
  if (m.t !== 'preload') $('.zoom')?.remove(); // any new screen closes a full-screen picture
  switch (m.t) {
    case 'joined': Object.assign(S, { pin: m.pin, nick: m.nick, token: m.token }); sessionStorage.setItem('qp', JSON.stringify({ pin: m.pin, nick: m.nick, token: m.token })); break;
    case 'err': if (S.token) { S.token = ''; sessionStorage.removeItem('qp'); } joinForm(m.msg); break;
    case 'kicked': S.token = ''; sessionStorage.removeItem('qp'); joinForm('ผู้จัดนำคุณออกจากห้อง'); break;
    case 'results': resultsView(m); break;
    case 'lobby': waiting(); break;
    case 'cd': countdown(m); break;
    case 'q': question(m); break;
    case 'preload': for (const name of m.images) new Image().src = `/img/${name}`; break; // the question picture, during the countdown
    case 'you': result(m); break;
    case 'end': end(m); break;
    case 'paused': paused(); break;
  }
}

function joinForm(err = '') {
  document.body.className = '';
  app.innerHTML = `<div class="pop">${logo()}</div>
    <form class="card" style="width:min(380px,100%)" id="f">
      <input id="pin" inputmode="numeric" maxlength="6" placeholder="PIN เกม" autocomplete="off" value="${esc(S.pin)}">
      <input id="nick" maxlength="16" placeholder="ชื่อเล่นของคุณ" autocomplete="off" value="${esc(S.nick)}">
      <button class="big" style="width:100%">เข้าเกม!</button>
    </form><div class="err keep">${esc(err)}</div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); S.pin = $('#pin').value.trim(); S.nick = $('#nick').value.trim(); c.send({ t: 'join', pin: S.pin, nick: S.nick }); };
  $(S.pin ? '#nick' : '#pin').focus();
}

/** The game for this PIN is over. Players see the final ranking only: no questions, no answers. */
function resultsView(m) {
  document.body.className = '';
  const mine = S.nick.trim().toLowerCase();
  const when = new Date(m.endedAt).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
  app.innerHTML = `<div class="stack tight"><h1 class="pop">ผลเกม</h1><h2>${esc(m.title)}</h2><p class="hint">${when} · ${m.of.toLocaleString()} คน</p></div>
    <div class="results card">${m.players.map((p) => `<div class="row ${p.nick.toLowerCase() === mine ? 'me' : ''}"><span>${p.rank}. ${esc(p.nick)}</span><span>${p.score.toLocaleString()} · ถูก ${p.correct}/${m.questions}</span></div>`).join('')}</div>
    <div class="stack">${mine ? '<p class="hint">แถวสีเหลืองคือชื่อที่คุณกรอก</p>' : ''}<button class="big" id="back">กลับ</button></div>`;
  $('.me')?.scrollIntoView({ block: 'center' });
  $('#back').onclick = () => joinForm();
}

function waiting() {
  document.body.className = '';
  app.innerHTML = `<div class="stack"><h1 class="pop">คุณอยู่ในเกมแล้ว!</h1><h2>${esc(S.nick)}</h2><p class="hint">ดูชื่อของคุณบนจอใหญ่</p></div>`;
}

function paused() {
  document.body.className = '';
  clearInterval(S.cdTimer);
  app.innerHTML = `<div class="stack"><h1 class="pop">เกมหยุดชั่วคราว</h1><h2>${esc(S.nick)}</h2><p class="hint">คะแนนของคุณยังอยู่ รอผู้จัดเล่นต่อ</p></div>`;
}

function countdown(m) {
  document.body.className = '';
  clearInterval(S.cdTimer);
  let s = m.sec;
  const show = () => { app.innerHTML = `<div class="stack"><h2>คำถามที่ ${m.i + 1}</h2><div class="bignum pop">${s}</div><p class="hint">เตรียมตัว!</p></div>`; sfx.tick(); };
  show();
  S.cdTimer = setInterval(() => { if (--s > 0) show(); else clearInterval(S.cdTimer); }, 1000);
}

function question(m) {
  document.body.className = '';
  clearInterval(S.cdTimer);
  S.q = m;
  sfx.go();
  if (m.done) return sent(-1);
  const labels = m.options ?? [];
  const anyText = labels.some(Boolean);
  const tile = (_, i) => `<button class="tile${labels[i] ? ' txt' : ''}${labels[i]?.length > 48 ? ' long' : ''}" data-i="${i}" aria-label="${esc(labels[i] || SHAPES[i].name)}" style="background:${SHAPES[i].c}"><span class="sh">${shape(i)}</span>${labels[i] ? `<span class="lb">${esc(labels[i])}</span>` : ''}</button>`;
  app.innerHTML = `<div class="bar-time" style="animation-duration:${m.ms}ms"></div>
    <div class="qplay${m.image ? ' withimg' : ''}">${m.prompt ? `<div class="card pq">${esc(m.prompt)}</div>` : ''}
    ${m.image ? `<button class="pimg" id="pimg" aria-label="ขยายรูป"><img src="/img/${esc(m.image)}" alt=""></button>` : ''}
    <div class="tiles${anyText && m.opts === 2 ? ' rows' : ''}">${Array.from({ length: m.opts }, tile).join('')}</div></div>`;
  const pimg = $('#pimg');
  if (pimg) pimg.onclick = () => zoom(m.image);
  app.querySelectorAll('.tile').forEach((b) => b.addEventListener('pointerdown', () => {
    const i = +b.dataset.i;
    c.send({ t: 'ans', i: m.i, c: i });
    navigator.vibrate?.(30);
    sent(i);
  }, { once: true }));
}

/** Tap the question picture to see it full screen; tap again to go back to the answers. */
function zoom(name) {
  const z = document.createElement('button');
  z.className = 'zoom'; z.setAttribute('aria-label', 'ปิดรูป');
  z.innerHTML = `<img src="/img/${esc(name)}" alt="">`;
  z.onclick = () => z.remove();
  document.body.append(z);
}

function sent(i) {
  app.innerHTML = `<div class="pop" style="display:contents">${i >= 0 ? `<div class="bignum" style="font-size:40vw;line-height:1;filter:drop-shadow(0 6px 0 rgba(0,0,0,.3))"><span style="color:${SHAPES[i].c}">${shape(i, '1em').replace('fill="#fff"', `fill="${SHAPES[i].c}"`)}</span></div>` : ''}<div class="stack"><h1>ส่งคำตอบแล้ว!</h1>${i >= 0 && S.q?.options?.[i] ? `<h2 class="chosen">${esc(S.q.options[i])}</h2>` : ''}<p class="hint">รอลุ้นผล...</p></div></div>`;
}

function result(m) {
  document.body.className = m.ok ? 'good' : 'bad';
  (m.ok ? sfx.ok : sfx.bad)();
  navigator.vibrate?.(m.ok ? [40, 40, 40] : 200);
  app.innerHTML = `<div class="${m.ok ? 'pop' : 'shake'}" style="display:contents">
    <div style="width:min(40vw,200px);filter:drop-shadow(0 6px 0 rgba(0,0,0,.25))">${m.ok ? ICON.yes('100%', 3.5) : ICON.no('100%', 3.5)}</div>
    <div class="stack tight"><h1>${m.ok ? 'ถูกต้อง!' : m.na ? 'หมดเวลา!' : 'ผิดจ้า'}</h1>
    ${m.ok ? `<h2>+${m.pts.toLocaleString()} คะแนน</h2>` : ''}
    ${m.streak > 1 ? `<h2>ตอบถูกติดกัน ${m.streak} ข้อ</h2>` : ''}</div>
    <p class="hint">อันดับ ${m.rank.toLocaleString()} / ${m.of.toLocaleString()} · ${m.score.toLocaleString()} คะแนน</p></div>`;
}

function end(m) {
  document.body.className = '';
  sessionStorage.removeItem('qp');
  app.innerHTML = `<h1 class="pop">จบเกม!</h1><div class="bignum" style="font-size:min(20vw,160px)">#${m.rank.toLocaleString()}</div><div class="stack tight"><h2>${m.score.toLocaleString()} คะแนน</h2><p class="hint">จาก ${m.of.toLocaleString()} คน</p></div>`;
  if (m.win) { sfx.fanfare(); confetti(5); }
}
