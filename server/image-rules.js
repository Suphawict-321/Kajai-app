// What counts as a quiz picture, shared by both places that store them: files (images.js) and SQLite (sql-images.js).
// A picture is named by the SHA-256 of its bytes: the same picture uploaded twice is one entry, and a name cannot be
// guessed. Only JPEG, PNG and WebP are accepted, judged by the file's own first bytes, never by the name or the
// Content-Type the client claims. SVG is refused on purpose, because it can carry scripts.
import { createHash } from 'node:crypto';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const IMAGE_NAME = /^[0-9a-f]{64}\.(jpg|png|webp)$/;
export const IMAGE_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** The real type of an image from its first bytes, or null. */
export function sniff(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** @returns {{name:string} | {err:'empty'|'toolarge'|'type'}} the name an upload gets, or why it is refused */
export function inspect(buf) {
  if (!buf.length) return { err: 'empty' };
  if (buf.length > MAX_IMAGE_BYTES) return { err: 'toolarge' };
  const ext = sniff(buf);
  if (!ext) return { err: 'type' };
  return { name: `${createHash('sha256').update(buf).digest('hex')}.${ext}` };
}

/** Every image name used by a list of quizzes. */
export function referencedImages(quizzes) {
  const names = new Set();
  for (const quiz of quizzes) for (const q of quiz.questions) { if (q.image) names.add(q.image); for (const o of q.optionImages ?? []) if (o) names.add(o); }
  return names;
}
