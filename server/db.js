// Repository over SQLite (node:sqlite, built into Node 22). The game never touches this during play:
// quizzes are read once when a host opens a room, and results are written once when the game ends.
import { DatabaseSync } from 'node:sqlite';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS quizzes (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      pin TEXT, pin_enabled INTEGER NOT NULL DEFAULT 1, results_public INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY, pin TEXT NOT NULL, quiz_id INTEGER, title TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, n_players INTEGER NOT NULL,
      questions_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS results (
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      nick TEXT NOT NULL, rank INTEGER NOT NULL, score INTEGER NOT NULL, correct INTEGER NOT NULL,
      answers_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS results_game ON results(game_id);
    CREATE INDEX IF NOT EXISTS games_quiz ON games(quiz_id, ended_at);
  `);

  // Migration: a database made before fixed PINs has no pin columns. Add them, then give every quiz its own PIN.
  const cols = new Set(db.prepare('PRAGMA table_info(quizzes)').all().map((c) => c.name));
  if (!cols.has('pin')) db.exec('ALTER TABLE quizzes ADD COLUMN pin TEXT');
  if (!cols.has('pin_enabled')) db.exec('ALTER TABLE quizzes ADD COLUMN pin_enabled INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('results_public')) db.exec('ALTER TABLE quizzes ADD COLUMN results_public INTEGER NOT NULL DEFAULT 1');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS quizzes_pin ON quizzes(pin)');

  const q = {
    listQuizzes: db.prepare('SELECT * FROM quizzes ORDER BY updated_at DESC'),
    getQuiz: db.prepare('SELECT * FROM quizzes WHERE id = ?'),
    byPin: db.prepare('SELECT * FROM quizzes WHERE pin = ?'),
    pinTaken: db.prepare('SELECT 1 FROM quizzes WHERE pin = ?'),
    noPin: db.prepare('SELECT id FROM quizzes WHERE pin IS NULL'),
    insQuiz: db.prepare('INSERT INTO quizzes (title, json, updated_at, pin) VALUES (?, ?, ?, ?)'),
    updQuiz: db.prepare('UPDATE quizzes SET title = ?, json = ?, updated_at = ? WHERE id = ?'),
    setPin: db.prepare('UPDATE quizzes SET pin = ? WHERE id = ?'),
    setFlags: db.prepare('UPDATE quizzes SET pin_enabled = ?, results_public = ? WHERE id = ?'),
    delQuiz: db.prepare('DELETE FROM quizzes WHERE id = ?'),
    countQuizzes: db.prepare('SELECT COUNT(*) AS n FROM quizzes'),
    insGame: db.prepare('INSERT INTO games (pin, quiz_id, title, started_at, ended_at, n_players, questions_json) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    insResult: db.prepare('INSERT INTO results (game_id, nick, rank, score, correct, answers_json) VALUES (?, ?, ?, ?, ?, ?)'),
    listGames: db.prepare('SELECT id, title, started_at, ended_at, n_players FROM games ORDER BY ended_at DESC LIMIT 200'),
    getGame: db.prepare('SELECT * FROM games WHERE id = ?'),
    latestGameId: db.prepare('SELECT id FROM games WHERE quiz_id = ? ORDER BY ended_at DESC, id DESC LIMIT 1'),
    gameResults: db.prepare('SELECT nick, rank, score, correct, answers_json FROM results WHERE game_id = ? ORDER BY rank, nick'),
    delGame: db.prepare('DELETE FROM games WHERE id = ?'),
  };

  /** A fresh 6-digit PIN that no quiz uses. */
  const freshPin = () => { let p; do { p = String(randomInt(100000, 1000000)); } while (q.pinTaken.get(p)); return p; };
  for (const { id } of q.noPin.all()) q.setPin.run(freshPin(), id);

  const row = (r) => ({ id: r.id, ...JSON.parse(r.json), updatedAt: r.updated_at, pin: r.pin, pinEnabled: !!r.pin_enabled, resultsPublic: !!r.results_public });
  const tx = (fn) => { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const gameById = (id) => {
    const g = q.getGame.get(id);
    if (!g) return null;
    return {
      id: g.id, title: g.title, startedAt: g.started_at, endedAt: g.ended_at, questions: JSON.parse(g.questions_json),
      results: q.gameResults.all(id).map((r) => ({ nick: r.nick, rank: r.rank, score: r.score, correct: r.correct, answers: JSON.parse(r.answers_json) })),
    };
  };

  return {
    quizzes: () => q.listQuizzes.all().map(row),
    quiz: (id) => { const r = q.getQuiz.get(id); return r ? row(r) : null; },
    quizByPin: (pin) => { const r = q.byPin.get(String(pin)); return r ? row(r) : null; },
    saveQuiz(quiz, id) {
      const json = JSON.stringify(quiz);
      if (id == null) return Number(q.insQuiz.run(quiz.title, json, Date.now(), freshPin()).lastInsertRowid);
      return q.updQuiz.run(quiz.title, json, Date.now(), id).changes ? id : null;
    },
    /** Change a quiz's join-code settings. Returns the updated quiz, or null if it does not exist. */
    updatePin(id, { enabled, resultsPublic, regenerate }) {
      const cur = q.getQuiz.get(id);
      if (!cur) return null;
      q.setFlags.run(enabled ?? !!cur.pin_enabled ? 1 : 0, resultsPublic ?? !!cur.results_public ? 1 : 0, id);
      if (regenerate) q.setPin.run(freshPin(), id);
      return row(q.getQuiz.get(id));
    },
    deleteQuiz: (id) => q.delQuiz.run(id).changes > 0,
    quizCount: () => q.countQuizzes.get().n,

    /** One transaction per finished game. s = Game.summary(). */
    saveGame(s) {
      let gameId;
      tx(() => {
        gameId = Number(q.insGame.run(s.pin, s.quizId, s.title, s.startedAt, s.endedAt, s.players.length, JSON.stringify(s.questions)).lastInsertRowid);
        for (const p of s.players) q.insResult.run(gameId, p.nick, p.rank, p.score, p.correct, JSON.stringify(p.answers));
      });
      return gameId;
    },
    games: () => q.listGames.all(),
    game: gameById,
    /** What a player sees after the game: the ranking of the most recent finished game for this quiz. No answers. */
    latestResults(quizId) {
      const id = q.latestGameId.get(quizId)?.id;
      const g = id && gameById(id);
      if (!g) return null;
      return { title: g.title, endedAt: g.endedAt, questions: g.questions.length, players: g.results.slice(0, 200).map((r) => ({ rank: r.rank, nick: r.nick, score: r.score, correct: r.correct })), of: g.results.length };
    },
    deleteGame: (id) => q.delGame.run(id).changes > 0,
  };
}
