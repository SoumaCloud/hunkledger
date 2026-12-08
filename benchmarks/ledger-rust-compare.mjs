// macOS arm64: place the two release archives beside this file and run node ledger-rust-compare.mjs.
// Optional: --samples 4 --cases small,large --output timings.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    archive: { type: 'string' },
    native: { type: 'string' },

    samples: { type: 'string', default: '12' },
    output: { type: 'string' },
    cases: { type: 'string' },
  },
});
assert(
  process.platform === 'darwin' && process.arch === 'arm64',
  'This preview targets Apple Silicon macOS.',
);
const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'ledger-native-comparison-'),
);
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const archive = fs.realpathSync(
  values.archive || path.join(here, 'hunkledger-0.1.0.tgz'),
);
const sha256 = createHash('sha256')
  .update(fs.readFileSync(archive))
  .digest('hex');
if (!values.archive) assert.equal(
  sha256,
  '2a8ce28705e4392c4a347e1c813889d42ba09bec7cde78bea944f4541d4316f1',
);
const pkg = path.join(root, 'package');
const releaseCli = path.join(pkg, 'bin/ledger.mjs');
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};
for (const key of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
])
  delete env[key];
function invoke(cmd, args, cwd, extra = {}) {
  return execFileSync(cmd[0], [...cmd.slice(1), ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
}
const workloads = [
  ['small', 20, 4, 0],
  ['medium', 500, 50, 0],
  ['large', 2000, 200, 0],
  ['long-transcript', 500, 50, 512],
].filter(([name]) => !values.cases || values.cases.split(',').includes(name));
assert(workloads.length);
function file(n) {
  return 'module-' + String(n).padStart(4, '0') + '.js';
}
function line(n, i, modified) {
  return (
    'export const value_' +
    n +
    '_' +
    i +
    ' = ' +
    (modified && i === 19 ? 999 : i) +
    ';'
  );
}
function body(n, modified) {
  return (
    Array.from({ length: 40 }, (_, i) => line(n, i, modified)).join('\n') + '\n'
  );
}
function prepare(name, tracked, changed, padding) {
  const repo = path.join(root, name),
    trace = path.join(root, name + '.jsonl');
  assert(
    !fs.existsSync(repo),
    'Choose a fresh --fixtures directory; fixtures already exist',
  );
  fs.mkdirSync(repo);
  const git = (...args) => invoke(['git'], args, repo);
  git('init', '-q');
  for (let n = 0; n < tracked; n++)
    fs.writeFileSync(path.join(repo, file(n)), body(n, false));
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
    'Baseline',
  );
  fs.writeFileSync(trace, '');
  invoke(
    [process.execPath, releaseCli],
    ['start', '--transcript', trace],
    repo,
  );
  const rows = [
    {
      type: 'user',
      promptId: 'request',
      message: { content: 'Update line twenty of the requested modules.' },
    },
  ];
  for (let n = 0; n < changed; n++) {
    fs.writeFileSync(path.join(repo, file(n)), body(n, true));
    if (n % 4 === 3) continue;
    const id = 'edit-' + n;
    rows.push(
      {
        type: 'assistant',
        promptId: 'request',
        message: {
          content: [
            {
              type: 'tool_use',
              id,
              name: 'Edit',
              input: { file_path: file(n) },
            },
          ],
        },
      },
      {
        type: 'user',
        promptId: 'request',
        message: { content: [{ type: 'tool_result', tool_use_id: id }] },
        toolUseResult: {
          filePath: file(n),
          structuredPatch: [
            {
              oldStart: 20,
              newStart: 20,
              oldLines: 1,
              newLines: 1,
              lines: ['-' + line(n, 19, false), '+' + line(n, 19, true)],
            },
          ],
        },
      },
    );
  }
  // Unrelated assistant text expands transcript scanning, without changing the expected edits.
  const ignoredText = 'Excerpt from a synthetic command output. '.repeat(800);
  for (let i = 0; i < padding; i++)
    rows.push({
      type: 'assistant',
      promptId: 'request',
      message: { content: [{ type: 'text', text: ignoredText }] },
    });
  fs.writeFileSync(
    trace,
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
}
const native = fs.realpathSync(
  values.native || path.join(here, 'hunkledger-0.1.1-rust.0.tgz'),
);
const nativeSha256 = createHash('sha256')
  .update(fs.readFileSync(native))
  .digest('hex');
if (!values.native) assert.equal(
  nativeSha256,
  '08715cd6ef5f3694da6a4bf40aa08e3c89311b6736d5984c965d52032c25bb1f',
);
invoke(['tar'], ['-xzf', archive, '-C', root], root);
const nativeDir = path.join(root, 'native');
fs.mkdirSync(nativeDir);
invoke(['tar'], ['-xzf', native, '-C', nativeDir], root);
for (const wl of workloads) prepare(...wl);
const nodeCmd = [process.execPath, releaseCli];
const rustCmd = [path.join(nativeDir, 'package', 'bin', 'hunkledger-native')];
const samples = Number(values.samples);
assert(
  Number.isInteger(samples) && samples >= 2 && samples % 2 === 0,
  'samples must be even for balanced order',
);
const median = (list) => {
  const a = [...list].sort((x, y) => x - y);
  return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2;
};
const round = (x) => Number(x.toFixed(2));
const all = [];
for (const [name, tracked, changed] of workloads) {
  const repo = path.join(root, name),
    trace = path.join(root, name + '.jsonl');
  const state = path.join(
    repo,
    '.ledger',
    fs.readdirSync(path.join(repo, '.ledger'))[0],
  );
  const args = ['run', '--no-judge', '--json', '--transcript', trace];
  const doRun = (cmd) => {
    for (const f of ['ledger.md', 'report.json'])
      fs.rmSync(path.join(state, f), { force: true });
    const start = performance.now(),
      out = invoke(cmd, args, repo),
      elapsed = performance.now() - start;
    const report = JSON.parse(out);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(state, 'report.json'))),
      report,
    );
    const markdown = fs.readFileSync(path.join(state, 'ledger.md'), 'utf8');
    return { report, markdown, elapsed };
  };
  const first = doRun(nodeCmd),
    second = doRun(rustCmd);
  assert.deepEqual(second.report, first.report, name + ' report preflight');
  assert.equal(second.markdown, first.markdown, name + ' Markdown preflight');
  {
    const r = first.report;
    assert.equal(r.requests.length, 1);
    assert.equal(r.rows.length, changed);
    assert.deepEqual(
      new Set(r.rows.map((h) => h.file)),
      new Set(Array.from({ length: changed }, (_, i) => file(i))),
    );
    for (const h of r.rows) {
      const n = Number(h.file.slice(7, -3));
      assert.equal(h.provenance, n % 4 === 3 ? 'OFF-BOOK' : 'ATTRIBUTED');
      assert.equal(h.status, 'UNJUDGED');
    }
  }
  const results = { node: [], rust: [] };
  for (let pair = 0; pair < samples; pair++) {
    for (const side of pair % 2 ? ['rust', 'node'] : ['node', 'rust']) {
      const item = doRun(side === 'rust' ? rustCmd : nodeCmd);
      assert.deepEqual(
        item.report,
        first.report,
        name + ' ' + side + ' report ' + pair,
      );
      assert.equal(
        item.markdown,
        first.markdown,
        name + ' ' + side + ' Markdown ' + pair,
      );
      results[side].push(round(item.elapsed));
    }
  }
  const n = median(results.node),
    r = median(results.rust);
  const summary = {
    name,
    tracked,
    changed,
    transcriptBytes: fs.statSync(trace).size,
    samples,
    mediansMs: { node: round(n), rust: round(r) },
    medianReductionPct: round((100 * (n - r)) / n),
    pairedSavingsMs: {
      min: round(Math.min(...results.node.map((v, i) => v - results.rust[i]))),
      median: round(median(results.node.map((v, i) => v - results.rust[i]))),
      max: round(Math.max(...results.node.map((v, i) => v - results.rust[i]))),
    },
    nodeRangeMs: [Math.min(...results.node), Math.max(...results.node)],
    rustRangeMs: [Math.min(...results.rust), Math.max(...results.rust)],
    rustFasterPairs: results.rust.filter((v, i) => v < results.node[i]).length,
    rawMs: results,
  };
  all.push(summary);
  console.error(
    name +
      ': JS ' +
      n.toFixed(1) +
      '  Rust ' +
      r.toFixed(1) +
      ' ms; ' +
      summary.rustFasterPairs +
      '/' +
      samples +
      ' faster',
  );
}
const out = {
  release: JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'))).version,
  nativeRelease: JSON.parse(fs.readFileSync(path.join(nativeDir, 'package', 'package.json'))).version,
  sha256,
  platform: os.platform(),
  arch: os.arch(),
  os: os.release(),
  cpu: os.cpus()[0]?.model,
  node: process.version,
  git: invoke(['git'], ['--version'], root).trim(),
  nativeSha256,
  method:
    'Serial fresh processes, alternating Node/Rust and Rust/Node pairs following an untimed call per implementation. Warm OS caches. Persisted report reread outside timing.',
  workloads: all,
};
if (values.output)
  fs.writeFileSync(values.output, JSON.stringify(out, null, 2) + '\n');
else console.log(JSON.stringify(out, null, 2));
