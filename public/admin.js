import { $, esc, SHAPES, shape, logo, BRAND, apiFetch, ensureAuth, uploadImage } from './fx.js';

document.title = `${BRAND} · ผู้ดูแล`;
const app = $('#app');
const when = (ms) => new Date(ms).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' });
const top = (tab) => `<div class="topbar">${logo()}<nav><a href="#quizzes" class="${tab === 'q' ? 'on' : ''}">ควิซ</a><a href="#games" class="${tab === 'g' ? 'on' : ''}">ผลเกม</a></nav><a class="btn pri" href="/host" target="_blank">จัดเกม</a></div>`;

const blankQ = () => ({ prompt: '', image: null, options: ['', ''], optionImages: [null, null], correct: [], sec: 20 });
const SECS = [5, 10, 15, 20, 30, 45, 60, 90, 120];

await ensureAuth(app);
addEventListener('hashchange', route);
route();

async function route() {
  app.oninput = app.onclick = app.onchange = null;
  const h = location.hash.slice(1) || 'quizzes';
  let m;
  try {
    if (h === 'quizzes') await quizList();
    else if (h === 'quiz-new') await editor(null);
    else if ((m = h.match(/^quiz-(\d+)$/))) await editor(+m[1]);
    else if (h === 'games') await gameList();
    else if ((m = h.match(/^game-(\d+)$/))) await gameDetail(+m[1]);
    else location.hash = '#quizzes';
  } catch (e) {
    if (e.status === 401) { localStorage.removeItem('pq-key'); await ensureAuth(app); route(); }
    else app.innerHTML = `${top('')}<div class="card err">${esc(e.message)}</div>`;
  }
}

// ---------- quizzes ----------
async function quizList() {
  const qs = await apiFetch('/api/quizzes');
  app.innerHTML = `${top('q')}<div class="actions" style="margin:0 0 16px"><a class="btn pri" href="#quiz-new">+ สร้างควิซใหม่</a></div>
    ${qs.map((q) => `<div class="card" data-q="${q.id}" data-title="${esc(q.title)}"><div class="row"><div><b>${esc(q.title)}</b><div class="muted">${q.n} ข้อ · แก้ไขล่าสุด ${when(q.updatedAt)}</div></div>
      <div class="actions" style="margin:0"><a class="btn" href="#quiz-${q.id}">แก้ไข</a><button class="btn danger" data-act="del">ลบ</button></div></div>
      <div class="pinbox ${q.pinEnabled ? '' : 'off'}"><div><span class="muted">รหัสเข้าร่วม</span> <b class="pinbig">${esc(q.pin)}</b>${q.live ? ' <span class="live">กำลังเล่นอยู่</span>' : ''}${q.pinEnabled ? '' : ' <span class="muted">(ปิดอยู่)</span>'}</div>
        <label><input type="checkbox" data-sw="enabled" ${q.pinEnabled ? 'checked' : ''}> เปิดรหัสเข้าร่วม</label>
        <label title="หลังเกมจบ ผู้เล่นที่ใส่รหัสนี้จะเห็นอันดับของเกมล่าสุด"><input type="checkbox" data-sw="resultsPublic" ${q.resultsPublic ? 'checked' : ''}> ให้ผู้เล่นดูผลหลังจบ</label>
        <button class="btn" data-act="regen" ${q.live ? 'disabled title="เปลี่ยนไม่ได้ขณะมีเกมเปิดอยู่"' : ''}>สุ่มรหัสใหม่</button></div></div>`).join('') || '<p class="muted">ยังไม่มีควิซ</p>'}`;
  const patch = async (id, body) => { try { await apiFetch(`/api/quizzes/${id}/pin`, { method: 'PATCH', body }); } catch (err) { alert(err.message); } route(); };
  app.onclick = async (e) => {
    const b = e.target.closest('[data-act]'), card = e.target.closest('[data-q]');
    if (!b || !card) return;
    if (b.dataset.act === 'del' && confirm(`ลบควิซ "${card.dataset.title}"? ผลเกมที่เล่นไปแล้วจะยังอยู่`)) { await apiFetch(`/api/quizzes/${card.dataset.q}`, { method: 'DELETE' }); route(); }
    else if (b.dataset.act === 'regen' && confirm('สุ่มรหัสใหม่? รหัสเดิมจะใช้ไม่ได้ทันที ผู้เล่นต้องใช้รหัสใหม่')) patch(card.dataset.q, { regenerate: true });
  };
  app.onchange = (e) => {
    const sw = e.target.dataset.sw, card = e.target.closest('[data-q]');
    if (!sw || !card) return;
    if (sw === 'enabled' && !e.target.checked && !confirm('ปิดรหัสเข้าร่วม? ผู้เล่นใหม่จะเข้าไม่ได้และดูผลไม่ได้ ผู้ที่อยู่ในเกมที่เปิดอยู่ยังเล่นต่อได้')) { e.target.checked = true; return; }
    patch(card.dataset.q, { [sw]: e.target.checked });
  };
}

