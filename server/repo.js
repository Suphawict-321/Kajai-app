// Repository over SQLite. The game never touches this during play: quizzes are read once when a host opens a room,
// and results are written once when the game ends.
//
// `sql` is a synchronous driver, so one set of queries serves both node:sqlite (db.js) and a Durable Object (worker.js):
//   exec(script)          run statements with no parameters
//   all(query, ...args)   run one statement and return its rows (writes use RETURNING to report what changed)
//   tx(fn)                run fn in one transaction
import { randomInt } from 'node:crypto';

export function createRepo(sql) {
  sql.exec(`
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
  const cols = new Set(sql.all('PRAGMA table_info(quizzes)').map((c) => c.name));
  if (!cols.has('pin')) sql.exec('ALTER TABLE quizzes ADD COLUMN pin TEXT');
  if (!cols.has('pin_enabled')) sql.exec('ALTER TABLE quizzes ADD COLUMN pin_enabled INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('results_public')) sql.exec('ALTER TABLE quizzes ADD COLUMN results_public INTEGER NOT NULL DEFAULT 1');
  sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS quizzes_pin ON quizzes(pin)');

  const one = (query, ...args) => sql.all(query, ...args)[0];

  /** A fresh 6-digit PIN that no quiz uses. */
  const freshPin = () => { let p; do { p = String(randomInt(100000, 1000000)); } while (one('SELECT 1 FROM quizzes WHERE pin = ?', p)); return p; };
  const setPin = (id) => sql.all('UPDATE quizzes SET pin = ? WHERE id = ?', freshPin(), id);
  for (const { id } of sql.all('SELECT id FROM quizzes WHERE pin IS NULL')) setPin(id);

  const row = (r) => ({ id: r.id, ...JSON.parse(r.json), updatedAt: r.updated_at, pin: r.pin, pinEnabled: !!r.pin_enabled, resultsPublic: !!r.results_public });
  const getQuiz = (id) => one('SELECT * FROM quizzes WHERE id = ?', id);
  const gameById = (id) => {
    const g = one('SELECT * FROM games WHERE id = ?', id);
    if (!g) return null;
    return {
      id: g.id, title: g.title, startedAt: g.started_at, endedAt: g.ended_at, questions: JSON.parse(g.questions_json),
      results: sql.all('SELECT nick, rank, score, correct, answers_json FROM results WHERE game_id = ? ORDER BY rank, nick', id)
        .map((r) => ({ nick: r.nick, rank: r.rank, score: r.score, correct: r.correct, answers: JSON.parse(r.answers_json) })),
    };
  };

  return {
    quizzes: () => sql.all('SELECT * FROM quizzes ORDER BY updated_at DESC').map(row),
    quiz: (id) => { const r = getQuiz(id); return r ? row(r) : null; },
    quizByPin: (pin) => { const r = one('SELECT * FROM quizzes WHERE pin = ?', String(pin)); return r ? row(r) : null; },
    saveQuiz(quiz, id) {
      const json = JSON.stringify(quiz);
      if (id == null) return Number(one('INSERT INTO quizzes (title, json, updated_at, pin) VALUES (?, ?, ?, ?) RETURNING id', quiz.title, json, Date.now(), freshPin()).id);
      return one('UPDATE quizzes SET title = ?, json = ?, updated_at = ? WHERE id = ? RETURNING id', quiz.title, json, Date.now(), id) ? id : null;
    },
    /** Change a quiz's join-code settings. Returns the updated quiz, or null if it does not exist. */
    updatePin(id, { enabled, resultsPublic, regenerate }) {
      const cur = getQuiz(id);
      if (!cur) return null;
      sql.all('UPDATE quizzes SET pin_enabled = ?, results_public = ? WHERE id = ?', enabled ?? !!cur.pin_enabled ? 1 : 0, resultsPublic ?? !!cur.results_public ? 1 : 0, id);
      if (regenerate) setPin(id);
      return row(getQuiz(id));
    },
    deleteQuiz: (id) => sql.all('DELETE FROM quizzes WHERE id = ? RETURNING id', id).length > 0,
    quizCount: () => one('SELECT COUNT(*) AS n FROM quizzes').n,

    /** One transaction per finished game. s = Game.summary(). */
    saveGame(s) {
      let gameId;
      sql.tx(() => {
        gameId = Number(one('INSERT INTO games (pin, quiz_id, title, started_at, ended_at, n_players, questions_json) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
          s.pin, s.quizId, s.title, s.startedAt, s.endedAt, s.players.length, JSON.stringify(s.questions)).id);
        for (const p of s.players) sql.all('INSERT INTO results (game_id, nick, rank, score, correct, answers_json) VALUES (?, ?, ?, ?, ?, ?)', gameId, p.nick, p.rank, p.score, p.correct, JSON.stringify(p.answers));
      });
      return gameId;
    },
    games: () => sql.all('SELECT id, title, started_at, ended_at, n_players FROM games ORDER BY ended_at DESC LIMIT 200'),
    game: gameById,
    /** What a player sees after the game: the ranking of the most recent finished game for this quiz. No answers. */
    latestResults(quizId) {
      const id = one('SELECT id FROM games WHERE quiz_id = ? ORDER BY ended_at DESC, id DESC LIMIT 1', quizId)?.id;
      const g = id && gameById(id);
      if (!g) return null;
      return { title: g.title, endedAt: g.endedAt, questions: g.questions.length, players: g.results.slice(0, 200).map((r) => ({ rank: r.rank, nick: r.nick, score: r.score, correct: r.correct })), of: g.results.length };
    },
    deleteGame: (id) => sql.all('DELETE FROM games WHERE id = ? RETURNING id', id).length > 0,
  };
}
