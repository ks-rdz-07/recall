import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../plugin/scripts/recall.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'recall-viewer-test-'));
process.env.RECALL_HOME = join(root, 'memory');
const store = await import('../plugin/scripts/db.mjs');
const { projectId } = await import('../plugin/scripts/pid.mjs');

test('viewer CLI links only to projects available in the viewer', async (t) => {
  let db;
  t.after(async () => {
    db?.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  // A local listening socket exercises the CLI's existing-viewer path without
  // starting Next.js or requiring a Claude installation.
  const server = createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  const viewer = join(root, 'viewer');
  const shop = join(root, 'my shop');
  mkdirSync(viewer);
  mkdirSync(shop);
  store.saveSettings({ viewerPort: port, updateCheck: false });
  db = store.open();

  const link = async (cwd, ...args) => {
    const { stdout } = await run(process.execPath, [cli, 'viewer', '--dir', viewer, ...args], {
      cwd, env: { ...process.env, NO_COLOR: '1' },
    });
    return stdout.match(/http:\/\/localhost:\d+\/\S*/)?.[0];
  };

  await t.test('empty database opens the overview from the viewer folder', async () => {
    assert.equal(await link(viewer), `${origin}/`);
  });

  store.saveObservation(db, 's1', 'my shop', { type: 'decision', title: 'Use SQLite' });
  await t.test('known current folder keeps its project URL', async () => {
    assert.equal(await link(shop), `${origin}/project?p=${projectId('my shop')}`);
  });
  await t.test('unknown folder opens the overview even when other projects exist', async () => {
    assert.equal(await link(viewer), `${origin}/`);
  });
  await t.test('explicit project selection is preserved', async () => {
    assert.equal(await link(viewer, '--project', 'my shop'), `${origin}/project?p=${projectId('my shop')}`);
    assert.equal(await link(shop, '--project', 'missing'), `${origin}/`);
  });
  await t.test('uncompressed sessions do not create a usable project page', async () => {
    store.addPrompt(db, 's2', 'viewer', 'Update the demo');
    assert.equal(await link(viewer), `${origin}/`);
  });
});
