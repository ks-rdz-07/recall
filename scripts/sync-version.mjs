// npm "version" lifecycle hook: after `npm version <patch|minor|major>` bumps package.json,
// copy the new version into the plugin manifests so all three stay equal (CI checks this).
import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
for (const file of ['plugin/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'desktop/tauri.conf.json']) {
  const text = readFileSync(file, 'utf8');
  const next = text.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`);
  if (next === text && !text.includes(`"version": "${version}"`)) throw new Error(`no version field in ${file}`);
  writeFileSync(file, next);
}
console.log(`manifests set to ${version}`);
