// One-way, re-runnable import from an existing claude-mem database (~/.claude-mem/claude-mem.db).
// Opens the source read-only; tracks copied ids so every run only adds rows it has not seen.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { saveObservation, saveSummary, touchSession } from './db.mjs';

export const DEFAULT_SOURCE = join(homedir(), '.claude-mem', 'claude-mem.db');
const SOURCE = 'claude-mem';
const TYPE_MAP = { gotcha: 'discovery', security_note: 'decision' };

const list = (v) => {
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
};

export function importClaudeMem(db, file = DEFAULT_SOURCE) {
  if (!existsSync(file)) throw new Error(`no claude-mem database at ${file}`);
  const src = new DatabaseSync(file, { readOnly: true });
  const seen = db.prepare('SELECT 1 FROM imported WHERE source = ? AND kind = ? AND source_id = ?');
  const mark = db.prepare('INSERT INTO imported (source, kind, source_id, local_id) VALUES (?, ?, ?, ?)');
  const counts = { observations: 0, summaries: 0, skipped: 0 };
  db.exec('BEGIN');
  try {
    for (const r of src.prepare('SELECT * FROM observations ORDER BY id').iterate()) {
      if (seen.get(SOURCE, 'observation', String(r.id))) { counts.skipped++; continue; }
      touchSession(db, r.memory_session_id, r.project, null, r.created_at_epoch);
      const id = saveObservation(db, r.memory_session_id, r.project, {
        type: TYPE_MAP[r.type] || r.type,
        title: r.title || r.subtitle || (r.text || '').slice(0, 120) || 'Untitled',
        narrative: r.narrative || r.text || '',
        facts: list(r.facts),
        files: [...new Set([...list(r.files_modified), ...list(r.files_read)])],
        concepts: list(r.concepts),
      }, r.created_at_epoch);
      mark.run(SOURCE, 'observation', String(r.id), id);
      counts.observations++;
    }
    for (const r of src.prepare('SELECT * FROM session_summaries ORDER BY id').iterate()) {
      if (seen.get(SOURCE, 'summary', String(r.id))) { counts.skipped++; continue; }
      touchSession(db, r.memory_session_id, r.project, null, r.created_at_epoch);
      const learned = [r.investigated, r.learned].filter(Boolean).join('\n');
      const id = saveSummary(db, r.memory_session_id, r.project,
        { request: r.request, completed: r.completed, learned, next_steps: r.next_steps }, r.created_at_epoch);
      mark.run(SOURCE, 'summary', String(r.id), id ?? null);
      counts.summaries++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    src.close();
  }
  return counts;
}
export function claudeMemPending(db, file = DEFAULT_SOURCE) {
    try {
          const src = new DatabaseSync(file, { readOnly: true });
          try {
                  const totalObs = src.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
                  const totalSum = src.prepare('SELECT COUNT(*) AS n FROM session_summaries').get().n;
                  const impObs = db.prepare("SELECT COUNT(*) AS n FROM imported WHERE source = 'claude-mem' AND kind = 'observation'").get().n;
                  const impSum = db.prepare("SELECT COUNT(*) AS n FROM imported WHERE source = 'claude-mem' AND kind = 'summary'").get().n;
                  return { observations: totalObs, summaries: totalSum, pending: (totalObs - impObs) + (totalSum - impSum) };
          } finally { src.close(); }
    } catch { return null; }
}
