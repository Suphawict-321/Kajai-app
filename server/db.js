// The Node side of repo.js: SQLite from node:sqlite, built into Node 22.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo } from './repo.js';

export function nodeDriver(db) {
  const cache = new Map();
  const prepared = (query) => cache.get(query) ?? cache.set(query, db.prepare(query)).get(query);
  return {
    exec: (script) => db.exec(script),
    all: (query, ...args) => prepared(query).all(...args),
    tx(fn) { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
}

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;'); // a Durable Object has both on its own terms and refuses these
  return createRepo(nodeDriver(db));
}
