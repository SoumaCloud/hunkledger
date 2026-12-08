// Usage: node ledger-performance.mjs ./hunkledger-0.1.0.tgz
// Requires Node >=20, Git and tar. Workloads run serially in disposable repositories.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

if (process.argv.length !== 3)
  throw Error('Pass the path to the Ledger release tarball');
const archive = fs.realpathSync(process.argv[2]);
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-perf-')),
);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
])
  delete env[k];
const invoke = (bin, args, cwd) =>
  execFileSync(bin, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
const runLedger = (args, cwd) =>
  invoke(
    process.execPath,
    [path.join(root, 'package', 'bin', 'ledger.mjs'), ...args],
    cwd,
  );
const ms = (n) => Math.round(n * 10) / 10;
const filename = (n) => 'module-' + n.toString().padStart(4, '0') + '.js';

function contents(file, touched) {
  return (
    Array.from(
      { length: 40 },
      (_, i) =>
        `export const value_${file}_${i} = ${i === 19 && touched ? 999 : i};`,
    ).join('\n') + '\n'
  );
}
function workload(tracked, changed) {
  const repo = path.join(root, 'repo-' + tracked),
    trace = path.join(root, 'trace-' + tracked + '.jsonl');
  fs.mkdirSync(repo);
  const git = (...args) => invoke('git', args, repo);
  git('init', '-q');
  let sourceBytes = 0;
  for (let n = 0; n < tracked; n++) {
    const value = contents(n, false);
    sourceBytes += Buffer.byteLength(value);
    fs.writeFileSync(path.join(repo, filename(n)), value);
  }
  git('add', '--all');
  git(
    '-c',
    'user.name=Benchmark',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-qm',
    'Controlled baseline',
  );
  fs.writeFileSync(trace, '');
  const start = performance.now();
  runLedger(['start', '--transcript', trace], repo);
  const baselineMs = ms(performance.now() - start);
  const rows = [
    {
      type: 'user',
      promptId: 'request',
      message: { content: 'Update line twenty of the requested modules.' },
    },
  ];
  const expected = new Map();
  for (let n = 0; n < changed; n++) {
    const file = filename(n),
      recorded = n % 4 !== 3;
    expected.set(file, recorded ? 'ATTRIBUTED' : 'OFF-BOOK');
    fs.writeFileSync(path.join(repo, file), contents(n, true));
    if (!recorded) continue;
    const id = 'edit-' + n;
    rows.push(
      {
        type: 'assistant',
        promptId: 'request',
        message: {
          content: [
            { type: 'tool_use', id, name: 'Edit', input: { file_path: file } },
          ],
        },
      },
      {
        type: 'user',
        promptId: 'request',
        message: { content: [{ type: 'tool_result', tool_use_id: id }] },
        toolUseResult: {
          filePath: file,
          structuredPatch: [
            {
              oldStart: 20,
              newStart: 20,
              oldLines: 1,
              newLines: 1,
              lines: [
                `-export const value_${n}_19 = 19;`,
                `+export const value_${n}_19 = 999;`,
              ],
            },
          ],
        },
      },
    );
  }
  fs.writeFileSync(trace, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const elapsed = [];
  for (let iteration = 0; iteration < 8; iteration++) {
    const begin = performance.now();
    const output = runLedger(
      ['run', '--no-judge', '--json', '--transcript', trace],
      repo,
    );
    elapsed.push(ms(performance.now() - begin));
    const report = JSON.parse(output);
    assert.equal(report.requests.length, 1);
    assert.equal(report.rows.length, expected.size);
    const seen = new Set();
    for (const h of report.rows) {
      assert.equal(h.provenance, expected.get(h.file), h.file);
      assert.equal(h.status, 'UNJUDGED');
      if (h.provenance === 'ATTRIBUTED') assert.equal(h.pid, 'request');
      seen.add(h.file);
    }
    assert.equal(seen.size, expected.size);
  }
  const warm = elapsed.slice(1).sort((a, b) => a - b);
  return {
    trackedSourceFiles: tracked,
    sourceBytes,
    changedFilesAndHunks: changed,
    attributed: changed - Math.floor(changed / 4),
    offBook: Math.floor(changed / 4),
    startMs: baselineMs,
    firstAuditMs: elapsed[0],
    repeatMedianMs: warm[3],
    repeatMinMs: warm[0],
    repeatMaxMs: warm.at(-1),
    repeatSamplesMs: elapsed.slice(1),
  };
}
try {
  invoke('tar', ['-xzf', archive, '-C', root], root);
  const version = runLedger(['--version'], root).trim();
  const results = [
    [20, 4],
    [500, 50],
    [2000, 200],
  ].map(([tracked, changed]) => workload(tracked, changed));
  console.log(
    JSON.stringify(
      {
        version,
        sha256: createHash('sha256')
          .update(fs.readFileSync(archive))
          .digest('hex'),
        platform: os.platform(),
        architecture: os.arch(),
        osRelease: os.release(),
        cpu: os.cpus()[0]?.model,
        node: process.version,
        git: invoke('git', ['--version'], root).trim(),
        results,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
