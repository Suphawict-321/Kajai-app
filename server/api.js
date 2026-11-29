// JSON API for the admin page: quizzes and finished-game results. Auth is one shared host key.
import os from 'node:os';
import { parseQuiz } from './quiz.js';
import { MAX_IMAGE_BYTES } from './images.js';

const MAX_BODY = 256 * 1024;

/**
 * Read a request body of at most `limit` bytes. Past the limit the promise rejects at once and the rest of the body is
 * thrown away unread, so the caller can still send a proper 413 on the same connection.
 */
function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false;
    const chunks = [];
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > limit) { over = true; chunks.length = 0; reject(new Error('too large')); req.resume(); } else chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

const readJson = async (req) => { const buf = await readBuffer(req, MAX_BODY); try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('bad json'); } };

const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };

/** One row per player, one column per question holding the points earned (blank = no answer). */
export function gameCsv(g) {
  const head = ['อันดับ', 'ชื่อ', 'คะแนน', 'ตอบถูก', ...g.questions.map((_, k) => `ข้อ ${k + 1}`)];
  const rows = g.results.map((r) => [r.rank, r.nick, r.score, r.correct, ...g.questions.map((_, k) => (r.answers[k] ? r.answers[k][2] : ''))]);
  return '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'; // BOM so Excel reads Thai
}

/** @returns {(req, res, url: URL) => Promise<boolean>} true when the request was an API request */
export function createApi({ db, authRequired, isAuthed, isLive, images, onQuizChange = () => {} }) {
  const quizOf = async (req) => parseQuiz(await readJson(req), { imageExists: images.exists });
  const json = (res, code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(body)); };

  return async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/')) return false;
    const key = req.headers['x-key'];

    if (p === '/api/auth') { json(res, 200, { required: authRequired, ok: isAuthed(key) }); return true; }
    if (!isAuthed(key)) { json(res, 401, { err: 'ต้องใส่รหัสผู้จัด' }); return true; }

    try {
      let m;
      if (p === '/api/lan') { // lets a host who opened localhost show phones a reachable address
        const addresses = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
        json(res, 200, { addresses });
      } else if (p === '/api/quizzes' && req.method === 'GET') {
        json(res, 200, db.quizzes().map((q) => ({ id: q.id, title: q.title, n: q.questions.length, updatedAt: q.updatedAt, pin: q.pin, pinEnabled: q.pinEnabled, resultsPublic: q.resultsPublic, live: isLive(q.pin) })));
      } else if ((m = p.match(/^\/api\/quizzes\/(\d+)\/pin$/)) && req.method === 'PATCH') {
        // Join-code settings: { enabled?: boolean, resultsPublic?: boolean, regenerate?: true }
        const id = +m[1], body = await readJson(req);
        const ok = (k) => body[k] === undefined || typeof body[k] === 'boolean';
        if (!ok('enabled') || !ok('resultsPublic') || !ok('regenerate')) json(res, 400, { err: 'ค่าที่ส่งมาไม่ถูกต้อง' });
        else {
          const cur = db.quiz(id);
          if (!cur) json(res, 404, { err: 'ไม่พบควิซ' });
          else if (body.regenerate && isLive(cur.pin)) json(res, 409, { err: 'มีเกมของควิซนี้เปิดอยู่ เปลี่ยนรหัสไม่ได้ในตอนนี้' });
          else { const u = db.updatePin(id, body); json(res, 200, { pin: u.pin, pinEnabled: u.pinEnabled, resultsPublic: u.resultsPublic }); }
        }
      } else if (p === '/api/images' && req.method === 'POST') {
        // The body is the raw image file. The server decides what it is from its bytes, whatever Content-Type says.
        const r = images.save(await readBuffer(req, MAX_IMAGE_BYTES));
        if (r.name) json(res, 201, { name: r.name });
        else if (r.err === 'type') json(res, 415, { err: 'รับเฉพาะไฟล์ภาพ JPG, PNG หรือ WebP' });
        else json(res, 400, { err: 'ไม่พบข้อมูลรูป' });
      } else if (p === '/api/quizzes' && req.method === 'POST') {
        const r = await quizOf(req);
        if (r.err) json(res, 400, { err: r.err }); else { const id = db.saveQuiz(r.quiz); onQuizChange(); json(res, 201, { id }); }
      } else if ((m = p.match(/^\/api\/quizzes\/(\d+)$/))) {
        const id = +m[1];
        if (req.method === 'GET') { const q = db.quiz(id); q ? json(res, 200, q) : json(res, 404, { err: 'ไม่พบควิซ' }); }
        else if (req.method === 'PUT') {
          const r = await quizOf(req);
          if (r.err) json(res, 400, { err: r.err }); else if (db.saveQuiz(r.quiz, id) === null) json(res, 404, { err: 'ไม่พบควิซ' }); else { onQuizChange(); json(res, 200, { id }); }
        } else if (req.method === 'DELETE') { const ok = db.deleteQuiz(id); if (ok) onQuizChange(); json(res, ok ? 200 : 404, {}); }
        else json(res, 405, {});
      } else if (p === '/api/games' && req.method === 'GET') {
        json(res, 200, db.games());
      } else if ((m = p.match(/^\/api\/games\/(\d+)(\.csv)?$/))) {
        const id = +m[1];
        const g = db.game(id);
        if (req.method === 'DELETE') json(res, db.deleteGame(id) ? 200 : 404, {});
        else if (!g) json(res, 404, { err: 'ไม่พบผลเกม' });
        else if (m[2]) { res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', `attachment; filename="game-${id}.csv"`); res.end(gameCsv(g)); }
        else json(res, 200, g);
      } else json(res, 404, {});
    } catch (e) {
      json(res, e.message === 'too large' ? 413 : 400, { err: e.message === 'too large' ? 'ข้อมูลที่ส่งมาใหญ่เกินกำหนด รูปต้องไม่เกิน 2 MB' : 'คำขอไม่ถูกต้อง' });
    }
    return true;
  };
}
