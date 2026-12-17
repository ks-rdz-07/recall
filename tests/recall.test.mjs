import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.env.RECALL_HOME = mkdtempSync(join(tmpdir(), 'recall-test-'));
const store = await import('../plugin/scripts/db.mjs');
// No network from tests: background viewer downloads and version checks stay off unless a test asks.
store.saveSettings({ viewerAuto: false, updateCheck: false });
const { compress, parseModelJson } = await import('../plugin/scripts/compress.mjs');
const { handleHook, buildContext, viewerUrl, newer, VERSION, installViewer, logLine } = await import('../plugin/scripts/recall.mjs');
const { handle } = await import('../plugin/scripts/mcp.mjs');
const { importClaudeMem, claudeMemPending } = await import('../plugin/scripts/import.mjs');
const { parseTranscript, recordTranscript } = await import('../plugin/scripts/transcript.mjs');

const fresh = () => store.open(':memory:');

test('project key is the folder name on any path style', () => {
  assert.equal(store.projectOf('E:\\OHMS\\repo\\ohms.api\\'), 'ohms.api');
  assert.equal(store.projectOf('/home/u/code/app/'), 'app');
});

test('private and injected blocks never reach storage', () => {
  assert.equal(store.redact('a <private>secret</private> b'), 'a [private] b');
  assert.equal(store.redact('x<system-reminder>noise</system-reminder>y'), 'xy');
});

test('FTS query survives punctuation and operators', () => {
  const db = fresh();
  store.touchSession(db, 's', 'p');
  store.saveObservation(db, 's', 'p', { type: 'bugfix', title: 'Fixed MQTT reconnect loop', narrative: 'Backoff was missing' });
  assert.equal(store.search(db, { query: 'mqtt "reconnect" AND (' }).length, 1);
  assert.equal(store.search(db, { query: 'nothing-here' }).length, 0);
  assert.equal(store.search(db, { query: 'backoff', project: 'other' }).length, 0);
});

test('hook flow: capture, compress, inject context', () => {
  const db = fresh();
  const base = { session_id: 's1', cwd: 'E:\\work\\shop' };
  handleHook('prompt', { ...base, prompt: 'add a cart total' }, db);
  handleHook('tool', { ...base, tool_name: 'Edit', tool_input: { file_path: 'cart.ts' }, tool_response: 'ok' }, db);
  handleHook('tool', { ...base, tool_name: 'TodoWrite', tool_input: {} }, db); // skipped tool
  handleHook('tool', { ...base, tool_name: 'mcp__plugin_recall_recall__recall_search', tool_input: {} }, db); // own tool
  let seenPrompt = '';
  const saved = compress(db, 's1', (prompt) => {
    seenPrompt = prompt;
    return '```json\n{"observations":[{"type":"feature","title":"Cart total added","narrative":"Sum of line items","files":["cart.ts"]}],"summary":{"request":"cart total","completed":"done"}}\n```';
  });
  assert.equal(saved, 1);
  assert.match(seenPrompt, /add a cart total/);
  assert.match(seenPrompt, /Edit/);
  assert.doesNotMatch(seenPrompt, /TodoWrite|recall_search/);
  const ctx = buildContext(db, 'shop');
  assert.match(ctx, /Cart total added/);
  assert.match(ctx, /cart total/);
  const out = JSON.parse(handleHook('session-start', { ...base, session_id: 's2' }, db));
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
});

test('failed compression keeps events for retry', () => {
  const db = fresh();
  store.addEvent(db, 's', 'p', 'Bash', 'ls', 'x');
  assert.throws(() => compress(db, 's', () => { throw new Error('offline'); }), /kept for retry/);
  assert.equal(store.claimEvents(db, 's').length, 1);
});

test('model output parser tolerates prose around JSON', () => {
  assert.deepEqual(parseModelJson('Sure! {"observations":[],"summary":null} done').observations, []);
  assert.throws(() => parseModelJson('no json'));
});

test('context respects the size cap', () => {
  const db = fresh();
  for (let i = 0; i < 60; i++) store.saveObservation(db, 's', 'big', { type: 'change', title: `Item ${i}`, narrative: 'n'.repeat(400) });
  const ctx = buildContext(db, 'big', { ...store.settings(), contextObservations: 60, contextMaxChars: 2000 });
  assert.ok(ctx.length <= 2000);
  assert.match(ctx, /Item 59/); // newest kept
});