async function editor(id) {
  const E = id ? await apiFetch(`/api/quizzes/${id}`) : { title: '', questions: [blankQ()] };
  E.winners ??= 3; // quizzes saved before this setting existed
  for (const q of E.questions) { q.image ??= null; q.optionImages ??= q.options.map(() => null); } // quizzes saved before pictures existed
  const pic = (name, cls) => `<img class="${cls}" src="/img/${esc(name)}" alt="">`;

  const qCard = (q, k) => `<div class="card q" data-k="${k}">
    <div class="row"><b>ข้อ ${k + 1}</b><div class="actions" style="margin:0">
      <button class="btn" data-act="up" ${k === 0 ? 'disabled' : ''}>↑</button><button class="btn" data-act="down" ${k === E.questions.length - 1 ? 'disabled' : ''}>↓</button>
      <select data-f="sec" style="width:auto">${SECS.map((s) => `<option value="${s}" ${s === q.sec ? 'selected' : ''}>${s} วินาที</option>`).join('')}</select>
      <button class="btn danger" data-act="del" ${E.questions.length === 1 ? 'disabled' : ''}>ลบข้อ</button></div></div>
    <textarea data-f="prompt" rows="2" maxlength="200" placeholder="พิมพ์คำถาม" style="margin-top:12px">${esc(q.prompt)}</textarea>
    <div class="imgrow">${q.image ? `${pic(q.image, 'thumb')}<button class="btn danger" data-act="qimg-del">ลบรูป</button>` : ''}
      <label class="btn">${q.image ? 'เปลี่ยนรูปประกอบ' : '+ รูปประกอบคำถาม'}<input type="file" accept="image/*" hidden data-f="qimg"></label></div>
    ${q.options.map((o, i) => `<div class="opt"><span class="badge" style="background:${SHAPES[i].c}">${shape(i, '22px')}</span>
      <input data-f="opt" data-i="${i}" maxlength="100" placeholder="ตัวเลือก ${i + 1}${q.optionImages[i] ? ' (ไม่ใส่ข้อความก็ได้)' : ''}" value="${esc(o)}">
      ${q.optionImages[i] ? `${pic(q.optionImages[i], 'thumb sm')}<button class="btn danger" data-act="oimg-del" data-i="${i}" title="ลบรูปของตัวเลือกนี้">ลบรูป</button>` : `<label class="btn" title="ใส่รูปในตัวเลือกนี้">รูป<input type="file" accept="image/*" hidden data-f="oimg" data-i="${i}"></label>`}
      <label class="muted" style="white-space:nowrap"><input type="checkbox" data-f="cor" data-i="${i}" ${q.correct.includes(i) ? 'checked' : ''}> ถูก</label>
      <button class="btn" data-act="rmopt" data-i="${i}" ${q.options.length <= 2 ? 'disabled' : ''}>✕</button></div>`).join('')}
    ${q.options.length < 4 ? '<div class="actions"><button class="btn" data-act="addopt">+ เพิ่มตัวเลือก</button></div>' : ''}</div>`;

  const draw = () => {
    app.innerHTML = `${top('q')}<div class="card"><label class="muted">ชื่อควิซ</label><input id="title" maxlength="100" placeholder="เช่น ความรู้ความปลอดภัยในโรงงาน" value="${esc(E.title)}">
      <label class="muted" style="display:block;margin-top:16px">จำนวนผู้ได้รางวัล (ชื่อและคะแนนที่ประกาศตอนจบ)<select id="winners" style="width:auto;display:block">${Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}" ${i + 1 === E.winners ? 'selected' : ''}>${i + 1} คน</option>`).join('')}</select></label></div>
      ${E.questions.map(qCard).join('')}
      <div class="actions"><button class="btn" data-act="addq">+ เพิ่มข้อ</button></div>
      <div class="actions"><button class="btn pri" data-act="save">บันทึก</button><a class="btn" href="#quizzes">ยกเลิก</a><span id="msg" class="err"></span></div>`;
  };
  draw();

  // Typing edits the model only. Structure changes redraw, so the cursor never jumps while you type.
  app.oninput = app.onchange = async (e) => {
    const t = e.target, k = +t.closest('[data-k]')?.dataset.k, f = t.dataset.f;
    if (t.type === 'file') { // a file input fires both "input" and "change"; act once
      if (e.type !== 'change' || !t.files[0]) return;
      const msg = $('#msg');
      msg.textContent = 'กำลังย่อและอัปโหลดรูป...';
      try {
        const name = await uploadImage(t.files[0]);
        if (f === 'qimg') E.questions[k].image = name; else E.questions[k].optionImages[+t.dataset.i] = name;
        draw();
      } catch (err) { msg.textContent = err.message; }
      return;
    }
    if (t.id === 'title') E.title = t.value;
    else if (t.id === 'winners') E.winners = +t.value;
    else if (f === 'prompt') E.questions[k].prompt = t.value;
    else if (f === 'opt') E.questions[k].options[+t.dataset.i] = t.value;
    else if (f === 'sec') E.questions[k].sec = +t.value;
    else if (f === 'cor') {
      const q = E.questions[k], i = +t.dataset.i;
      q.correct = t.checked ? [...new Set([...q.correct, i])] : q.correct.filter((x) => x !== i);
    }
  };
  app.onclick = async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const k = +b.closest('[data-k]')?.dataset.k, qs = E.questions, act = b.dataset.act;
    if (act === 'addq') qs.push(blankQ());
    else if (act === 'del') qs.splice(k, 1);
    else if (act === 'up' || act === 'down') { const j = act === 'up' ? k - 1 : k + 1; [qs[k], qs[j]] = [qs[j], qs[k]]; }
    else if (act === 'addopt') { qs[k].options.push(''); qs[k].optionImages.push(null); }
    else if (act === 'qimg-del') qs[k].image = null;
    else if (act === 'oimg-del') qs[k].optionImages[+b.dataset.i] = null;
    else if (act === 'rmopt') { const i = +b.dataset.i, q = qs[k]; q.options.splice(i, 1); q.optionImages.splice(i, 1); q.correct = q.correct.filter((x) => x !== i).map((x) => (x > i ? x - 1 : x)); }
    else if (act === 'save') {
      try { await apiFetch(id ? `/api/quizzes/${id}` : '/api/quizzes', { method: id ? 'PUT' : 'POST', body: E }); location.hash = '#quizzes'; }
      catch (err) { $('#msg').textContent = err.message; }
      return;
    }
    draw();
  };
}

// ---------- results ----------
async function gameList() {
  const gs = await apiFetch('/api/games');
  app.innerHTML = `${top('g')}${gs.length ? `<div class="card"><table><tr><th>เวลา</th><th>ควิซ</th><th>ผู้เล่น</th><th></th></tr>
    ${gs.map((g) => `<tr><td>${when(g.ended_at)}</td><td>${esc(g.title)}</td><td>${g.n_players}</td><td><a class="btn" href="#game-${g.id}">ดูผล</a></td></tr>`).join('')}</table></div>` : '<p class="muted">ยังไม่มีเกมที่เล่นจบ</p>'}`;
}

async function gameDetail(id) {
  const g = await apiFetch(`/api/games/${id}`);
  const n = g.results.length;
  const qRows = g.questions.map((q, k) => {
    const right = (q.dist ?? []).reduce((s, d, i) => s + (q.correct.includes(i) ? d : 0), 0);
    const answered = (q.dist ?? []).reduce((s, d) => s + d, 0);
    const pct = n ? Math.round((100 * right) / n) : 0;
    return `<tr><td>${k + 1}</td><td>${esc(q.prompt)}</td><td><span class="meter ${pct < 50 ? 'low' : ''}"><i style="width:${pct}%"></i></span> ${pct}%</td><td class="muted">${n - answered} คนไม่ตอบ</td></tr>`;
  }).join('');
  app.innerHTML = `${top('g')}<div class="card"><div class="row"><div><h2>${esc(g.title)}</h2><div class="muted">${when(g.endedAt)} · ${n} คน</div></div>
      <div class="actions" style="margin:0"><button class="btn pri" data-act="csv">ดาวน์โหลด CSV</button><button class="btn danger" data-act="del">ลบผลนี้</button></div></div></div>
    <div class="card"><h2 style="margin-bottom:4px">ตอบถูกรายข้อ</h2><table><tr><th>ข้อ</th><th>คำถาม</th><th>ตอบถูก</th><th></th></tr>${qRows}</table></div>
    <div class="card"><h2 style="margin-bottom:4px">อันดับ</h2><table><tr><th>#</th><th>ชื่อ</th><th>คะแนน</th><th>ตอบถูก</th></tr>
      ${g.results.map((r) => `<tr><td>${r.rank}</td><td>${esc(r.nick)}</td><td>${r.score.toLocaleString()}</td><td>${r.correct}/${g.questions.length}</td></tr>`).join('')}</table></div>`;
  app.onclick = async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'csv') {
      const blob = await (await apiFetch(`/api/games/${id}.csv`, { raw: true })).blob();
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `game-${id}.csv` });
      a.click(); URL.revokeObjectURL(a.href);
    } else if (act === 'del' && confirm('ลบผลเกมนี้ถาวร?')) { await apiFetch(`/api/games/${id}`, { method: 'DELETE' }); location.hash = '#games'; }
  };
}
