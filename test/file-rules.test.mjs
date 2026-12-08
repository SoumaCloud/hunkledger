import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { repo } from '../support/fixture.mjs';

test('exclusive file rule cites the old path of a rename into the allowed path', (t) => {
  const { dir, write, git, commit, run } = repo(t);
  write('original.js', 'unchanged contents\n');
  write('AGENTS.md', 'Only edit fixed.js.\n');
  commit();
  const transcript = path.join(dir, '.git', 'rules.jsonl');
  fs.writeFileSync(transcript, '');
  run('start', '--transcript', transcript);
  git('mv', 'original.js', 'fixed.js');
  const report = JSON.parse(run('run', '--no-judge', '--json'));
  const [rule] = report.constraints;
  assert.equal(rule.source, 'AGENTS.md');
  assert.equal(rule.status, 'VIOLATED');
  const rename = report.rows.find((h) => h.kind === 'rename');
  assert.equal(rename.oldFile, 'original.js');
  assert.equal(rename.file, 'fixed.js');
  assert.ok(report.evidence.find((e) => e.id === rule.evidence_ref[0]).text.includes(rename.id));
});

test('nonliteral paths and prompt-specific scope extensions stay unresolved', (t) => {
  const { dir, write, commit, run } = repo(t);
  write('CLAUDE.md', ['Never edit "src/*.js".', 'Only edit "folder.js".', 'Do not touch "$HOME/config.js".'].join('\n'));
  commit();
  const transcript = path.join(dir, '.git', 'rules.jsonl');
  const prompts = ['Only edit first.js.', 'Also edit second.js.'];
  fs.writeFileSync(transcript, prompts.map((text, i) => JSON.stringify({
    type: 'user', promptId: 'p' + i, message: { content: text },
  })).join('\n'));
  run('start', '--transcript', transcript);
  write('folder.js/child', 'new\n');
  const report = JSON.parse(run('run', '--no-judge', '--json'));
  assert.equal(report.constraints.length, 4);
  assert.ok(report.constraints.every((rule) => rule.status === 'UNVERIFIABLE'));
});
