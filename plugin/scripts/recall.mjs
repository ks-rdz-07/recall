#!/usr/bin/env node
// Recall CLI: Claude Code hook handler, MCP server and user commands.
import { readFileSync, appendFileSync, mkdirSync, statSync, existsSync, writeFileSync, readdirSync, realpathSync, rmSync, renameSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import * as store from './db.mjs';
import { projectId } from './pid.mjs';
import { compress } from './compress.mjs';
import { serveMcp } from './mcp.mjs';
import { importClaudeMem, claudeMemPending, DEFAULT_SOURCE } from './import.mjs';
import { recordTranscript } from './transcript.mjs';
import { c, banner, spinner, ok, warn, fail, kv, typeTag } from './ui.mjs';

const SELF = fileURLToPath(import.meta.url);
// plugin.json ships in both the npm package and the Claude Code plugin cache, so it is the one version source.
export const VERSION = createRequire(import.meta.url)('../.claude-plugin/plugin.json').version;

// One line per entry: messages can carry text from the network or a model, so control characters
// (newlines included) are flattened and length is capped. Nobody can forge extra log lines.
export const logLine = (msg) => String(msg).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 2000);

function log(msg) {
  try {
    mkdirSync(store.HOME, { recursive: true });
    appendFileSync(join(store.HOME, 'recall.log'), `${new Date().toISOString()} ${logLine(msg)}\n`);
  } catch {}
}

const readStdin = () => {
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
};

// Compression is slow (a model call), so hooks always run it in a detached background process.
function compressInBackground(sessionId) {
  const args = [SELF, 'compress', ...(sessionId ? [sessionId] : [])];
  spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

// ---------- viewer ----------
export const viewerUrl = (cfg, project) => `http://localhost:${cfg.viewerPort}/${project ? `project?p=${projectId(project)}` : ''}`;

const portOpen = (port) => new Promise((done) => {
  const s = connect(port, '127.0.0.1');
  s.setTimeout(500, () => { s.destroy(); done(false); });
  s.once('connect', () => { s.destroy(); done(true); });
  s.once('error', () => done(false));
});

// Prebuilt viewer (Next.js standalone) attached to the GitHub release of the same version.
const viewerAsset = () => process.env.RECALL_VIEWER_URL
  || `https://github.com/ks-rdz-07/recall/releases/download/v${VERSION}/recall-viewer.tgz`;
export const managedViewerDir = () => join(store.HOME, 'viewer', VERSION);

// Windows ships bsdtar in System32; Git's GNU tar on PATH misreads "C:\..." as a remote host.
const tarBin = () => {
  const sys = process.platform === 'win32' && join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return sys && existsSync(sys) ? sys : 'tar';
};

// The release lists SHA-256 sums next to its files; a download that does not match is never unpacked.
async function expectedSha256(sumsUrl, name) {
  const r = await fetch(sumsUrl, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`checksum list download failed: ${Math.trunc(r.status)}`);
  const line = (await r.text()).split('\n').find((l) => l.trim().endsWith(` ${name}`) || l.trim().endsWith(`*${name}`));
  const sum = line?.trim().split(/\s+/)[0]?.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sum || '')) throw new Error(`no checksum for ${name}`);
  return sum;
}

