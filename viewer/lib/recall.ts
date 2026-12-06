// Server-only, read-only access to the Recall store through the plugin's db.mjs.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import plugin from '../../plugin/.claude-plugin/plugin.json';
import * as dbModule from '../../plugin/scripts/db.mjs';
import { projectId } from '../../plugin/scripts/pid.mjs';

// db.mjs is untyped JS; its inferred signatures are too narrow, so treat it as any.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db: any = dbModule;

export const TYPES = ['decision', 'bugfix', 'feature', 'refactor', 'discovery', 'change'] as const;
export type ObsType = (typeof TYPES)[number];

export interface Observation {
  id: number; session_id: string; project: string; type: ObsType; title: string;
  narrative: string; facts: string[]; files: string[]; concepts: string[]; created_at: number;
}
export interface Summary {
  id: number; session_id: string; project: string; request: string; completed: string;
  learned: string; next_steps: string; created_at: number;
}
export interface Stats {
  observations: number; summaries: number; sessions: number; pending: number; first: number | null;
  projects: { project: string; observations: number; last: number }[];
}

function withDb<T>(fn: (d: unknown) => T): T {
  const d = db.open();
  try {
    d.exec('PRAGMA query_only = ON'); // the viewer must never write
    return fn(d);
  } finally {
    d.close();
  }
}

export const projectName = (p: string): string => db.projectName(p);
export const isType = (t?: string): t is ObsType => !!t && (TYPES as readonly string[]).includes(t);

export const getStats = () => withDb((d) => db.stats(d) as Stats);
export const getRecent = (o: { project?: string; type?: string; limit?: number } = {}) =>
  withDb((d) => db.recent(d, { ...o, type: isType(o.type) ? o.type : undefined }) as Observation[]);
export const searchObs = (o: { query: string; project?: string; type?: string; limit?: number }) =>
  withDb((d) => db.search(d, { ...o, type: isType(o.type) ? o.type : undefined }) as Observation[]);
export const getObservation = (id: number) =>
  withDb((d) => (db.getObservations(d, [id]) as Observation[])[0]);
export const getSummaries = (project: string, limit = 6) =>
  withDb((d) => db.recentSummaries(d, project, limit) as Summary[]);
export interface Tokens { memory: number; runs: number; input: number; output: number; raw: number; cost: number; since: number | null }
export const getTokens = () => withDb((d) => db.tokenStats(d) as Tokens);
export function getInfo() {
  const cfg = db.settings();
  const file = join(db.HOME, 'recall.db');
  let size = 0;
  try { size = statSync(file).size; } catch {}
  return { version: plugin.version as string, size, enabled: cfg.enabled !== false, model: cfg.model as string,
    contextTokens: Math.round(cfg.contextMaxChars / 4) };
}
export const getProjectPath = (project: string) => withDb((d) => db.projectPath(d, project) as string | null);
// URLs carry an opaque project id; map it back to the folder name, or undefined when unknown.
export const resolveProject = (id?: string | null) =>
  id ? getStats().projects.find((p) => projectId(p.project) === id)?.project : undefined;

// shortcut: charts bucket every observation in JS; move to a GROUP BY query past ~100k rows.
export const getSample = () => getRecent({ limit: 1_000_000 });
