// Boundary: untrusted JSON in, a clean Quiz out. Everything past this file trusts the shape.
import { IMAGE_NAME } from './image-rules.js';

export const DEFAULT_WINNERS = 3; // also what quizzes saved before this setting existed get
export const MAX_WINNERS = 10; // what fits on one screen for the MC to read out

const text = (v, max) => (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= max ? v.trim() : null);

/**
 * A quiz question is { prompt, options[], optionImages[], image, correct[], sec }.
 * `optionImages` always has one entry per option (an image name or null). An option needs text, an image, or both.
 * `imageExists` lets the caller check the file store; by default every well-formed name is accepted.
 *
 * `winners` is how many places get a prize: the final screen names that many players.
 *
 * @returns {{quiz: {title:string, winners:number, questions:object[]}} | {err:string}}
 */
export function parseQuiz(raw, { imageExists = () => true } = {}) {
  const title = text(raw?.title, 100);
  if (!title) return { err: 'ต้องใส่ชื่อควิซ (ไม่เกิน 100 ตัวอักษร)' };
  const winners = raw.winners ?? DEFAULT_WINNERS;
  if (!Number.isInteger(winners) || winners < 1 || winners > MAX_WINNERS) return { err: `จำนวนผู้ได้รางวัลต้องอยู่ระหว่าง 1 ถึง ${MAX_WINNERS} คน` };
  if (!Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > 100) return { err: 'ควิซต้องมี 1 ถึง 100 ข้อ' };
  const imageName = (v) => (v == null ? { name: null } : typeof v === 'string' && IMAGE_NAME.test(v) && imageExists(v) ? { name: v } : null);
  const questions = [];
  for (const [k, q] of raw.questions.entries()) {
    const at = `ข้อ ${k + 1}`;
    const prompt = text(q?.prompt, 200);
    if (!prompt) return { err: `${at}: ต้องมีคำถาม (ไม่เกิน 200 ตัวอักษร)` };
    const image = imageName(q.image);
    if (!image) return { err: `${at}: ไม่พบรูปประกอบคำถาม ลองอัปโหลดใหม่` };
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return { err: `${at}: ต้องมี 2 ถึง 4 ตัวเลือก` };
    const given = q.optionImages ?? q.options.map(() => null);
    if (!Array.isArray(given) || given.length !== q.options.length) return { err: `${at}: รูปของตัวเลือกไม่ตรงกับจำนวนตัวเลือก` };
    const optionImages = [];
    const options = [];
    for (const [i, o] of q.options.entries()) {
      const img = imageName(given[i]);
      if (!img) return { err: `${at}: ไม่พบรูปของตัวเลือกที่ ${i + 1} ลองอัปโหลดใหม่` };
      const label = typeof o === 'string' ? o.trim() : '';
      if (label.length > 100) return { err: `${at}: ตัวเลือกต้องไม่เกิน 100 ตัวอักษร` };
      if (!label && !img.name) return { err: `${at}: ตัวเลือกที่ ${i + 1} ต้องมีข้อความหรือรูป` };
      options.push(label);
      optionImages.push(img.name);
    }
    const correct = [...new Set(q.correct)];
    if (!correct.length || !correct.every((c) => Number.isInteger(c) && c >= 0 && c < options.length)) return { err: `${at}: ต้องเลือกคำตอบที่ถูกอย่างน้อย 1 ข้อ` };
    const sec = q.sec;
    if (!Number.isInteger(sec) || sec < 5 || sec > 120) return { err: `${at}: เวลาต้องอยู่ระหว่าง 5 ถึง 120 วินาที` };
    questions.push({ prompt, image: image.name, options, optionImages, correct: correct.sort(), sec });
  }
  return { quiz: { title, winners, questions } };
}