test('per-project switch overrides the global one', () => {
  assert.equal(store.isEnabled({ enabled: false, projects: { a: 'on' } }, 'a'), true);
  assert.equal(store.isEnabled({ enabled: true, projects: { b: 'off' } }, 'b'), false);
  assert.equal(store.isEnabled({ enabled: true, projects: {} }, 'c'), true);
});

test('MCP: list and call tools', () => {
  const db = fresh();
  store.saveObservation(db, 's', 'p', { type: 'decision', title: 'Use SQLite FTS5' });
  const tools = handle(db, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools.map((t) => t.name);
  assert.deepEqual(tools, ['recall_search', 'recall_get', 'recall_recent']);
  const r = handle(db, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recall_search', arguments: { query: 'sqlite' } } });
  assert.match(r.result.content[0].text, /Use SQLite FTS5/);
  assert.equal(handle(db, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('claude-mem import is idempotent and keeps timestamps', () => {
  const file = join(process.env.RECALL_HOME, 'old.db');
  const src = new DatabaseSync(file);
  src.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, text TEXT, type TEXT,
    title TEXT, subtitle TEXT, facts TEXT, narrative TEXT, concepts TEXT, files_read TEXT, files_modified TEXT, created_at_epoch INTEGER);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, request TEXT, investigated TEXT,
    learned TEXT, completed TEXT, next_steps TEXT, created_at_epoch INTEGER);
    INSERT INTO observations VALUES (1,'m1','api',NULL,'gotcha','Port clash','', '["f1"]','Two services on 8080','["pattern"]','["a.ts"]','["b.ts"]',1700000000000);
    INSERT INTO session_summaries VALUES (1,'m1','api','fix ports','checked','learned','done','next',1700000000000);`);
  src.close();
  const db = fresh();
  assert.deepEqual(importClaudeMem(db, file), { observations: 1, summaries: 1, skipped: 0 });
  assert.deepEqual(importClaudeMem(db, file), { observations: 0, summaries: 0, skipped: 2 });
  const [o] = store.recent(db, { project: 'api' });
  assert.equal(o.type, 'discovery');
  assert.equal(o.created_at, 1700000000000);
  assert.deepEqual(o.files, ['b.ts', 'a.ts']);
});
test('claudeMemPending reports no pending rows after import and one after a new row', () => {
    const file = join(process.env.RECALL_HOME, 'pending.db');
    const src = new DatabaseSync(file);
    src.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, text TEXT, type TEXT,
        title TEXT, subtitle TEXT, facts TEXT, narrative TEXT, concepts TEXT, files_read TEXT, files_modified TEXT, created_at_epoch INTEGER);
            CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, request TEXT, investigated TEXT,
                learned TEXT, completed TEXT, next_steps TEXT, created_at_epoch INTEGER);
                  INSERT INTO observations (id, memory_session_id, project, type, title, created_at_epoch) VALUES (1,'m1','api','gotcha','Port clash',17000000000000);
                    INSERT INTO session_summaries (id, memory_session_id, project, request, created_at_epoch) VALUES (1,'m1','api','fix ports',17000000000000);`);
    src.close();
    const db = fresh();
    importClaudeMem(db, file);
    const afterImport = claudeMemPending(db, file);
    assert.equal(afterImport.pending, 0);
    assert.equal(afterImport.observations, 1);
    assert.equal(afterImport.summaries, 1);
    const again = new DatabaseSync(file);
    again.exec(`INSERT INTO observations (id, memory_session_id, project, type, title, created_at_epoch) VALUES (2,'m1','api','gotcha','Port clash 2',17000000000000);`);
    again.close();
    assert.equal(claudeMemPending(db, file).pending, 1);
});

test('claude-mem import creates one session per source session, started at its earliest row', () => {
  const file = join(process.env.RECALL_HOME, 'sessions.db');
  const src = new DatabaseSync(file);
  src.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, text TEXT, type TEXT,
    title TEXT, subtitle TEXT, facts TEXT, narrative TEXT, concepts TEXT, files_read TEXT, files_modified TEXT, created_at_epoch INTEGER);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, request TEXT, investigated TEXT,
    learned TEXT, completed TEXT, next_steps TEXT, created_at_epoch INTEGER);
    INSERT INTO observations (id, memory_session_id, project, type, title, created_at_epoch) VALUES
      (1,'m1','api','change','Later',1700000500000), (2,'m1','api','change','Earlier',1700000100000), (3,'m2','web','change','Other',1700000900000);
    INSERT INTO session_summaries (id, memory_session_id, project, request, created_at_epoch) VALUES (1,'m1','api','fix',1700000050000);`);
  src.close();
  const db = fresh();
  importClaudeMem(db, file);
  importClaudeMem(db, file);
  const rows = db.prepare('SELECT id, started_at FROM sessions ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: 'm1', started_at: 1700000050000 }, { id: 'm2', started_at: 1700000900000 }]);
});

test('migration v5 moves session starts back to their first row', () => {
  const file = join(process.env.RECALL_HOME, 'v4.db');
  let db = store.open(file);
  db.exec(`INSERT INTO sessions (id, project, started_at) VALUES ('s1', 'api', 1800000000000), ('s2', 'api', 1600000000000);
    INSERT INTO prompts (session_id, project, text, created_at) VALUES ('s1', 'api', 'hi', 1700000000000), ('s2', 'api', 'hi', 1700000000000);
    PRAGMA user_version = 4;`);
  db.close();
  db = store.open(file);
  const rows = db.prepare('SELECT id, started_at FROM sessions ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: 's1', started_at: 1700000000000 }, { id: 's2', started_at: 1600000000000 }]);
  db.close();
});

test('offline record from a transcript, once', () => {
  const lines = [
    { type: 'user', sessionId: 'tx1', cwd: '/code/site', message: { role: 'user', content: 'make the header sticky' } },
    { type: 'user', sessionId: 'tx1', cwd: '/code/site', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    { type: 'assistant', sessionId: 'tx1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'header.css' } }] } },
    { type: 'user', sessionId: 'tx1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'updated' }] } },
  ];
  const file = join(process.env.RECALL_HOME, 'tx1.jsonl');
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"partial');
  const t = parseTranscript(lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(t.prompts, ['make the header sticky']);
  assert.equal(t.calls[0].output, 'updated');
  const db = fresh();
  const r = recordTranscript(db, file);
  assert.equal(r.project, 'site');
  assert.equal(r.events, 1);
  assert.equal(recordTranscript(db, file).skipped, 'session already captured');
});

test('session start links the project viewer page once the viewer is on', async () => {
  const db = fresh();
  const input = { session_id: 'v1', cwd: '/code/my shop' };
  assert.equal(handleHook('session-start', input, db), '');
  // a folder without a build: the background launcher only logs, the link is still shown
  store.saveSettings({ viewerDir: join(process.env.RECALL_HOME, 'no-viewer') });
  const { projectId } = await import('../plugin/scripts/pid.mjs');
  // no memory yet: the project has no viewer page, so the overview is linked
  assert.equal(JSON.parse(handleHook('session-start', input, db)).systemMessage, 'Recall viewer: http://localhost:7777/');
  store.saveObservation(db, 'v0', 'my shop', { type: 'decision', title: 'Use SQLite' });
  const out = JSON.parse(handleHook('session-start', input, db));
  assert.equal(out.systemMessage, `Recall viewer: http://localhost:7777/project?p=${projectId('my shop')}`);
  assert.match(projectId('my shop'), /^[0-9a-z]{14}$/);
  assert.notEqual(projectId('shop'), projectId('shop2'));
  assert.equal(viewerUrl({ viewerPort: 8000 }, 'x'), `http://localhost:8000/project?p=${projectId('x')}`);
  store.saveSettings({ viewerDir: '' });
});

test('hooks remember the project folder for the viewer header', () => {
  const db = fresh();
  handleHook('prompt', { session_id: 'c1', cwd: '/work/shop', prompt: 'hi' }, db);
  handleHook('tool', { session_id: 'c1', cwd: '/work/shop', tool_name: 'Bash', tool_input: 'ls' }, db);
  assert.equal(store.projectPath(db, 'shop'), '/work/shop');
  assert.equal(store.projectPath(db, 'nope'), null);
});

test('version compare for the update check', () => {
  assert.equal(newer('1.10.0', '1.9.3'), true);
  assert.equal(newer('1.1.0', '1.1.0'), false);
  assert.equal(newer('1.0.9', '1.1.0'), false);
  assert.equal(newer('2.0', '1.9.9'), true);
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test('compression records token use and raw size for the overview', () => {
  const db = fresh();
  store.addEvent(db, 'u1', 'shop', 'Bash', 'npm test', 'x'.repeat(400));
  const reply = '{"observations":[{"type":"change","title":"Tests run","narrative":"All green"}],"summary":{"request":"run tests"}}';
  compress(db, 'u1', () => ({ text: reply, usage: { input: 1200, output: 80, cost: 0.002 } }));
  const t = store.tokenStats(db);
  assert.equal(t.runs, 1);
  assert.equal(t.input, 1200);
  assert.equal(t.output, 80);
  assert.ok(t.raw >= 100, 'raw tool output counted');
  assert.ok(t.memory > 0);
  compress(db, 'none', () => reply); // nothing pending: no extra usage row
  assert.equal(store.tokenStats(db).runs, 1);
});

test('prebuilt viewer download unpacks into place, and a bad download fails cleanly', async () => {
  const { createServer } = await import('node:http');
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync, readFileSync, existsSync } = await import('node:fs');
  const src = join(process.env.RECALL_HOME, 'viewer-src');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'server.js'), '// viewer');
  const tgz = join(process.env.RECALL_HOME, 'viewer.tgz');
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  assert.equal(spawnSync(tar, ['-czf', tgz, '-C', src, '.']).status, 0);
  const { createHash } = await import('node:crypto');
  const sum = createHash('sha256').update(readFileSync(tgz)).digest('hex');
  const files = {
    '/ok/recall-viewer.tgz': () => readFileSync(tgz),
    '/ok/SHA256SUMS.txt': () => `${sum}  recall-viewer.tgz
`,
    '/tampered/recall-viewer.tgz': () => Buffer.concat([readFileSync(tgz), Buffer.from('x')]),
    '/tampered/SHA256SUMS.txt': () => `${sum}  recall-viewer.tgz
`,
    '/missing/SHA256SUMS.txt': () => `${sum}  recall-viewer.tgz
`,
  };
  const server = createServer((req, res) => {
    const f = files[req.url];
    if (f) res.end(f()); else { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const dest = join(process.env.RECALL_HOME, 'viewer', 'x.y.z');
    mkdirSync(join(process.env.RECALL_HOME, 'viewer'), { recursive: true });
    await installViewer(dest, `${base}/ok/recall-viewer.tgz`);
    assert.ok(existsSync(join(dest, 'server.js')));
    // a newer install removes the older version's folder
    await installViewer(join(process.env.RECALL_HOME, 'viewer', 'x.y.z2'), `${base}/ok/recall-viewer.tgz`);
    assert.ok(!existsSync(dest));
    await assert.rejects(installViewer(join(process.env.RECALL_HOME, 'viewer', 'bad'), `${base}/missing/recall-viewer.tgz`), /404/);
    await assert.rejects(installViewer(join(process.env.RECALL_HOME, 'viewer', 'bad'), `${base}/tampered/recall-viewer.tgz`), /checksum/);
    await assert.rejects(installViewer(join(process.env.RECALL_HOME, 'viewer', 'bad'), `${base}/nosums/recall-viewer.tgz`), /checksum list/);
    assert.ok(!existsSync(join(process.env.RECALL_HOME, 'viewer', 'bad')));
  } finally { server.close(); }
});

test('log lines cannot be split or forged by message content', () => {
  const nl = String.fromCharCode(10), cr = String.fromCharCode(13), esc = String.fromCharCode(27);
  assert.equal(logLine(`fail${nl}2026-01-01 fake entry${cr}${esc}[31m`), 'fail 2026-01-01 fake entry [31m');
  assert.equal(logLine('x'.repeat(5000)).length, 2000);
});
