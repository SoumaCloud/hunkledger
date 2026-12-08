import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { repo, fixtures } from '../support/fixture.mjs';
const transcript = path.join(fixtures, 'create/session.jsonl');
function demo(t) {
  const r = repo(t),
    { dir, write, commit, run } = r;
  write('f', 'start\nanchor\nend\n');
  write('AGENTS.md', 'Never touch core.js\n');
  write('core.js', 'export const a=1;\n');
  commit();
  run('start', '--transcript', transcript);
  write('f', 'requested\nanchor\nunrelated\n');
  write('core.js', 'export const b=1;\n');
  const p = JSON.parse(run('packet'));
  const v = {
    packetId: p.packetId,
    hunks: p.hunks.map((h) => ({
      id: h.id,
      status: h.added?.[0] === 'requested' ? 'TRACED' : 'UNTRACED',
      req_id: h.added?.[0] === 'requested' ? 'R1' : null,
      why: 'fixture label',
    })),
    constraints: p.constraints.map((c) => ({
      id: c.id,
      status: 'VIOLATED',
      why: 'core.js changed',
      evidence_ref: ['T1'],
    })),
  };
  const file = path.join(dir, '.ledger', 'labels.json');
  fs.writeFileSync(file, JSON.stringify(v));
  run('run', '--verdict', file);
  return { ...r, p };
}
test('split preserves both sides byte-for-byte without switching branches', (t) => {
  const { dir, run, git } = demo(t);
  const head = git('rev-parse', 'HEAD');
  const original = git('diff', '--binary', 'HEAD');
  const branch = run('split', '--yes').match(/to (ledger\/untraced-\S+)/)[1];
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain').trim(), 'M f');
  assert.equal(
    fs.readFileSync(path.join(dir, 'f'), 'utf8'),
    'requested\nanchor\nend\n',
  );
  assert.equal(git('show', branch + ':f'), 'start\nanchor\nunrelated\n');
  const patch = git('diff', '-U0', branch + '^', branch);
  execFileSync('git', ['-C', dir, 'apply', '--unidiff-zero'], { input: patch });
  assert.equal(git('diff', '--binary', 'HEAD'), original);
});
test('accept persists for identical hunk; revert checks the index and stale reports', (t) => {
  const { run, dir, git, write, p } = demo(t);
  const id = p.hunks.find((h) => h.file === 'core.js').id;
  run('accept', id, 'Approved by reviewer');
  assert.match(run('run', '--no-judge'), /TRACED-BY-HUMAN/);
  git('add', 'f');
  assert.throws(() => run('revert', id, '--yes'), /dirty/);
  git('reset', '-q', 'HEAD', '--', 'f');
  write('core.js', 'another change');
  assert.throws(() => run('revert', id, '--yes'), /has changed/);
  write('core.js', 'export const b=1;\n');
  assert.throws(() => run('revert', id), /confirm/);
  run('revert', id, '--yes');
  assert.equal(
    fs.readFileSync(path.join(dir, 'core.js'), 'utf8'),
    'export const a=1;\n',
  );
});
test('hook audits both standing files and honors stop_hook_active', (t) => {
  const { dir, write, commit } = repo(t);
  write('CLAUDE.md', 'MUST keep compatibility.\n');
  write('AGENTS.md', 'Never touch core.js\n');
  commit();
  const hook = fileURLToPath(new URL('../hooks/hook.mjs', import.meta.url));
  const call = (name, extra = {}) =>
    execFileSync(process.execPath, [hook], {
      input: JSON.stringify({
        cwd: dir,
        transcript_path: transcript,
        hook_event_name: name,
        ...extra,
      }),
      encoding: 'utf8',
      env: { ...process.env, LEDGER_STRICT: '1' },
    });
  call('SessionStart');
  call('UserPromptSubmit', { prompt_id: 'p', prompt: 'Do not edit core.js' });
  write('core.js', 'oops');
  const msg = JSON.parse(call('Stop'));
  assert.equal(msg.decision, 'block');
  assert.match(msg.systemMessage, /2 constraints VIOLATED/);
  assert.equal(
    JSON.parse(call('Stop', { stop_hook_active: true })).decision,
    undefined,
  );
});
test('split anchors insert-only hunks after unselected line shifts and keeps baseline dirt private', (t) => {
  const { dir, git, write, run, commit } = repo(t);
  write('f', 'a\nb\nc\nd\ne\n');
  commit();
  write('private-local', 'predates this session');
  run('start', '--transcript', transcript);
  write('f', 'requested1\nrequested2\na\nb\nc\nunrelated\nd\ne\n');
  const p = JSON.parse(run('packet'));
  const v = {
    packetId: p.packetId,
    constraints: [],
    hunks: p.hunks.map((h) => ({
      id: h.id,
      status: h.added.includes('unrelated') ? 'UNTRACED' : 'TRACED',
      req_id: h.added.includes('unrelated') ? null : 'R1',
      why: 'fixture label',
    })),
  };
  const file = path.join(dir, '.git', 'v.json');
  fs.writeFileSync(file, JSON.stringify(v));
  run('run', '--verdict', file);
  const branch = run('split', '--yes').match(/to (ledger\/untraced-\S+)/)[1];
  assert.equal(git('show', branch + ':f'), 'a\nb\nc\nunrelated\nd\ne\n');
  assert.equal(git('ls-tree', '--name-only', branch), 'f\n');
  assert.equal(
    fs.readFileSync(path.join(dir, 'f'), 'utf8'),
    'requested1\nrequested2\na\nb\nc\nd\ne\n',
  );
});
