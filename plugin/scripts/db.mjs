// Storage: one SQLite file (node:sqlite, built into Node >= 22.13) with FTS5 full-text search.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOME = process.env.RECALL_HOME || join(homedir(), '.recall');

const DEFAULTS = {
  enabled: true,
  model: 'haiku',          // model used to compress tool events into observations
  claudePath: 'claude',    // headless CLI used for compression (uses your Claude login)
  contextObservations: 25, // observations injected at session start
  contextSummaries: 3,     // session summaries injected at session start
  maxEventChars: 4000,     // per tool input/output, before compression
  contextMaxChars: 10000,  // Claude Code moves larger hook output to a file, so stay under it
  skipTools: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'ListMcpResourcesTool', 'AskUserQuestion', 'Skill'],
  projects: {},            // per-project override: { "<folder name>": "on" | "off" }
  viewerDir: '',           // recall/viewer folder; when set, session start launches the viewer if it is down
  viewerPort: 7777,
  viewerAuto: true,        // without viewerDir: download this version's prebuilt viewer once and start it at session start
  updateCheck: true,       // once a day, ask the npm registry for a newer version and say so at session start
};

export const SETTINGS_FILE = join(HOME, 'settings.json');

export function settings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

// Write only the keys that differ from defaults; atomic rename so a crash never leaves half a file.
export function saveSettings(patch) {
  let current = {};
  try { current = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  const next = { ...current, ...patch };
  mkdirSync(HOME, { recursive: true });
  writeFileSync(SETTINGS_FILE + '.tmp', JSON.stringify(next, null, 2) + '\n');
  renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
  return { ...DEFAULTS, ...next };
}

// A project override beats the global switch, so "off globally, on for one repo" works.
export function isEnabled(cfg, project) {
  const o = cfg.projects?.[project];
  return o ? o === 'on' : cfg.enabled !== false;
}

export const DEFAULT_SETTINGS = DEFAULTS;

// Project identity = the working directory's folder name (the same key the old store used, so imports line up).
// Split on both separators: a Windows path seen on Linux (or the reverse) still yields the folder name.
export const projectOf = (cwd) => String(cwd || process.cwd()).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'unknown';
export const projectName = (project) => project;

const MIGRATIONS = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project TEXT NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER, prompt_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    text TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  -- raw tool events waiting for compression; status 0=pending 1=done 2=claimed
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    tool TEXT NOT NULL, input TEXT, output TEXT, created_at INTEGER NOT NULL,
    status INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER
  );
  CREATE INDEX events_pending ON events(status, session_id);
  CREATE TABLE observations (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    type TEXT NOT NULL, title TEXT NOT NULL, narrative TEXT NOT NULL DEFAULT '',
    facts TEXT NOT NULL DEFAULT '[]', files TEXT NOT NULL DEFAULT '[]', concepts TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX observations_project ON observations(project, created_at DESC);
  CREATE TABLE summaries (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    request TEXT NOT NULL DEFAULT '', completed TEXT NOT NULL DEFAULT '',
    learned TEXT NOT NULL DEFAULT '', next_steps TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX summaries_project ON summaries(project, created_at DESC);

  CREATE VIRTUAL TABLE observations_fts USING fts5(
    title, narrative, facts, concepts, files, content='observations', content_rowid='id', tokenize='porter unicode61'
  );
  CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
    INSERT INTO observations_fts(rowid, title, narrative, facts, concepts, files)
    VALUES (new.id, new.title, new.narrative, new.facts, new.concepts, new.files);
  END;
  CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts, concepts, files)
    VALUES ('delete', old.id, old.title, old.narrative, old.facts, old.concepts, old.files);
  END;
  `,
  // v2: remember which rows came from an import so re-running it only copies new rows
  `
  CREATE TABLE imported (
    source TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, local_id INTEGER,
    PRIMARY KEY (source, kind, source_id)
  );
  `,
  // v3: keep the session's working folder so the viewer can show where a project lives
  `ALTER TABLE sessions ADD COLUMN cwd TEXT;`,
  // v4: token use of each compression call, and how much raw tool output it turned into memory
  `CREATE TABLE usage (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    raw_chars INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );`,
  // v5: imported sessions were stamped with the import time; a session starts no later than its first row
  `UPDATE sessions SET started_at = MIN(started_at,
    COALESCE((SELECT MIN(created_at) FROM observations WHERE session_id = sessions.id), started_at),
    COALESCE((SELECT MIN(created_at) FROM summaries WHERE session_id = sessions.id), started_at),
    COALESCE((SELECT MIN(created_at) FROM prompts WHERE session_id = sessions.id), started_at));`,
];

export function open(file = join(HOME, 'recall.db')) {
  if (file !== ':memory:') mkdirSync(HOME, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

const now = () => Date.now();

// Anything inside <private>...</private> never reaches the database.
// Injected harness/context blocks are stripped too, so memory never re-records its own injected text.
export const redact = (s) =>
  s == null ? s : String(s)
    .replace(/<private>[\s\S]*?<\/private>/gi, '[private]')
    .replace(/<(system-reminder|recall-context)>[\s\S]*?<\/\1>/gi, '');

const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n…[${s.length - n} more chars]` : s);

