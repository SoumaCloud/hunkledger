import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
export const cli = fileURLToPath(new URL('../bin/ledger.mjs', import.meta.url));
export const fixtures = fileURLToPath(
  new URL('../test/fixtures', import.meta.url),
);
export function repo(t) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-')),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  const write = (p, s) => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), s);
  };
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture', '--allow-empty');
  };
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args, '--repo', dir], {
      encoding: 'utf8',
    });
  return { dir, git, write, run, commit };
}
