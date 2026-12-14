// Shared client helpers: brand, sockets, API calls, sound (WebAudio, no assets), confetti.
export const BRAND = 'คาใจ'; // change the product name here, in one place
const BRAND_SPLIT = 2; // the first BRAND_SPLIT characters stay white, the rest take the accent colour in the logo
export const $ = (s, r = document) => r.querySelector(s);
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const logo = () => `<div class="logo">${esc(BRAND.slice(0, BRAND_SPLIT))}<b>${esc(BRAND.slice(BRAND_SPLIT))}</b></div>`;

// Four answer shapes. Colour AND shape differ, so the game works for colour-blind players too.
export const SHAPES = [
  { c: '#e8505b', name: 'หกเหลี่ยม', d: 'M50 5 L90 27 L90 73 L50 95 L10 73 L10 27 Z' },
  { c: '#0f9d8a', name: 'ดาว', d: 'M50 6 L61 38 L95 38 L67 58 L78 92 L50 71 L22 92 L33 58 L5 38 L39 38 Z' },
  { c: '#e0a100', name: 'หัวใจ', d: 'M50 90 C10 60 5 35 25 20 C40 10 50 22 50 30 C50 22 60 10 75 20 C95 35 90 60 50 90 Z' },
  { c: '#5b5bd6', name: 'หยดน้ำ', d: 'M50 5 C50 5 85 45 85 62 C85 82 69 95 50 95 C31 95 15 82 15 62 C15 45 50 5 50 5 Z' },
];
export const shape = (i, size = '1em') => `<svg viewBox="0 0 100 100" width="${size}" height="${size}" fill="#fff" aria-hidden="true"><path d="${SHAPES[i].d}"/></svg>`;

// Line icons, one set: 1.5 stroke by default, takes the colour of the surrounding text.
const svg = (d, size, sw) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const SPEAKER = '<path d="M11 5 6 9H2v6h4l5 4V5Z"/>';
export const ICON = {
  vol: (s = 20) => svg(`${SPEAKER}<path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>`, s, 1.5),
  mute: (s = 20) => svg(`${SPEAKER}<path d="m22 9-6 6"/><path d="m16 9 6 6"/>`, s, 1.5),
  yes: (s = 28, sw = 3) => svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>', s, sw),
  no: (s = 28, sw = 3) => svg('<path d="m6 6 12 12"/><path d="m18 6-12 12"/>', s, sw),
  eye: (s = 22) => svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>', s, 2),
  eyeOff: (s = 22) => svg('<path d="M10.7 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.2"/><path d="M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/>', s, 2),
};

export function banner(text) {
  let b = $('#banner');
  if (!text) return b?.remove();
  if (!b) { b = document.createElement('div'); b.id = 'banner'; document.body.append(b); }
  b.textContent = text;
}

export function connect(onmsg, { onopen, onclose, retry = true } = {}) {
  let ws, wait = 500;
  const api = { send: (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o)) };
  (function dial() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onopen = () => { wait = 500; banner(''); onopen?.(); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'ping') ws.send('{"t":"pong"}'); else onmsg(m); // heartbeat: a page that stops answering is dropped
    };
    ws.onclose = () => {
      onclose?.();
      if (retry) { banner('กำลังเชื่อมต่อใหม่...'); setTimeout(dial, wait); wait = Math.min(wait * 2, 5000); } else onmsg({ t: 'lost' });
    };
  })();
  return api;
}

// ---- host/admin API with the shared key ----
export const getKey = () => localStorage.getItem('pq-key') || '';
export async function apiFetch(path, { method = 'GET', body, raw } = {}) {
  const r = await fetch(path, { method, headers: { 'x-key': getKey(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (raw) return r;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.err || `HTTP ${r.status}`), { status: r.status });
  return data;
}
/** Resolves once the stored key is accepted (or none is required). Shows a key form inside `mount` otherwise. */
export async function ensureAuth(mount) {
  for (let err = '';;) {
    const a = await apiFetch('/api/auth');
    if (!a.required || a.ok) return;
    if (a.unset) {
      mount.innerHTML = `${logo()}<div class="err keep">server ยังไม่ได้ตั้ง HOST_KEY จึงยังจัดเกมและแก้ควิซไม่ได้ ตั้งค่าแล้วโหลดหน้านี้ใหม่</div>`;
      return new Promise(() => {});
    }
    await new Promise((done) => {
      mount.innerHTML = `${logo()}<form class="card" style="width:min(380px,100%)" id="kf"><h2 style="color:var(--ink)">รหัสผู้จัด</h2><div class="pw"><input id="key" type="password" autocomplete="current-password" placeholder="ใส่รหัสผู้จัด"><button type="button" id="pwt" aria-label="แสดงรหัส" aria-pressed="false">${ICON.eye()}</button></div><button class="big" style="width:100%">เข้าสู่ระบบ</button></form><div class="err keep">${esc(err)}</div>`;
      $('#key').focus();
      $('#pwt').onclick = () => {
        const show = $('#key').type === 'password';
        $('#key').type = show ? 'text' : 'password';
        $('#pwt').innerHTML = show ? ICON.eyeOff() : ICON.eye();
        $('#pwt').setAttribute('aria-label', show ? 'ซ่อนรหัส' : 'แสดงรหัส');
        $('#pwt').setAttribute('aria-pressed', String(show));
        $('#key').focus();
      };
      $('#kf').onsubmit = (e) => { e.preventDefault(); localStorage.setItem('pq-key', $('#key').value); done(); };
    });
    err = 'รหัสไม่ถูกต้อง';
  }
}

// ---- pictures ----
/**
 * Shrink a picture in the browser before upload: longest side at most `maxSide`, saved as JPEG, at most `maxBytes`.
 * Phone photos of 10 MB or more come out at a few hundred KB. A transparent PNG is flattened onto white.
 */
export async function shrinkImage(file, { maxSide = 1600, maxBytes = 2 * 1024 * 1024 } = {}) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error('เปิดไฟล์นี้เป็นรูปไม่ได้ ใช้ไฟล์ JPG, PNG หรือ WebP'); }
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(bmp.width * scale));
  cv.height = Math.max(1, Math.round(bmp.height * scale));
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cv.width, cv.height);
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  bmp.close?.();
  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', quality));
    if (blob && blob.size <= maxBytes) return blob;
  }
  throw new Error('รูปยังใหญ่เกิน 2 MB แม้ย่อแล้ว ลองใช้รูปอื่น');
}

