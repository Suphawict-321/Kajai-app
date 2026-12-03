// JSON API for the admin page: quizzes and finished-game results. Auth is one shared host key.
// Knows nothing about the transport: the caller passes a plain request and writes the plain response (server.js, worker.js).
import { parseQuiz } from './quiz.js';
import { MAX_IMAGE_BYTES } from './image-rules.js';

const MAX_BODY = 256 * 1024;

const readJson = async (req) => { const buf = await req.body(MAX_BODY); try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('bad json'); } };

const json = (status, body) => ({ status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });

const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };

/** One row per player, one column per question holding the points earned (blank = no answer). */
export function gameCsv(g) {
  const head = ['อันดับ', 'ชื่อ', 'คะแนน', 'ตอบถูก', ...g.questions.map((_, k) => `ข้อ ${k + 1}`)];
  const rows = g.results.map((r) => [r.rank, r.nick, r.score, r.correct, ...g.questions.map((_, k) => (r.answers[k] ? r.answers[k][2] : ''))]);
  return '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'; // BOM so Excel reads Thai
}

/**
 * @param {object} deps
 * @param deps.auth {required, unset, isAuthed(key)}
 * @returns {(req: {method: string, path: string, key?: string, body: (limit: number) => Promise<Buffer>}) => Promise<{status: number, headers: object, body: string} | null>}
 *   null when the path is not part of the API. `req.body` rejects with Error('too large') past the limit.
 */
export function createApi({ db, auth, isLive, images, lanAddresses = () => [], onQuizChange = () => {} }) {
  const quizOf = async (req) => parseQuiz(await readJson(req), { imageExists: images.exists });

  return async function handle(req) {
    const p = req.path;
    if (!p.startsWith('/api/')) return null;

    if (p === '/api/auth') return json(200, { required: auth.required, ok: auth.isAuthed(req.key), unset: auth.unset });
    if (!auth.isAuthed(req.key)) return json(401, { err: 'ต้องใส่รหัสผู้จัด' });

    try {
      let m;
      if (p === '/api/lan') return json(200, { addresses: lanAddresses() }); // lets a host who opened localhost show phones a reachable address
      if (p === '/api/quizzes' && req.method === 'GET') {
        return json(200, db.quizzes().map((q) => ({ id: q.id, title: q.title, n: q.questions.length, updatedAt: q.updatedAt, pin: q.pin, pinEnabled: q.pinEnabled, resultsPublic: q.resultsPublic, live: isLive(q.pin) })));
      }
      if ((m = p.match(/^\/api\/quizzes\/(\d+)\/pin$/)) && req.method === 'PATCH') {
        // Join-code settings: { enabled?: boolean, resultsPublic?: boolean, regenerate?: true }
        const id = +m[1], body = await readJson(req);
        const ok = (k) => body[k] === undefined || typeof body[k] === 'boolean';
        if (!ok('enabled') || !ok('resultsPublic') || !ok('regenerate')) return json(400, { err: 'ค่าที่ส่งมาไม่ถูกต้อง' });
        const cur = db.quiz(id);
        if (!cur) return json(404, { err: 'ไม่พบควิซ' });
        if (body.regenerate && isLive(cur.pin)) return json(409, { err: 'มีเกมของควิซนี้เปิดอยู่ เปลี่ยนรหัสไม่ได้ในตอนนี้' });
        const u = db.updatePin(id, body);
        return json(200, { pin: u.pin, pinEnabled: u.pinEnabled, resultsPublic: u.resultsPublic });
      }
      if (p === '/api/images' && req.method === 'POST') {
        // The body is the raw image file. The server decides what it is from its bytes, whatever Content-Type says.
        const r = images.save(await req.body(MAX_IMAGE_BYTES));
        if (r.name) return json(201, { name: r.name });
        if (r.err === 'type') return json(415, { err: 'รับเฉพาะไฟล์ภาพ JPG, PNG หรือ WebP' });
        return json(400, { err: 'ไม่พบข้อมูลรูป' });
      }
      if (p === '/api/quizzes' && req.method === 'POST') {
        const r = await quizOf(req);
        if (r.err) return json(400, { err: r.err });
        const id = db.saveQuiz(r.quiz);
        onQuizChange();
        return json(201, { id });
      }
      if ((m = p.match(/^\/api\/quizzes\/(\d+)$/))) {
        const id = +m[1];
        if (req.method === 'GET') { const q = db.quiz(id); return q ? json(200, q) : json(404, { err: 'ไม่พบควิซ' }); }
        if (req.method === 'PUT') {
          const r = await quizOf(req);
          if (r.err) return json(400, { err: r.err });
          if (db.saveQuiz(r.quiz, id) === null) return json(404, { err: 'ไม่พบควิซ' });
          onQuizChange();
          return json(200, { id });
        }
        if (req.method === 'DELETE') { const ok = db.deleteQuiz(id); if (ok) onQuizChange(); return json(ok ? 200 : 404, {}); }
        return json(405, {});
      }
      if (p === '/api/games' && req.method === 'GET') return json(200, db.games());
      if ((m = p.match(/^\/api\/games\/(\d+)(\.csv)?$/))) {
        const id = +m[1];
        const g = db.game(id);
        if (req.method === 'DELETE') return json(db.deleteGame(id) ? 200 : 404, {});
        if (!g) return json(404, { err: 'ไม่พบผลเกม' });
        if (m[2]) return { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="game-${id}.csv"` }, body: gameCsv(g) };
        return json(200, g);
      }
      return json(404, {});
    } catch (e) {
      return json(e.message === 'too large' ? 413 : 400, { err: e.message === 'too large' ? 'ข้อมูลที่ส่งมาใหญ่เกินกำหนด รูปต้องไม่เกิน 2 MB' : 'คำขอไม่ถูกต้อง' });
    }
  };
}
