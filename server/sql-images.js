// The Cloudflare side of the picture store: one row per picture, because a Worker has no disk. Same behavior as images.js.
// `sql` is the driver described in repo.js. A Durable Object row holds up to 8 MB and a picture is at most 2 MB.
import { IMAGE_NAME, inspect } from './image-rules.js';

export function createSqlImages(sql, now = Date.now) {
  sql.exec('CREATE TABLE IF NOT EXISTS images (name TEXT PRIMARY KEY, data BLOB NOT NULL, used_at INTEGER NOT NULL)');
  const exists = (name) => IMAGE_NAME.test(name) && sql.all('SELECT 1 FROM images WHERE name = ?', name).length > 0;
  return {
    save(buf) {
      const r = inspect(buf);
      if (r.err) return r;
      sql.all('INSERT INTO images (name, data, used_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET used_at = excluded.used_at', r.name, new Uint8Array(buf), now());
      return r;
    },
    exists,
    read: (name) => (IMAGE_NAME.test(name) ? sql.all('SELECT data FROM images WHERE name = ?', name)[0]?.data ?? null : null),
    gc(referenced, graceMs = 60 * 60 * 1000) {
      const gone = sql.all('SELECT name FROM images WHERE used_at <= ?', now() - graceMs).map((r) => r.name).filter((n) => !referenced.has(n));
      for (const name of gone) sql.all('DELETE FROM images WHERE name = ?', name);
      return gone;
    },
  };
}
