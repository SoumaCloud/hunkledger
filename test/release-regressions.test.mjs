import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repo, fixtures } from '../support/fixture.mjs';
import { classify } from '../src/hunks.mjs';
import { stateDir, appendStateFile } from '../src/state.mjs';
import { validate } from '../src/judge.mjs';
const transcript = path.join(fixtures, 'create/session.jsonl');

test('semantic whitespace and executable import lines remain reviewable', () => {
  const changes = [
    ['code.py', '    run()', '        run()'],
    ['data.json', '"a b"', '"a  b"'],
    ['code.ts', "import './startup';", "import './startup'; changeState();"],
    ['settings.json', '{"k":  [1]}', '{ "k": [1] }'],
  ].map(([file, old, added]) => ({
    file,
    kind: 'text',
    added: [added],
    removed: [old],
  }));
  assert.deepEqual(
    classify(changes, null).map((h) => h.mechanical),
    [undefined, undefined, undefined, 'whitespace'],
  );
});
test('split refuses a hunk selector instead of silently splitting the entire report', (t) => {
  const { run, git } = repo(t);
  assert.throws(
    () => run('split', 'H1', '--yes'),
    /takes no positional arguments/,
  );
  assert.equal(git('branch', '--list', 'ledger/*'), '');
  assert.throws(() => run('revert', 'H1', 'H2', '--yes'), /exactly one/);
  assert.throws(
    () => run('split', '--base', 'other', '--yes'),
    /does not apply/,
  );
});
test('a damaged cache recovers and a conditional standing rule requires review', (t) => {
  const { write, run, commit, dir } = repo(t);
  write(
    'AGENTS.md',
    'Unless the import fails, never edit core.js\nNever touch core.js\n',
  );
  write('core.js', 'old\n');
  commit();
  run('start', '--transcript', transcript);
  write('core.js', 'new\n');
  const state = stateDir(dir, transcript);
  fs.writeFileSync(path.join(state, 'verdict.json'), '{broken');
  const r = JSON.parse(run('run', '--no-judge', '--json'));
  assert.match(r.warning, /invalid cached judgment/);
  assert.deepEqual(
    r.constraints.map((c) => c.status),
    ['UNVERIFIABLE', 'VIOLATED'],
  );
  const p = JSON.parse(run('packet'));
  const v = {
    packetId: p.packetId,
    hunks: p.hunks.map((h) => ({
      id: h.id,
      status: 'UNTRACED',
      req_id: null,
      why: 'unrelated',
    })),
    constraints: p.constraints.map((c) => ({
      id: c.id,
      status: 'KEPT',
      why: 'incorrect',
      evidence_ref: ['T1'],
    })),
  };
  assert.throws(() => validate(p, v), /conflicts with verified Git evidence/);
});
test('prompt capture refuses a linked destination', (t) => {
  const { write, dir } = repo(t);
  write('keep', 'before');
  fs.symlinkSync('keep', path.join(dir, 'prompts'));
  assert.throws(
    () => appendStateFile(path.join(dir, 'prompts'), 'after'),
    /regular file/,
  );
  assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'before');
});
for (const type of ['legacy-text', 'type-change'])
  test('revert restores exact bytes for ' + type, (t) => {
    const { write, commit, dir, run } = repo(t);
    const before = Buffer.from([97, 0xff, 10]);
    write('sample', before);
    commit();
    if (type === 'type-change') {
      fs.unlinkSync(path.join(dir, 'sample'));
      fs.symlinkSync('destination', path.join(dir, 'sample'));
    } else write('sample', Buffer.from([98, 0xfe, 10]));
    const r = JSON.parse(
      run(
        'run',
        '--no-judge',
        '--json',
        '--base',
        'HEAD',
        '--transcript',
        transcript,
      ),
    );
    assert.equal(r.rows.length, 1);
    run('revert', r.rows[0].id, '--yes');
    assert.ok(fs.lstatSync(path.join(dir, 'sample')).isFile());
    assert.deepEqual(fs.readFileSync(path.join(dir, 'sample')), before);
  });
