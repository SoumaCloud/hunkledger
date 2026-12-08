// Smoke-test the bytes a user installs, with a fresh npm cache and no registry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hunkledger release '));
const destination = process.argv[2] && path.resolve(process.argv[2]);
const env = {
  ...process.env,
  npm_config_cache: path.join(stage, 'cache'),
  npm_config_offline: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_ignore_scripts: 'true',
};
function run(program, args, cwd = stage, options = {}) {
  return execFileSync(program, args, {
    cwd,
    env,
    encoding: 'utf8',
    ...options,
  });
}
try {
  const [packed] = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', stage], root),
  );
  const paths = packed.files.map((f) => f.path);
  for (const file of [
    'bin/ledger.mjs',
    'bin/pr.mjs',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    'agents/reconciler.md',
    'hooks/hooks.json',
    'hooks/hook.mjs',
    'skills/ledger/SKILL.md',
    'src/transcript/claude.mjs',
    'src/transcript/codex.mjs',
    'action.yml',
  ])
    assert.ok(paths.includes(file), 'Missing from package: ' + file);
  assert.ok(
    !paths.some((f) =>
      /^(?:test|work|node_modules|\.git|\.ledger)(?:\/|$)|\.jsonl$|\.tgz$/.test(
        f,
      ),
    ),
    'Unexpected private or development files in package',
  );
  const archive = path.join(stage, packed.filename);
  const prefix = path.join(stage, 'clean install');
  run('npm', ['install', '--global', '--prefix', prefix, archive]);
  const installed = path.join(
    run('npm', ['root', '--global', '--prefix', prefix]).trim(),
    packed.name,
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(installed, '.claude-plugin', 'plugin.json')),
  );
  const catalog = JSON.parse(
    fs.readFileSync(path.join(installed, '.claude-plugin', 'marketplace.json')),
  );
  assert.equal(manifest.version, packed.version);
  assert.ok(
    catalog.plugins.some(
      (p) =>
        p.name === manifest.name &&
        path.resolve(installed, p.source) === installed,
    ),
  );
  for (const name of ['ledger', 'hunkledger']) {
    assert.equal(
      run(path.join(prefix, 'bin', name), ['--version']).trim(),
      packed.name + ' ' + packed.version,
    );
  }
  const hooks = JSON.parse(
    fs.readFileSync(path.join(installed, 'hooks', 'hooks.json')),
  ).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), [
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  const sample = run(process.execPath, [
    path.join(installed, 'demo', 'run.mjs'),
    '--frames',
  ]);
  assert.match(sample, /Moved 1 hunk to ledger\/untraced-/);
  const score = JSON.parse(
    run(process.execPath, [path.join(installed, 'eval', 'score.mjs')]),
  );
  assert.equal(score.hunks, 64);
  const hash = createHash('sha256')
    .update(fs.readFileSync(archive))
    .digest('hex');
  if (destination) {
    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(archive, path.join(destination, packed.filename));
  }
  console.log(
    'Offline installation, both CLI names, plugin layout, split demo and recorded evaluation passed.',
  );
  console.log(packed.filename + '  ' + packed.size + ' bytes\nSHA-256 ' + hash);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
