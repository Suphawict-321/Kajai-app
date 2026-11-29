// Uploaded quiz images, stored as files named by the SHA-256 of their bytes: the same picture uploaded twice is one file,
// and a name cannot be guessed. Only JPEG, PNG and WebP are accepted, judged by the file's own first bytes, never by the
// name or the Content-Type the client claims. SVG is refused on purpose, because it can carry scripts.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

export function createImages(dir, now = Date.now) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (name) => path.join(dir, name);
  return {
    dir,
    /** @returns {{name:string} | {err:'empty'|'toolarge'|'type'}} */
    save(buf) {
      if (!buf.length) return { err: 'empty' };
      if (buf.length > MAX_IMAGE_BYTES) return { err: 'toolarge' };
      const ext = sniff(buf);
      if (!ext) return { err: 'type' };
      const name = `${createHash('sha256').update(buf).digest('hex')}.${ext}`;
      if (!fs.existsSync(file(name))) {
        const tmp = file(`.${name}.tmp`); // write then rename, so a reader never sees half a file
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file(name));
      } else fs.utimesSync(file(name), new Date(), new Date()); // re-uploading a picture counts as new use
      return { name };
    },
    exists: (name) => IMAGE_NAME.test(name) && fs.existsSync(file(name)),
    path: (name) => (IMAGE_NAME.test(name) ? file(name) : null),
    /**
     * Delete files that no quiz uses. A file younger than `graceMs` is kept, because an admin may have uploaded it
     * a moment ago and not saved the quiz yet. Returns the names deleted.
     */
    gc(referenced, graceMs = 60 * 60 * 1000) {
      const gone = [];
      for (const name of fs.readdirSync(dir)) {
        if (!IMAGE_NAME.test(name) || referenced.has(name)) continue;
        if (now() - fs.statSync(file(name)).mtimeMs < graceMs) continue;
        fs.unlinkSync(file(name));
        gone.push(name);
      }
      return gone;
    },
  };
}

/** Every image name used by a list of quizzes. */
export function referencedImages(quizzes) {
  const names = new Set();
  for (const quiz of quizzes) for (const q of quiz.questions) { if (q.image) names.add(q.image); for (const o of q.optionImages ?? []) if (o) names.add(o); }
  return names;
}
