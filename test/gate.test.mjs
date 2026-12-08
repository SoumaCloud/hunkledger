import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { repo, fixtures, cli } from '../support/fixture.mjs';
import { gateFailure } from '../src/gate.mjs';

test('finding and incomplete policies use final scope and constraint statuses', () => {
  const report = {
    rows: [{ provenance: 'OFF-BOOK', status: 'TRACED-BY-HUMAN' }],
    constraints: [{ status: 'KEPT' }],
    requests: [{ id: 'R1' }],
  };
  assert.equal(gateFailure(report, 'incomplete'), undefined);
  report.rows[0].status = 'UNJUDGED';
  report.constraints[0].status = 'UNVERIFIABLE';
  assert.equal(gateFailure(report, 'findings'), undefined);
  assert.match(gateFailure(report, 'incomplete'), /1 UNJUDGED, 1 UNVERIFIABLE/);
  report.rows[0].status = 'UNTRACED';
  report.constraints[0].status = 'VIOLATED';
  for (const policy of ['findings', 'incomplete'])
    assert.match(gateFailure(report, policy), /1 UNTRACED, 1 VIOLATED/);
  assert.equal(gateFailure(report, 'none'), undefined);
});

test('CLI preserves JSON and report files on a policy failure', (t) => {
  const { dir, write, commit } = repo(t);
  const transcript = path.join(fixtures, 'create/session.jsonl');
  const args = [
    cli,
    'run',
    '--repo',
    dir,
    '--base',
    'HEAD',
    '--transcript',
    transcript,
    '--no-judge',
    '--json',
    '--html',
  ];
  const run = (...extra) =>
    spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8' });
  write('AGENTS.md', 'Never touch core.js\n');
  write('core.js', 'before\n');
  commit();
  write('core.js', 'after\n');
  const initial = run();
  const failed = run('--fail-on', 'findings');
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(failed.status, 2, failed.stderr);
  assert.equal(failed.stdout, initial.stdout);
  assert.equal(JSON.parse(failed.stdout).constraints[0].status, 'VIOLATED');
  assert.match(failed.stderr, /1 VIOLATED/);
  const [id] = fs.readdirSync(path.join(dir, '.ledger'));
  assert.match(
    fs.readFileSync(path.join(dir, '.ledger', id, 'ledger.html'), 'utf8'),
    /VIOLATED/,
  );
  const invalid = run('--fail-on', 'finding');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--fail-on expects/);
});

test('incomplete reports missing requests and skipped input even on an empty diff', (t) => {
  const { dir, commit } = repo(t);
  commit();
  const trace = path.join(dir, '.git', 'request.jsonl');
  fs.writeFileSync(trace, '{malformed\nnull\n[]\n');
  const args = [
    cli,
    'run',
    '--repo',
    dir,
    '--base',
    'HEAD',
    '--transcript',
    trace,
    '--no-judge',
    '--json',
    '--fail-on',
    'incomplete',
  ];
  for (const agent of ['claude', 'codex']) {
    const failed = spawnSync(process.execPath, [...args, '--agent', agent], {
      encoding: 'utf8',
    });
    assert.equal(failed.status, 2, failed.stderr);
    assert.equal(JSON.parse(failed.stdout).skippedTranscriptRows, 3);
    assert.match(
      failed.stderr,
      /no request sentences, malformed transcript rows skipped: 3/,
    );
  }
  fs.unlinkSync(trace);
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
});

test('the Action writes its job summary before failing a configured gate', (t) => {
  const { dir, write, commit, git } = repo(t);
  write('AGENTS.md', 'Never edit protected.js\n');
  commit();
  const base = git('rev-parse', 'HEAD').trim();
  write('protected.js', 'export default 1;\n');
  commit();
  const head = git('rev-parse', 'HEAD').trim();
  const event = path.join(dir, '.git', 'event.json');
  const summary = path.join(dir, '.git', 'summary.md');
  fs.writeFileSync(
    event,
    JSON.stringify({
      pull_request: {
        body: 'Update the docs.',
        base: { sha: base },
        head: { sha: head },
      },
    }),
  );
  const action = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../bin/pr.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: dir,
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
        INPUT_JUDGE: 'false',
        'INPUT_FAIL-ON': 'findings',
      },
      encoding: 'utf8',
    },
  );
  assert.equal(action.status, 2, action.stderr);
  assert.match(action.stderr, /1 VIOLATED/);
  assert.match(fs.readFileSync(summary, 'utf8'), /1 constraint VIOLATED/);
});