export async function installViewer(dir, url = viewerAsset()) {
  const name = url.split('/').pop();
  const want = await expectedSha256(url.replace(/[^/]+$/, 'SHA256SUMS.txt'), name);
  const r = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!r.ok) throw new Error(`viewer download failed: ${Math.trunc(r.status)} ${url}`);
  const data = Buffer.from(await r.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== want) throw new Error('viewer download does not match its checksum');
  const tmp = `${dir}.part-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  // The verified archive goes to tar on stdin: it is never written to disk as a file.
  const t = spawnSync(tarBin(), ['-xzf', '-', '-C', tmp], { input: data, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 20 });
  if (t.status !== 0) { rmSync(tmp, { recursive: true, force: true }); throw new Error(`could not unpack the viewer: ${t.stderr || t.error}`); }
  if (!existsSync(join(tmp, 'server.js'))) { rmSync(tmp, { recursive: true, force: true }); throw new Error('viewer archive has no server.js'); }
  try { renameSync(tmp, dir); } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(join(dir, 'server.js'))) throw e; // another session installed it first
  }
  // Drop viewers of other versions; a folder still in use by a running viewer is left for next time.
  const parent = dirname(dir);
  for (const old of readdirSync(parent)) {
    if (join(parent, old) !== dir && !old.includes('.part-')) try { rmSync(join(parent, old), { recursive: true, force: true }); } catch {}
  }
}

// Start the viewer unless something already listens on its port: a development checkout (viewerDir)
// or, by default, the prebuilt viewer for this version, downloaded once into ~/.recall/viewer/<version>.
// shortcut: a viewer from an older version keeps running after an upgrade until it stops; restart it in recall upgrade (#18).
async function ensureViewer(cfg) {
  if (!cfg.viewerDir && !cfg.viewerAuto) return 'off';
  if (await portOpen(cfg.viewerPort)) return 'running';
  const port = String(cfg.viewerPort);
  let cwd, args, env = process.env;
  if (cfg.viewerDir) {
    const next = join(cfg.viewerDir, 'node_modules', 'next', 'dist', 'bin', 'next');
    if (!existsSync(next) || !existsSync(join(cfg.viewerDir, '.next', 'BUILD_ID'))) return 'not built';
    cwd = cfg.viewerDir;
    args = [next, 'start', '-H', '127.0.0.1', '-p', port];
  } else {
    cwd = managedViewerDir();
    if (!existsSync(join(cwd, 'server.js'))) await installViewer(cwd);
    args = [join(cwd, 'server.js')];
    env = { ...process.env, PORT: port, HOSTNAME: '127.0.0.1' };
  }
  spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return 'started';
}

// ---------- updates ----------
const PKG = '@radaz-tech/recall';
const DAY = 24 * 60 * 60 * 1000;
const updateFile = () => join(store.HOME, 'update.json');
export const newer = (a, b) => {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const readUpdate = () => { try { return JSON.parse(readFileSync(updateFile(), 'utf8')); } catch { return {}; } };

// Asks the public npm registry for the latest version. Sends nothing about the user or their memory.
async function checkUpdate() {
  const r = await fetch(`https://registry.npmjs.org/${PKG}/latest`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`npm registry answered ${Math.trunc(r.status)}`);
  const { version } = await r.json();
  // Store only a plain x.y.z: the value is shown to the user and later used in an npm command.
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('unexpected version from the npm registry');
  mkdirSync(store.HOME, { recursive: true });
  writeFileSync(updateFile(), JSON.stringify({ checked: Date.now(), latest: version }));
  return version;
}

export function updateNote() {
  const u = readUpdate();
  return u.latest && newer(u.latest, VERSION) ? `Recall ${u.latest} is available (you have ${VERSION}). Update with: recall upgrade` : '';
}