// `at` is the time of the row being stored; the session keeps the earliest one (imports arrive out of order).
export function touchSession(db, sessionId, project, cwd, at = now()) {
  db.prepare(`INSERT INTO sessions (id, project, started_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET started_at = MIN(started_at, excluded.started_at)`).run(sessionId, project, at);
  if (cwd) db.prepare('UPDATE sessions SET cwd = ? WHERE id = ? AND cwd IS NULL').run(String(cwd), sessionId);
}

// Latest known working folder of a project, or null for imported or older sessions.
export function projectPath(db, project) {
  return db.prepare('SELECT cwd FROM sessions WHERE project = ? AND cwd IS NOT NULL ORDER BY started_at DESC LIMIT 1')
    .get(project)?.cwd ?? null;
}

export function addPrompt(db, sessionId, project, text) {
  touchSession(db, sessionId, project);
  db.prepare('INSERT INTO prompts (session_id, project, text, created_at) VALUES (?, ?, ?, ?)')
    .run(sessionId, project, redact(text), now());
  db.prepare('UPDATE sessions SET prompt_count = prompt_count + 1 WHERE id = ?').run(sessionId);
}

export function addEvent(db, sessionId, project, tool, input, output, maxChars = 4000) {
  touchSession(db, sessionId, project);
  const str = (v) => clip(redact(typeof v === 'string' ? v : JSON.stringify(v ?? null)), maxChars);
  db.prepare('INSERT INTO events (session_id, project, tool, input, output, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sessionId, project, tool, str(input), str(output), now());
}

// Atomically claim pending events so two compressors never process the same rows.
// Claims older than 10 minutes are treated as abandoned (crashed compressor) and reclaimed.
export function claimEvents(db, sessionId) {
  const stale = now() - 10 * 60 * 1000;
  const where = sessionId ? 'AND session_id = ?' : '';
  const args = sessionId ? [now(), stale, sessionId] : [now(), stale];
  return db.prepare(
    `UPDATE events SET status = 2, claimed_at = ?
     WHERE (status = 0 OR (status = 2 AND claimed_at < ?)) ${where}
     RETURNING id, session_id, project, tool, input, output, created_at`
  ).all(...args).sort((a, b) => a.id - b.id);
}

export function finishEvents(db, ids, ok) {
  if (!ids.length) return;
  const q = ids.map(() => '?').join(',');
  db.prepare(`UPDATE events SET status = ?, claimed_at = NULL WHERE id IN (${q})`).run(ok ? 1 : 0, ...ids);
}

// The latest few prompts of a session, oldest first: what the user was asking for.
export function lastPrompt(db, sessionId, n = 3) {
  return db.prepare('SELECT text FROM prompts WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, n)
    .reverse().map((r) => r.text.slice(0, 1500)).join('\n---\n');
}

export const sessionHasEvents = (db, sessionId) =>
  !!db.prepare('SELECT 1 FROM events WHERE session_id = ? LIMIT 1').get(sessionId);

const TYPES = new Set(['decision', 'bugfix', 'feature', 'refactor', 'discovery', 'change']);
const arr = (v) => JSON.stringify(Array.isArray(v) ? v.map(String).slice(0, 20) : []);

export function saveObservation(db, sessionId, project, o, createdAt = now()) {
  if (!o || !o.title) return null;
  return db.prepare(
    `INSERT INTO observations (session_id, project, type, title, narrative, facts, files, concepts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId, project, TYPES.has(o.type) ? o.type : 'change',
    redact(String(o.title)).slice(0, 200), redact(String(o.narrative || '')),
    arr(o.facts), arr(o.files), arr(o.concepts), createdAt
  ).lastInsertRowid;
}

export function saveSummary(db, sessionId, project, s, createdAt = now()) {
  if (!s || !(s.request || s.completed || s.learned || s.next_steps)) return null;
  const t = (v) => redact(String(v || ''));
  return db.prepare(
    `INSERT INTO summaries (session_id, project, request, completed, learned, next_steps, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(sessionId, project, t(s.request), t(s.completed), t(s.learned), t(s.next_steps), createdAt).lastInsertRowid;
}

const parseObs = (r) => r && { ...r, facts: JSON.parse(r.facts), files: JSON.parse(r.files), concepts: JSON.parse(r.concepts) };

// Turn free text into a safe FTS5 query: each word quoted, OR-ed, so punctuation can't break syntax.
export function ftsQuery(q) {
  const words = String(q || '').match(/[\p{L}\p{N}_]+/gu) || [];
  return words.map((w) => `"${w}"`).join(' OR ');
}

export function search(db, { query, project, type, limit = 20 } = {}) {
  const fts = ftsQuery(query);
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const filters = [];
  const args = [];
  if (project) { filters.push('o.project = ?'); args.push(projectOf(project)); }
  if (type) { filters.push('o.type = ?'); args.push(type); }
  if (!fts) return recent(db, { project, type, limit: lim });
  const rows = db.prepare(
    `SELECT o.*, bm25(observations_fts, 8, 2, 3, 3, 1) AS rank
     FROM observations_fts JOIN observations o ON o.id = observations_fts.rowid
     WHERE observations_fts MATCH ? ${filters.map((f) => 'AND ' + f).join(' ')}
     ORDER BY rank LIMIT ?`
  ).all(fts, ...args, lim);
  return rows.map(parseObs);
}

export function recent(db, { project, type, limit = 20 } = {}) {
  const filters = [];
  const args = [];
  if (project) { filters.push('project = ?'); args.push(projectOf(project)); }
  if (type) { filters.push('type = ?'); args.push(type); }
  const where = filters.length ? 'WHERE ' + filters.join(' AND ') : '';
  return db.prepare(`SELECT * FROM observations ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...args, Math.min(Math.max(Number(limit) || 20, 1), 1_000_000)).map(parseObs);
}

export function getObservations(db, ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isInteger).slice(0, 100);
  if (!list.length) return [];
  return db.prepare(`SELECT * FROM observations WHERE id IN (${list.map(() => '?').join(',')}) ORDER BY id`)
    .all(...list).map(parseObs);
}

export function recentSummaries(db, project, limit = 3) {
  return db.prepare('SELECT * FROM summaries WHERE project = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(projectOf(project), limit);
}

export function addUsage(db, sessionId, project, u) {
  db.prepare('INSERT INTO usage (session_id, project, input_tokens, output_tokens, raw_chars, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sessionId, project, u.input || 0, u.output || 0, u.raw || 0, u.cost || 0, now());
}

// Token figures for the viewer. Memory size is estimated at 4 characters per token.
export function tokenStats(db) {
  const mem = db.prepare(`SELECT
    (SELECT COALESCE(SUM(length(title) + length(narrative) + length(facts) + length(files) + length(concepts)), 0) FROM observations) +
    (SELECT COALESCE(SUM(length(request) + length(completed) + length(learned) + length(next_steps)), 0) FROM summaries) n`).get().n;
  const u = db.prepare(`SELECT COUNT(*) runs, COALESCE(SUM(input_tokens), 0) input, COALESCE(SUM(output_tokens), 0) output,
    COALESCE(SUM(raw_chars), 0) raw, COALESCE(SUM(cost_usd), 0) cost, MIN(created_at) since FROM usage`).get();
  return { memory: Math.round(mem / 4), runs: u.runs, input: u.input, output: u.output, raw: Math.round(u.raw / 4), cost: u.cost, since: u.since };
}

export function stats(db) {
  const one = (sql) => db.prepare(sql).get().n;
  return {
    observations: one('SELECT COUNT(*) n FROM observations'),
    summaries: one('SELECT COUNT(*) n FROM summaries'),
    sessions: one('SELECT COUNT(*) n FROM sessions'),
    pending: one('SELECT COUNT(*) n FROM events WHERE status != 1'),
    first: db.prepare('SELECT MIN(created_at) n FROM observations').get().n,
    projects: db.prepare(
      'SELECT project, COUNT(*) observations, MAX(created_at) last FROM observations GROUP BY project ORDER BY last DESC'
    ).all(),
  };
}

export function forgetProject(db, project) {
  const p = projectOf(project);
  db.exec('BEGIN');
  try {
    for (const t of ['observations', 'summaries', 'events', 'prompts', 'sessions']) {
      db.prepare(`DELETE FROM ${t} WHERE project = ?`).run(p);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
