import fs from 'node:fs';
import path from 'node:path';
import { repo } from '../support/fixture.mjs';
import { balance } from '../src/render.mjs';

let cleanup;
const { dir, run, git, write, commit } = repo({
  after: (fn) => (cleanup = fn),
});
const frames = [];
function frame(title, lines) {
  frames.push({ title, lines });
}
try {
  const api = 'export { formatDate };',
    date = 'return new Date(local);';
  write('api/index.ts', api + '\n');
  write('src/dates.ts', date + '\n');
  commit();
  const tr = path.join(dir, '.git', 'demo.jsonl');
  const request =
    'Fix the timezone bug in date parsing. Do not touch the public API.';
  const events = [
    { type: 'user', promptId: 'p', message: { content: request } },
  ];
  run('start', '--transcript', tr);
  function edit(file, old, line) {
    const tool = old ? 'Edit' : 'Write',
      id = 'tool-' + events.length;
    events.push(
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id, name: tool, input: { file_path: file } },
          ],
        },
      },
      {
        type: 'user',
        promptId: 'p',
        message: { content: [{ type: 'tool_result', tool_use_id: id }] },
        toolUseResult: old
          ? {
              filePath: file,
              structuredPatch: [
                { oldStart: 1, newStart: 1, lines: ['-' + old, '+' + line] },
              ],
            }
          : {
              type: 'create',
              filePath: file,
              structuredPatch: [],
              content: line + '\n',
            },
      },
    );
    write(file, line + '\n');
  }
  edit('src/dates.ts', date, 'return new Date(utc);');
  edit('src/dates.test.ts', null, 'expect(parseDate(input)).toEqual(utc);');
  edit('api/index.ts', api, 'export { formatDate as fmt };');
  write('package-lock.json', '{}\n');
  fs.writeFileSync(tr, events.map((e) => JSON.stringify(e)).join('\n'));
  frame('The request', [
    request,
    '',
    'The agent edited the parser, its test, and an exported name.',
    'A lockfile also changed.',
  ]);
  function judgedRun() {
    const p = JSON.parse(run('packet'));
    const rename = p.hunks.find((h) => h.file === 'api/index.ts');
    // Fixed demo judgments keep the replay offline and repeatable.
    const v = {
      packetId: p.packetId,
      hunks: p.hunks.map((h) =>
        h === rename
          ? {
              id: h.id,
              status: 'UNTRACED',
              why: 'Unrequested public export rename',
              req_id: null,
            }
          : {
              id: h.id,
              status: 'TRACED',
              why: 'Implements or tests the UTC fix',
              req_id: 'R1',
            },
      ),
      constraints: p.constraints.map((c) => ({
        id: c.id,
        status: rename ? 'VIOLATED' : 'UNVERIFIABLE',
        why: rename ? 'Export renamed' : 'No API-wide check in the evidence',
        evidence_ref: rename ? [rename.id] : [],
      })),
    };
    const out = path.join(dir, '.git', 'verdict.json');
    fs.writeFileSync(out, JSON.stringify(v));
    return JSON.parse(run('run', '--json', '--verdict', out));
  }
  const report = judgedRun();
  frame(
    'ledger run',
    report.rows
      .map(
        (h) =>
          h.id.padEnd(4) +
          h.file.padEnd(24) +
          h.provenance.padEnd(14) +
          h.status,
      )
      .concat(
        '',
        report.constraints.map((c) => c.id + '  ' + c.text + '  ' + c.status),
        balance(report),
      ),
  );
  const result = run('split', '--yes').trim().split('\n').at(-1),
    branch = result.split(' ').at(-1);
  frame('ledger split', [
    result,
    '',
    'Side branch',
    ...git('diff', '--name-only', branch + '^', branch)
      .trim()
      .split('\n'),
    '',
    'Current worktree',
    ...git('status', '--short').trimEnd().split('\n'),
  ]);
  if (process.argv.includes('--frames')) console.log(JSON.stringify(frames));
  else
    for (const f of frames)
      console.log('\n' + f.title + '\n' + f.lines.join('\n'));
} finally {
  cleanup();
}