/** Shrink, upload, and return the stored picture's name. */
export async function uploadImage(file) {
  const blob = await shrinkImage(file);
  const r = await fetch('/api/images', { method: 'POST', headers: { 'x-key': getKey(), 'content-type': 'image/jpeg' }, body: blob });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.err || `อัปโหลดไม่สำเร็จ (HTTP ${r.status})`);
  return data.name;
}

// ---- sound ----
let ac;
const ctx = () => (ac ??= new AudioContext());
addEventListener('pointerdown', () => ctx().resume(), { once: true });
addEventListener('keydown', () => ctx().resume(), { once: true });
export const muted = { v: false };
function beep(f, d = 0.12, type = 'square', v = 0.08, when = 0) {
  if (muted.v) return;
  const c = ctx(), o = c.createOscillator(), g = c.createGain(), t0 = c.currentTime + when;
  o.type = type; o.frequency.value = f;
  g.gain.setValueAtTime(v, t0); g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
  o.connect(g).connect(c.destination); o.start(t0); o.stop(t0 + d);
}
export const sfx = {
  tick: () => beep(660, 0.08),
  go: () => { beep(784, 0.12, 'square', 0.1); beep(1175, 0.25, 'square', 0.1, 0.1); },
  join: () => beep(880, 0.06, 'sine', 0.1),
  ok: () => { beep(523, 0.1, 'triangle', 0.18); beep(784, 0.25, 'triangle', 0.18, 0.1); },
  bad: () => { beep(220, 0.15, 'sawtooth', 0.1); beep(150, 0.35, 'sawtooth', 0.1, 0.12); },
  fanfare: () => [523, 659, 784, 1047, 1319].forEach((f, i) => beep(f, 0.3, 'triangle', 0.16, i * 0.13)),
};
// Question music: an 8-step minor-pentatonic loop, synthesized so there is no audio file to license or ship.
const SCALE = [262, 311, 349, 392, 466, 523], PATTERN = [0, 2, 4, 2, 1, 3, 5, 3];
let musicTimer;
export const music = {
  start() { this.stop(); let k = 0; musicTimer = setInterval(() => { beep(SCALE[PATTERN[k % 8]], 0.12, 'triangle', 0.05); if (k % 4 === 0) beep(SCALE[0] / 2, 0.22, 'sine', 0.07); k++; }, 170); },
  stop() { clearInterval(musicTimer); },
};

export function confetti(seconds = 4) {
  const cv = document.createElement('canvas');
  Object.assign(cv.style, { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 50 });
  cv.width = innerWidth; cv.height = innerHeight;
  document.body.append(cv);
  const g = cv.getContext('2d');
  const cols = [...SHAPES.map((s) => s.c), '#ffd23f', '#fff'];
  const ps = Array.from({ length: 160 }, () => ({
    x: Math.random() * cv.width, y: -20 - Math.random() * cv.height * 0.5,
    vx: (Math.random() - 0.5) * 4, vy: 2 + Math.random() * 4, r: 5 + Math.random() * 7,
    a: Math.random() * 6, va: (Math.random() - 0.5) * 0.3, c: cols[(Math.random() * cols.length) | 0],
  }));
  const end = performance.now() + seconds * 1000;
  (function frame(now) {
    g.clearRect(0, 0, cv.width, cv.height);
    for (const p of ps) {
      p.x += p.vx; p.y += p.vy; p.a += p.va;
      g.save(); g.translate(p.x, p.y); g.rotate(p.a); g.fillStyle = p.c; g.fillRect(-p.r, -p.r / 2, p.r * 2, p.r); g.restore();
    }
    if (now < end) requestAnimationFrame(frame); else cv.remove();
  })(performance.now());
}