// Interactive compression: a child process does the blocking work and streams progress,
// so the spinner here keeps animating.
function compressWithSpinner(sessionId, label = 'Compressing memory') {
  const spin = spinner(label);
  return new Promise((done) => {
    const child = spawn(process.execPath, [SELF, 'compress', ...(sessionId ? [sessionId] : []), '--progress'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    createInterface({ input: child.stdout }).on('line', (l) => {
      const m = l.match(/^progress (\d+)\/(\d+)/);
      if (m) spin.update(`${label} ${c.amber(`${m[1]}/${m[2]}`)} batches`);
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      spin.stop();
      if (code === 0) ok('Memory saved');
      else fail(`Compression failed, events kept for retry: ${err.trim().split('\n').pop() || 'exit ' + code}`);
      done(code === 0);
    });
  });
}

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const short = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

export function buildContext(db, project, cfg = store.settings()) {
  const sums = store.recentSummaries(db, project, cfg.contextSummaries);
  const obs = store.recent(db, { project, limit: cfg.contextObservations });
  if (!sums.length && !obs.length) return '';
  const head = `# Recall: memory from earlier sessions in ${project}`;
  const tail = 'Use the recall_search and recall_get tools to look up details or older memory.';
  const sumLines = sums.flatMap((s) => [
    `- ${ago(s.created_at)}: ${short(s.request, 160)}`,
    ...(s.completed ? [`  done: ${short(s.completed, 240)}`] : []),
    ...(s.next_steps ? [`  next: ${short(s.next_steps, 200)}`] : []),
  ]);
  const obsLines = obs.map((o) => `- #${o.id} [${o.type}] ${o.title} (${ago(o.created_at)}): ${short(o.narrative, 180)}`);
  const render = () => [head,
    ...(sumLines.length ? ['', '## Recent sessions', ...sumLines] : []),
    ...(obsLines.length ? ['', '## Observations (newest first)', ...obsLines] : []),
    '', tail].join('\n');
  // Drop the oldest observations until the block fits the hook output limit.
  let out = render();
  while (out.length > cfg.contextMaxChars && obsLines.length) { obsLines.pop(); out = render(); }
  return out.slice(0, cfg.contextMaxChars);
}

const OWN_TOOL = /(^|__)recall_/;

export function handleHook(event, input, db = store.open()) {
  const cfg = store.settings();
  const project = store.projectOf(input.cwd);
  if (!store.isEnabled(cfg, project)) return '';
  const sid = input.session_id || 'unknown';
  switch (event) {
    case 'session-start': {
      compressInBackground(); // recover anything a crashed or interrupted session left pending
      const ctx = buildContext(db, project, cfg);
      const out = ctx ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } } : {};
      if (cfg.updateCheck && Date.now() - (readUpdate().checked || 0) > DAY) {
        spawn(process.execPath, [SELF, 'update-check'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      }
      const notes = [];
      if (cfg.updateCheck && updateNote()) notes.push(updateNote());
      if (cfg.viewerDir || cfg.viewerAuto) {
        // The port check (and a first-run download) is async and the hook must stay fast, so a detached child starts the viewer.
        spawn(process.execPath, [SELF, 'viewer', '--ensure'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        // The viewer has a page for a project only once it has observations; until then link the overview.
        const stored = db.prepare('SELECT 1 FROM observations WHERE project = ? LIMIT 1').get(project);
        notes.push(`Recall viewer: ${viewerUrl(cfg, stored ? project : undefined)}`);
      }
      if (notes.length) out.systemMessage = notes.join('\n');
      return Object.keys(out).length ? JSON.stringify(out) : '';
    }
    case 'prompt':
      store.touchSession(db, sid, project, input.cwd);
      if (input.prompt) store.addPrompt(db, sid, project, input.prompt);
      return '';
    case 'tool': {
      const tool = input.tool_name || '?';
      if (cfg.skipTools.includes(tool) || OWN_TOOL.test(tool)) return '';
      store.touchSession(db, sid, project, input.cwd);
      store.addEvent(db, sid, project, tool, input.tool_input, input.tool_response ?? input.error, cfg.maxEventChars);
      return '';
    }
    case 'stop':
      compressInBackground(sid);
      return '';
    case 'session-end':
      db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(Date.now(), sid);
      compressInBackground(sid);
      return '';
    default:
      throw new Error(`unknown hook event: ${event}`);
  }
}

// ---------- user commands ----------

function printObs(o, full = false) {
  console.log(`${c.gray('#' + o.id)} ${typeTag(o.type)} ${c.bold(o.title)}`);
  console.log(`   ${c.amber(o.project)} ${c.gray('· ' + ago(o.created_at))}`);
  if (full) {
    if (o.narrative) console.log('\n' + o.narrative.replace(/^/gm, '   '));
    if (o.facts.length) console.log(`\n   ${c.bold('Facts')}\n` + o.facts.map((f) => `   ${c.amber('›')} ${f}`).join('\n'));
    if (o.files.length) console.log(`\n   ${c.bold('Files')}  ${o.files.map(c.blue).join(c.gray(', '))}`);
    if (o.concepts.length) console.log(`   ${c.bold('Tags')}   ${o.concepts.map((t) => c.pink('#' + t)).join(' ')}`);
  } else if (o.narrative) {
    console.log(`   ${c.dim(short(o.narrative, 160))}`);
  }
  console.log();
}

function parseArgs(args) {
  const flags = {}, rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith('--')) flags[k] = args[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

const here = () => store.projectOf(process.cwd());
const fileSize = (f) => { try { return statSync(f).size; } catch { return 0; } };
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

function claudeAvailable(cfg) {
  const r = spawnSync(cfg.claudePath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (!r.error && r.status === 0) return r.stdout.trim();
  const s = spawnSync(cfg.claudePath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000, shell: true });
  return !s.error && s.status === 0 ? s.stdout.trim() : null;
}

function pluginInstalled() {
  try {
    const f = JSON.parse(readFileSync(join(claudeDir(), 'plugins', 'installed_plugins.json'), 'utf8'));
    return Object.keys(f.plugins || f).some((k) => k.startsWith('recall@'));
  } catch { return false; }
}

const HELP = [
  ['Memory', [
    ['status', 'what Recall is doing right now'],
    ['search <words>', 'full-text search  [--project p] [--type t] [--limit n]'],
    ['recent', 'latest observations  [--project p] [--today|--week]'],
    ['show <id...>', 'full detail of observations'],
    ['context', 'preview what the next session in this folder will see'],
    ['projects', 'every project with counts and last activity'],
  ]],
  ['Control', [
    ['on | off', 'turn capture on/off globally  [--project p | --here]'],
    ['record <transcript.jsonl>', 'save memory from a past session, offline'],
    ['sessions', 'list Claude transcripts that can be recorded'],
    ['compress', 'process pending tool events now'],
    ['config [key] [value]', 'show or change settings'],
  ]],
  ['Data', [
    ['import', 'copy memory from claude-mem (re-run to sync new rows)  [--from db]'],
    ['export', 'write memory as JSON  [--project p] [--out file]'],
    ['forget --project p', 'delete all memory for a project'],
    ['doctor', 'check Node, SQLite, the claude CLI and the plugin'],
    ['upgrade', 'update the CLI and the Claude Code plugin to the latest version'],
    ['viewer [--dir path]', 'start the web viewer, print this project page; then autostarts per session'],
  ]],
  ['Integration', [
    ['mcp', 'MCP server over stdio (used by the plugin)'],
    ['hook <event>', 'Claude Code hook entry point'],
  ]],
];

async function help() {
  await banner(`v${VERSION} · persistent memory for Claude Code`);
  console.log();
  for (const [group, rows] of HELP) {
    console.log(c.bold(c.amber(group)));
    for (const [cmd, desc] of rows) console.log(`  ${c.bold(('recall ' + cmd).padEnd(34))} ${c.gray(desc)}`);
    console.log();
  }
  console.log(c.gray(`  data: ${store.HOME}`));
}

async function status(db) {
  const cfg = store.settings();
  const s = store.stats(db);
  const p = here();
  await banner(`v${VERSION}`);
  console.log();
  const on = (b) => (b ? c.green('● on') : c.red('○ off'));
  kv('capture', on(cfg.enabled !== false) + c.gray(' (global)'));
  kv('this project', `${on(store.isEnabled(cfg, p))} ${c.amber(p)}${cfg.projects?.[p] ? c.gray(' (override)') : ''}`);
  kv('plugin', pluginInstalled() ? c.green('installed') : c.gold('not installed in Claude Code'));
  kv('memory', `${c.bold(s.observations)} observations · ${s.summaries} summaries · ${s.sessions} sessions`);
  kv('pending', s.pending ? c.gold(`${s.pending} tool events waiting`) : c.green('nothing waiting'));
  const last = store.recent(db, { limit: 1 })[0];
  kv('last saved', last ? `${ago(last.created_at)} · ${short(last.title, 60)}` : c.gray('never'));
  kv('database', mb(fileSize(join(store.HOME, 'recall.db'))));
  kv('model', cfg.model);
  kv('version', updateNote() ? c.gold(updateNote()) : `${VERSION}${readUpdate().latest ? c.gray(' (latest)') : ''}`);
}

function listSessions(db) {
  const root = join(claudeDir(), 'projects');
  const rows = [];
  for (const dir of existsSync(root) ? readdirSync(root) : []) {
    if (dir.includes('observer-sessions')) continue;
    for (const f of readdirSync(join(root, dir)).filter((n) => n.endsWith('.jsonl'))) {
      const path = join(root, dir, f);
      rows.push({ path, id: f.replace('.jsonl', ''), mtime: statSync(path).mtimeMs });
    }
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows.slice(0, 20).map((r) => ({ ...r, recorded: store.sessionHasEvents(db, r.id) }));
}

const typed = (v) => (v === 'true' ? true : v === 'false' ? false : /^-?\d+$/.test(v) ? Number(v) : v);

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...args] = argv;
  if (cmd === 'hook') {
    // Hooks must never break the user's session: swallow and log every error, always exit 0.
    if (process.env.RECALL_CHILD) return;
    try {
      const out = handleHook(args[0], readStdin());
      if (out) process.stdout.write(out);
    } catch (e) {
      log(`hook ${args[0]} failed: ${e.stack || e.message}`);
    }
    return;
  }
  if (cmd === 'mcp') return serveMcp();
  if (cmd === 'update-check') {
    try { await checkUpdate(); } catch (e) { log(`update check failed: ${e.message}`); }
    return;
  }
  if (cmd === 'viewer' && args.includes('--ensure')) {
    try {
      const r = await ensureViewer(store.settings());
      if (r === 'not built') log('viewer not started: viewerDir has no build (run npm install && npm run build there)');
    } catch (e) { log(`viewer not started: ${e.message}`); }
    return;
  }
  if (cmd === 'compress' && (process.env.RECALL_CHILD || args.includes('--progress') || !process.stdout.isTTY)) {
    if (process.env.RECALL_CHILD) return;
    const progress = args.includes('--progress');
    const sid = args.find((a) => !a.startsWith('--'));
    try {
      compress(store.open(), sid, undefined, (n, t) => progress && console.log(`progress ${n}/${t}`));
    } catch (e) {
      log(`compress failed: ${e.message}`);
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }

  const { flags, rest } = parseArgs(args);
  const db = store.open();
  const project = flags.here ? here() : flags.project;
  switch (cmd) {
    case 'status':
      return status(db);
    case 'search': {
      const rows = store.search(db, { query: rest.join(' '), project, type: flags.type, limit: flags.limit || 15 });
      if (!rows.length) return warn('No matches.');
      console.log(c.gray(`${rows.length} result${rows.length > 1 ? 's' : ''}\n`));
      return rows.forEach((o) => printObs(o));
    }
    case 'recent': {
      const since = flags.today ? Date.now() - 864e5 : flags.week ? Date.now() - 7 * 864e5 : 0;
      const rows = store.recent(db, { project, type: flags.type, limit: flags.limit || 15 }).filter((o) => o.created_at >= since);
      if (!rows.length) return warn('No memory yet.');
      return rows.forEach((o) => printObs(o));
    }
    case 'show':
      return store.getObservations(db, rest).forEach((o) => printObs(o, true));
    case 'context': {
      const ctx = buildContext(db, project || here());
      return ctx ? console.log(ctx) : warn(`No memory for ${project || here()} yet.`);
    }
    case 'projects':
    case 'stats': {
      const s = store.stats(db);
      const cfg = store.settings();
      if (!s.projects.length) return warn('No memory yet.');
      const max = Math.max(...s.projects.map((p) => p.observations));
      for (const p of s.projects) {
        const bar = c.amber('█'.repeat(Math.max(1, Math.round((p.observations / max) * 20))));
        const off = store.isEnabled(cfg, p.project) ? '' : c.red(' off');
        console.log(`  ${p.project.padEnd(28)} ${String(p.observations).padStart(5)} ${bar} ${c.gray(ago(p.last))}${off}`);
      }
      return;
    }
    case 'on':
    case 'off': {
      const cfg = store.settings();
      if (project) {
        store.saveSettings({ projects: { ...cfg.projects, [project]: cmd } });
        return ok(`Capture ${cmd === 'on' ? c.green('on') : c.red('off')} for ${c.amber(project)}`);
      }
      store.saveSettings({ enabled: cmd === 'on' });
      return ok(`Capture ${cmd === 'on' ? c.green('on') : c.red('off')} globally`);
    }
    case 'record': {
      if (!rest[0]) return fail('record needs a transcript path (see: recall sessions)');
      const r = recordTranscript(db, resolve(rest[0]));
      if (r.skipped) return warn(`Skipped: ${r.skipped}`);
      ok(`Read ${r.prompts} prompts and ${r.events} tool calls from ${c.amber(r.project)}`);
      if (r.events && !flags['no-compress']) {
        const good = await compressWithSpinner(r.sessionId);
        if (!good) process.exitCode = 1;
      }
      return;
    }
    case 'sessions': {
      const rows = listSessions(db);
      if (!rows.length) return warn('No Claude transcripts found.');
      for (const r of rows) {
        const mark = r.recorded ? c.green('✔ recorded') : c.gold('○ not yet');
        console.log(`  ${mark.padEnd(22)} ${c.gray(ago(r.mtime).padEnd(9))} ${r.path}`);
      }
      return console.log(c.gray('\n  record one with: recall record <path>'));
    }
    case 'compress':
      return void (await compressWithSpinner(rest[0]));
    case 'config': {
      const cfg = store.settings();
      if (!rest[0]) return console.log(JSON.stringify(cfg, null, 2));
      if (rest[1] === undefined) return console.log(JSON.stringify(cfg[rest[0]]));
      if (!(rest[0] in store.DEFAULT_SETTINGS)) return fail(`unknown setting: ${rest[0]}`);
      store.saveSettings({ [rest[0]]: typed(rest[1]) });
      return ok(`${rest[0]} = ${rest[1]}`);
    }
    case 'import': {
      const spin = spinner('Importing from claude-mem');
      try {
        const n = importClaudeMem(db, flags.from || DEFAULT_SOURCE);
        spin.stop();
        return ok(`Imported ${c.bold(n.observations)} observations and ${c.bold(n.summaries)} summaries ${c.gray(`(${n.skipped} already imported)`)}`);
      } catch (e) {
        spin.stop();
        process.exitCode = 1;
        return fail(e.message);
      }
    }
    case 'export': {
      const data = {
        version: VERSION, exported_at: new Date().toISOString(),
        observations: store.recent(db, { project, limit: 500000 }),
        summaries: db.prepare(`SELECT * FROM summaries ${project ? 'WHERE project = ?' : ''} ORDER BY created_at`)
          .all(...(project ? [project] : [])),
      };
      if (typeof flags.out === 'string') {
        writeFileSync(flags.out, JSON.stringify(data, null, 2));
        return ok(`Wrote ${data.observations.length} observations to ${flags.out}`);
      }
      return console.log(JSON.stringify(data, null, 2));
    }
    case 'forget':
      if (!project) { process.exitCode = 1; return fail('forget needs --project <name> or --here'); }
      if (!flags.yes) {
        const n = store.recent(db, { project, limit: 500000 }).length;
        return warn(`This deletes ${n} observations for ${project}. Re-run with --yes to confirm.`);
      }
      store.forgetProject(db, project);
      return ok(`Deleted all memory for ${project}`);
    case 'doctor': {
      const cfg = store.settings();
      const [maj, min] = process.versions.node.split('.').map(Number);
      const check = (good, label, hint) => (good ? ok(label) : fail(`${label}${hint ? c.gray('  → ' + hint) : ''}`));
      check(maj > 22 || (maj === 22 && min >= 13), `Node ${process.versions.node}`, 'needs Node 22.13 or newer');
      let fts = false;
      try { db.prepare("SELECT * FROM observations_fts WHERE observations_fts MATCH 'x' LIMIT 1").all(); fts = true; } catch {}
      check(fts, 'SQLite FTS5 search', 'this Node build lacks FTS5');
      const ver = claudeAvailable(cfg);
      check(!!ver, `claude CLI ${ver || ''}`.trim(), `set claudePath: recall config claudePath <path>`);
      check(pluginInstalled(), 'plugin installed in Claude Code', '/plugin marketplace add <repo> then /plugin install recall');
        if (existsSync(DEFAULT_SOURCE)) {
              const s = claudeMemPending(db, DEFAULT_SOURCE);
              if (s && s.pending === 0) ok(`claude-mem synced (${s.observations} observations)`);
              else if (s) warn(`${s.pending} new rows ${c.gray('→ recall import')}`);
              else warn(`claude-mem data found ${c.gray('→ recall import')}`);
        }          
      return;
    }
    case 'viewer': {
      if (flags.dir) store.saveSettings({ viewerDir: resolve(flags.dir) });
      const cfg = store.settings();
      if (!cfg.viewerDir && !cfg.viewerAuto) return fail('viewer is off: recall config viewerAuto true (or recall viewer --dir <checkout>/viewer)');
      let r;
      const spin = !cfg.viewerDir && !existsSync(join(managedViewerDir(), 'server.js')) ? spinner('Downloading the viewer') : null;
      try { r = await ensureViewer(cfg); } catch (e) { spin?.stop(); return fail(e.message); }
      spin?.stop();
      if (r === 'not built') return fail(`build it first: cd "${cfg.viewerDir}" && npm install && npm run build`);
      const target = project || here();
      // Match the viewer's project lookup: a folder alone is not stored memory.
      const known = store.stats(db).projects.some(p => p.project === target);
      return ok(`viewer ${r}: ${viewerUrl(cfg, known ? target : undefined)}`);
    }
    case 'upgrade': {
      let latest;
      try { latest = await checkUpdate(); } catch (e) { return fail(`could not reach the npm registry: ${e.message}`); }
      if (!newer(latest, VERSION) && !flags.force) return ok(`already on the latest version (${VERSION})`);
      // The version goes into a shell command, so accept only plain x.y.z from the registry.
      if (!/^\d+\.\d+\.\d+$/.test(latest)) return fail(`unexpected version from the npm registry: ${latest}`);
      // One command string: npm and claude are .cmd shims on Windows and need a shell (fixed args only).
      const run = (cmd) => spawnSync(cmd, { stdio: 'inherit', shell: true, windowsHide: true }).status === 0;
      // Install the exact version: right after a release npm can still serve the old "latest" from cache.
      if (run(`npm install -g ${PKG}@${latest}`)) ok(`CLI updated to ${latest}`);
      else warn(`CLI update failed. Run it yourself: npm install -g ${PKG}@${latest}`);
      if (pluginInstalled()) {
        run('claude plugin marketplace update recall');
        if (run('claude plugin update recall@recall')) ok('Claude Code plugin updated. Restart Claude Code to load it.');
        else warn('Plugin update failed. In Claude Code run: /plugin update recall@recall');
      }
      return;
    }
    case 'version': case '--version': case '-v':
      return console.log(VERSION);
    default:
      if (cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h') fail(`unknown command: ${cmd}\n`);
      return help();
  }
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
// realpath: npm link and global shims may start us through a symlink.
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
if (process.argv[1] && same(real(process.argv[1]), real(SELF))) main();
