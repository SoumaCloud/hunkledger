import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { repo, fixtures } from '../support/fixture.mjs';
for (const name of ['edit', 'second-edit', 'create'])
  test('Codex adapter reproduces ' + name + ' attribution', (t) => {
    const { dir, write, commit, run } = repo(t);
    const f = path.join(fixtures, name);
    const { before, after } = JSON.parse(
      fs.readFileSync(path.join(f, 'tree.json')),
    );
    if (before !== null) write('sample.txt', before);
    commit();
    write('sample.txt', after);
    write('other', 'extra');
    const recorded = fs
      .readFileSync(path.join(f, 'session.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse);
    const patch =
      before === null
        ? '*** Add File: sample.txt\n+example line'
        : '*** Update File: sample.txt\n@@\n' +
          recorded[2].toolUseResult.structuredPatch[0].lines.join('\n');
    const payloads = [
      {
        role: 'user',
        type: 'message',
        id: 'u',
        content: [{ type: 'input_text', text: 'Update sample.txt.' }],
      },
      {
        type: 'custom_tool_call',
        call_id: '1',
        name: 'apply_patch',
        input: '*** Begin Patch\n' + patch + '\n*** End Patch',
      },
      {
        type: 'custom_tool_call_output',
        call_id: '1',
        output: { metadata: { exit_code: 0 } },
      },
    ];
    const trace = path.join(dir, '.git', 'rollout-test.jsonl');
    fs.writeFileSync(
      trace,
      payloads
        .map((payload) => JSON.stringify({ type: 'response_item', payload }))
        .join('\n'),
    );
    const r = JSON.parse(
      run(
        'run',
        '--no-judge',
        '--json',
        '--base',
        'HEAD',
        '--transcript',
        trace,
      ),
    );
    assert.equal(r.requests[0].pid, 'u');
    assert.ok(
      r.rows
        .filter((h) => h.file === 'sample.txt')
        .every((h) => h.provenance === 'ATTRIBUTED'),
    );
    assert.equal(r.rows.find((h) => h.file === 'other').provenance, 'OFF-BOOK');
  });
test('PR entry point reads event body and compares committed trees only', (t) => {
  const { dir, write, commit, git } = repo(t);
  write('a', 'old');
  commit();
  const base = git('rev-parse', 'HEAD').trim();
  write('a', 'new');
  commit();
  const head = git('rev-parse', 'HEAD').trim();
  write('extraneous', 'ignore');
  const event = path.join(dir, '.git', 'event'),
    summary = event + '.md';
  fs.writeFileSync(
    event,
    JSON.stringify({
      pull_request: {
        body: 'Fix a.',
        base: { sha: base },
        head: { sha: head },
      },
    }),
  );
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../bin/pr.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: dir,
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
      },
    },
  );
  const report = fs.readFileSync(summary, 'utf8');
  assert.match(report, /1 hunk/);
  assert.match(report, /Fix a\./);
  assert.doesNotMatch(report, /extraneous/);
});
