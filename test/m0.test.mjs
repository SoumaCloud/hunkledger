import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fixtures, repo } from '../support/fixture.mjs';
import { readDiff } from '../src/git.mjs';
import { attribute } from '../src/provenance.mjs';
import { readSession } from '../src/transcript/claude.mjs';
for (const name of ['edit', 'second-edit', 'create'])
  test('recorded ' + name + ' session through CLI', (t) => {
    const { write, run, commit } = repo(t),
      dir = path.join(fixtures, name);
    const { before, after } = JSON.parse(
      fs.readFileSync(path.join(dir, 'tree.json')),
    );
    if (before !== null) write('sample.txt', before);
    commit();
    write('sample.txt', after);
    write('unrecorded.txt', 'shell or human\n');
    const report = JSON.parse(
      run(
        'run',
        '--no-judge',
        '--json',
        '--base',
        'HEAD',
        '--transcript',
        path.join(dir, 'session.jsonl'),
      ),
    );
    assert.ok(report.rows.some((h) => h.file === 'sample.txt'));
    for (const h of report.rows.filter((h) => h.file === 'sample.txt'))
      assert.equal(h.provenance, 'ATTRIBUTED');
    assert.equal(
      report.rows.find((h) => h.file === 'unrecorded.txt').provenance,
      'OFF-BOOK',
    );
    assert.equal(report.requests[0].pid, 'example');
  });
test('dirty baseline includes staged, unstaged and untracked files and preserves index', (t) => {
  const { write, commit, run, git } = repo(t);
  write('a', 'one\n');
  commit();
  write('a', 'two\n');
  git('add', 'a');
  write('a', 'three\n');
  write('b', 'old\n');
  const tree = git('write-tree'),
    file = path.join(fixtures, 'create/session.jsonl');
  run('start', '--transcript', file);
  write('b', 'new\n');
  run('start', '--transcript', file);
  const { rows } = JSON.parse(
    run('run', '--no-judge', '--transcript', file, '--json'),
  );
  assert.deepEqual(
    rows.map((h) => [h.file, h.removed, h.added]),
    [['b', ['old'], ['new']]],
  );
  assert.equal(git('write-tree'), tree);
});
test('Git preserves literal paths, rename, binary, removal and CRLF', (t) => {
  const { write, commit, dir } = repo(t);
  write('old name', 'move me\n');
  write('removed', 'bye');
  write('crlf', 'a\r\n');
  commit();
  fs.renameSync(path.join(dir, 'old name'), path.join(dir, 'new\nname'));
  fs.unlinkSync(path.join(dir, 'removed'));
  write('binary', Buffer.from([0, 1, 2]));
  write('crlf', 'b\r\n');
  const rows = readDiff(dir, 'HEAD');
  assert.equal(rows.find((h) => h.file === 'new\nname').kind, 'rename');
  assert.equal(rows.find((h) => h.file === 'binary').kind, 'binary');
  assert.deepEqual(rows.find((h) => h.file === 'removed').removed, ['bye']);
  assert.deepEqual(rows.find((h) => h.file === 'crlf').added, ['b\r']);
});
test('last surviving edit wins, and drift stays off-book', () => {
  const h = {
    kind: 'text',
    file: 'a',
    newStart: 1,
    added: ['z'],
    removed: ['x'],
  };
  const session = {
    requests: new Map([
      ['p', 'First'],
      ['q', 'Second'],
    ]),
    commands: [],
    edits: ['y', 'z'].map((v, i) => ({
      pid: i ? 'q' : 'p',
      file: 'a',
      time: String(i),
      order: i,
      groups: [{ old: 1, now: 1, added: [v], removed: [i ? 'y' : 'x'] }],
    })),
  };
  assert.equal(attribute(h, session).pid, 'q');
  assert.equal(
    attribute({ ...h, added: ['else'] }, session).provenance,
    'OFF-BOOK',
  );
});
test('nested MultiEdit inherits parent prompt, compaction and failed Bash are excluded', async (t) => {
  const { dir, write } = repo(t);
  const msg = (role, content, more = {}) => ({
    type: role,
    message: { role, content },
    ...more,
  });
  const use = (name, id) =>
    msg('assistant', [
      { type: 'tool_use', name, id, input: { command: 'false' } },
    ]);
  const result = (id, more, error = false) =>
    msg(
      'user',
      [{ type: 'tool_result', tool_use_id: id, is_error: error }],
      more,
    );
  const save = (file, rs) =>
    write(file, rs.map((r) => JSON.stringify(r)).join('\n'));
  save('trace.jsonl', [
    msg('user', 'Fix text.', { promptId: 'p' }),
    msg('user', 'compacted', { promptId: 'x', isCompactSummary: true }),
    use('Agent', 'a'),
    result('a', { promptId: 'p', toolUseResult: { agentId: 'sub' } }),
    use('Bash', 'b'),
    result('b', {}, true),
  ]);
  save('trace/subagents/agent-sub.jsonl', [
    use('MultiEdit', 'm'),
    result('m', {
      promptId: 'internal',
      toolUseResult: {
        filePath: 'sample.txt',
        userModified: true,
        structuredPatch: [
          { oldStart: 1, newStart: 1, lines: ['-a', '+b', ' c', '-a', '+b'] },
        ],
      },
    }),
  ]);
  const s = await readSession(path.join(dir, 'trace.jsonl'), dir);
  assert.deepEqual([...s.requests], [['p', 'Fix text.']]);
  assert.equal(s.commands.length, 0);
  assert.deepEqual(
    s.edits[0].groups.map((g) => g.now),
    [1, 3],
  );
  assert.equal(s.edits[0].pid, 'p');
  assert.ok(s.edits[0].modified && s.edits[0].side);
});
test('a shell deletion beside a recorded insertion keeps the mixed hunk off-book', () => {
  const session = {
    requests: new Map([['p', 'insert']]),
    commands: [{ id: 'B1' }],
    edits: [
      {
        pid: 'p',
        time: 'now',
        file: 'a',
        groups: [{ old: 1, now: 1, added: ['a'], removed: [] }],
      },
    ],
  };
  const result = attribute(
    {
      kind: 'text',
      file: 'a',
      newStart: 1,
      added: ['a'],
      removed: ['deleted outside Edit'],
    },
    session,
  );
  assert.equal(result.provenance, 'OFF-BOOK');
  assert.deepEqual(result.candidates, ['B1']);
  assert.ok(result.partial);
});
test('replace_all handles repeated replacements in separate patch ranges', async (t) => {
  const { dir, write } = repo(t);
  const f = path.join(fixtures, 'edit/session.jsonl');
  const rows = fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse);
  Object.assign(rows[2].toolUseResult, {
    replaceAll: true,
    structuredPatch: [1, 12].map((n) => ({
      oldStart: n,
      newStart: n,
      oldLines: 1,
      newLines: 1,
      lines: ['-old', '+new'],
    })),
  });
  write('trace.jsonl', rows.map((x) => JSON.stringify(x)).join('\n'));
  const s = await readSession(path.join(dir, 'trace.jsonl'), dir);
  for (const n of [1, 12])
    assert.equal(
      attribute(
        {
          file: 'sample.txt',
          kind: 'text',
          newStart: n,
          removed: ['old'],
          added: ['new'],
        },
        s,
      ).provenance,
      'ATTRIBUTED',
    );
});
