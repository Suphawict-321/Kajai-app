// The Node side of the picture store: one file per picture. The rules are in image-rules.js.
import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_NAME, inspect } from './image-rules.js';

export { MAX_IMAGE_BYTES, IMAGE_NAME, IMAGE_TYPES, sniff, referencedImages } from './image-rules.js';

export function createImages(dir, now = Date.now) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (name) => path.join(dir, name);
  return {
    dir,
    /** @returns {{name:string} | {err:'empty'|'toolarge'|'type'}} */
    save(buf) {
      const r = inspect(buf);
      if (r.err) return r;
      const { name } = r;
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
