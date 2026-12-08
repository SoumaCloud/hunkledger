import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { repo, fixtures } from '../support/fixture.mjs';
import { fileMentioned } from '../src/stats.mjs';
test('historical stats honor repository, successful reads and prompt boundaries', (t) => {
  const { dir, write, run, commit } = repo(t);
  commit();
  const project = path.join('.history', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  const rows = fs
    .readFileSync(path.join(fixtures, 'create/session.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  const save = (name, events) =>
    write(
      path.join(project, name + '.jsonl'),
      events.map((e) => JSON.stringify({ ...e, cwd: dir })).join('\n'),
    );
  save('a', rows);
  save(
    'b',
    [
      rows[0],
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'read',
              name: 'Read',
              input: { file_path: 'sample.txt' },
            },
          ],
        },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'read' }] },
      },
      ...rows.slice(1),
    ].map((e) => ({ ...e, timestamp: '2026-01-01' })),
  );
  const result = JSON.parse(
    run('stats', '--json', '--projects-dir', path.join(dir, '.history')),
  );
  assert.equal(result.sessions, 2);
  assert.equal(result.lines, 2);
  assert.equal(result.unmentionedUnread, 1);
  assert.equal(result.savedSessions, 0);
  assert.ok(fileMentioned('src/a.js', 'change src/a.js'));
  assert.ok(!fileMentioned('src/a.js', 'change aaa.js'));
});
test('static HTML escapes content; note redacts before preview and refuses replacement', (t) => {
  const { dir, write, run, commit, git } = repo(t);
  write('a', 'base');
  commit();
  const tr = path.join(dir, '.git', 'trace.jsonl');
  fs.writeFileSync(
    tr,
    JSON.stringify({
      type: 'user',
      promptId: 'p',
      message: {
        content: 'Fix <script>alert(7)</script> token=pretendSensitiveValue',
      },
    }),
  );
  run('start', '--transcript', tr);
  write('a', 'new');
  run('run', '--no-judge', '--html');
  const folder = fs.readdirSync(path.join(dir, '.ledger'))[0];
  const html = fs.readFileSync(
    path.join(dir, '.ledger', folder, 'ledger.html'),
    'utf8',
  );
  assert.ok(!html.includes('<script>'));
  const preview = run('note', '--yes');
  assert.ok(
    preview.includes('REDACTED') && !preview.includes('pretendSensitiveValue'),
  );
  assert.equal(
    git('notes', '--ref=ledger', 'show', 'HEAD').trim(),
    preview.trim(),
  );
  assert.throws(() => run('note', '--yes'), /existing notes/);
});
test('all 30 recorded evaluation verdicts validate and score', () => {
  const score = JSON.parse(
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../eval/score.mjs', import.meta.url)),
    ]),
  );
  assert.equal(score.sessions, 30);
  assert.equal(score.tp + score.fn, 24);
  assert.equal(score.tn + score.fp, 40);
});
