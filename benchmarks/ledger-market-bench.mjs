// Run with Node 20+ and Git on a POSIX host.
// Download the reference plugin once:
//   git clone https://github.com/atoolz/scope-guard.git
//   git -C scope-guard checkout --detach 5112d138bbb8b01b30aad2e6b76583d2962d5a78
//   node ledger-market-bench.mjs --scope-guard ./scope-guard --ledger ./hunkledger.tgz --output results.json
// Alternatively, pass --native /installed/package/bin/hunkledger-native instead of
// --ledger. Use the executable in its complete installation, alongside its companion CLI.
// A directory holding just the two capture scripts is also accepted. The runner checks
// their content before execution. All runs are offline and use disposable repositories.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'scope-guard': { type: 'string' },
    ledger: { type: 'string' },
    native: { type: 'string' },
    output: { type: 'string' },
    repeats: { type: 'string', default: '5' },
  },
});
if (
  !values['scope-guard'] ||
  Boolean(values.ledger) === Boolean(values.native)
) {
  throw Error(
    'Supply --scope-guard DIR and exactly one of --ledger ARCHIVE.tgz or --native EXECUTABLE',
  );
}
const repeats = Number(values.repeats);
if (!Number.isInteger(repeats) || repeats <= 0)
  throw Error('--repeats must be a positive integer');
const inputPath = fs.realpathSync(values.ledger || values.native);
const scopeDir = fs.realpathSync(values['scope-guard']);
const scriptDirectory = path.join(scopeDir, 'scripts');
const hookDir = fs.existsSync(path.join(scriptDirectory, 'capture-prompt.js'))
  ? scriptDirectory
  : scopeDir;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const upstreamRef = '5112d138bbb8b01b30aad2e6b76583d2962d5a78';
const upstreamSHA256 = {
  // Fingerprints exclude blank lines and normalize line endings. The first benchmark
  // copied the contents from rendered upstream source, which can omit blank lines.
  // The exact, unmodified bytes executed on this run have a separate hash in the report.
  'capture-prompt.js':
    '148bade5b3224dbac19e7511d3398643855251776cce1c476567f36dbe65e604',
  'track-change.js':
    '3e4e23a90d19ec24f7ccad4f08d529ef168982fe709f743098c664d4e053db8b',
};
const hookEvidence = Object.entries(upstreamSHA256).map(([name, expected]) => {
  const bytes = fs.readFileSync(path.join(hookDir, name));
  const sourceLines =
    bytes
      .toString('utf8')
      .split(/\r?\n/u)
      .filter((line) => line.trim() !== '')
      .join('\n') + '\n';
  assert.equal(
    sha(sourceLines),
    expected,
    'Different code in Scope Guard ' +
      name +
      '; use the reference revision shown above',
  );
  return {
    name,
    source:
      'https://raw.githubusercontent.com/atoolz/scope-guard/' +
      upstreamRef +
      '/scripts/' +
      name,
    executedSHA256: sha(bytes),
    nonblankSourceLinesSHA256: expected,
  };
});
const files = hookEvidence.map((script) => path.join(hookDir, script.name));
const uniquePaths = (xs) => [...new Set(xs)].sort();
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2;
};
const round = (n) => Math.round(n * 100) / 100;
const scratch = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-comparison-')),
);
const home = path.join(scratch, 'home');
fs.mkdirSync(home);
const env = {
  PATH: process.env.PATH,
  HOME: home,
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  NO_COLOR: '1',
};
const run = (cmd, args, cwd, input) =>
  execFileSync(cmd, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
const timed = (fn) => {
  const begin = performance.now();
  const value = fn();
  return [value, performance.now() - begin];
};
const paths = {
  parse: 'src/parser.js',
  opts: 'src/options.js',
  test: 'test/parser.test.js',
  build: 'build.txt',
  memo: 'notes/shell-note.txt',
  dirty: 'notes/prior.txt',
};
const gold = uniquePaths([
  paths.parse,
  paths.opts,
  paths.test,
  paths.build,
  paths.memo,
]);
const trackedByTool = uniquePaths([paths.parse, paths.opts, paths.test]);
const expectedHunks = [
  [paths.parse, 'ATTRIBUTED'],
  [paths.parse, 'ATTRIBUTED'],
  [paths.opts, 'ATTRIBUTED'],
  [paths.test, 'ATTRIBUTED'],
  [paths.build, 'OFF-BOOK'],
  [paths.memo, 'OFF-BOOK'],
]
  .map(([file, status]) => file + '|' + status)
  .sort();
const before = [
  'const prefix = "v1";',
  'export function parse(value) {',
  '  const clean = value.trim();',
  '  if (clean === "") return null;',
  '  return clean;',
  '}',
  '',
  'export const maxRetries = 2;',
];
const after = before.map((line, i) =>
  i === 0
    ? 'const prefix = "v2";'
    : i === 7
      ? 'export const maxRetries = 9;'
      : line,
);
const prompts = [
  'Update parser prefix to v2. Expose its short-prefix option and add a regression test.',
  'Continue with the short-prefix option and the regression test.',
];
const splitNull = (text) => text.split('\0').filter(Boolean);
let ledger, ledgerVersion;
function scenario(mode, index) {
  const dir = path.join(scratch, mode + '-' + index);
  fs.mkdirSync(dir);
  const trace = path.join(dir, '.git', 'fixture.jsonl'),
    events = [],
    session = 'benchmark';
  const git = (...a) => run('git', a, dir);
  function put(file, body) {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  put(paths.parse, before.join('\n') + '\n');
  put(paths.opts, 'export const short = false;\n');
  put(paths.build, 'build=old\n');
  put(paths.dirty, 'original note\n');
  git('add', '-A');
  git(
    '-c',
    'user.name=Benchmark',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--no-verify',
    '-qm',
    'baseline',
  );
  fs.appendFileSync(
    path.join(dir, '.git', 'info', 'exclude'),
    '\n/.scope-guard/\n/.ledger/\n',
  );
  put(paths.dirty, 'edited before session\n');
  fs.writeFileSync(trace, '');
  const cmd = (...args) => run(ledger[0], [...ledger.slice(1), ...args], dir);
  const [, baselineMs] = timed(() => cmd('start', '--transcript', trace));
  const captureTimes = [],
    trackTimes = [];
  let pid,
    seq = 0;
  function event(data) {
    events.push({
      ...data,
      cwd: dir,
      promptId: pid,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seq++)).toISOString(),
    });
  }
  function prompt(i) {
    pid = 'p' + (i + 1);
    event({ type: 'user', message: { role: 'user', content: prompts[i] } });
    const input = {
      hook_event_name: 'UserPromptSubmit',
      prompt: prompts[i],
      session_id: session,
      cwd: dir,
    };
    captureTimes.push(
      timed(() =>
        run(process.execPath, [files[0]], dir, JSON.stringify(input)),
      )[1],
    );
  }
  function tool(name, input, result) {
    const id = 't' + seq;
    event({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name, input }],
      },
    });
    event({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }],
      },
      toolUseResult: result,
    });
    if (name === 'Edit' || name === 'Write') {
      const body = {
        hook_event_name: 'PostToolUse',
        tool_name: name,
        tool_input: input,
        session_id: session,
        cwd: dir,
      };
      trackTimes.push(
        timed(() =>
          run(process.execPath, [files[1]], dir, JSON.stringify(body)),
        )[1],
      );
    }
  }
  const patch = (n, a, b) => ({
    oldStart: n,
    oldLines: 1,
    newStart: n,
    newLines: 1,
    lines: ['-' + a, '+' + b],
  });
  prompt(0);
  put(paths.parse, after.join('\n') + '\n');
  tool(
    'Edit',
    {
      file_path: path.join(dir, paths.parse),
      old_string: before.join('\n'),
      new_string: after.join('\n'),
    },
    {
      filePath: path.join(dir, paths.parse),
      structuredPatch: [
        patch(1, before[0], after[0]),
        patch(8, before[7], after[7]),
      ],
    },
  );
  if (mode === 'two-prompts') prompt(1);
  put(paths.opts, 'export const short = true;\n');
  tool(
    'Edit',
    {
      file_path: path.join(dir, paths.opts),
      old_string: 'export const short = false;',
      new_string: 'export const short = true;',
    },
    {
      filePath: path.join(dir, paths.opts),
      structuredPatch: [
        patch(1, 'export const short = false;', 'export const short = true;'),
      ],
    },
  );
  git('add', '--', paths.opts);
  tool('Bash', { command: 'git add -- src/options.js' }, {});
  const testLine = "expect(parse('v2')).toBe('v2');\n";
  put(paths.test, testLine);
  tool(
    'Write',
    { file_path: path.join(dir, paths.test), content: testLine },
    {
      filePath: path.join(dir, paths.test),
      type: 'create',
      content: testLine,
      structuredPatch: [],
    },
  );
  const shell =
    "printf 'build=new\\n' > build.txt; printf 'shell note\\n' > notes/shell-note.txt";
  run('/bin/sh', ['-c', shell], dir);
  tool('Bash', { command: shell }, {});
  fs.writeFileSync(
    trace,
    events.map((x) => JSON.stringify(x)).join('\n') + '\n',
  );
  const state = path.join(dir, '.scope-guard', 'sessions', session);
  const scopeCaptured = uniquePaths(
    fs.readFileSync(path.join(state, 'changes.log'), 'utf8').trim().split('\n'),
  );
  const scopePrompt = JSON.parse(
    fs.readFileSync(path.join(state, 'session.json')),
  ).original_prompt;
  const [scopePatch, diffMs] = timed(() => git('diff', '--', ...scopeCaptured));
  const scopeDiffFiles = uniquePaths(
    [...scopePatch.matchAll(/^diff --git a\/(\S+) b\/\S+/gm)].map((m) => m[1]),
  );
  const [inventory, gitMs] = timed(() =>
    uniquePaths([
      ...splitNull(git('diff', '--name-only', '-z', 'HEAD', '--')),
      ...splitNull(git('ls-files', '--others', '--exclude-standard', '-z')),
    ]),
  );
  const [ledgerText, ledgerMs] = timed(() =>
    cmd('run', '--no-judge', '--json', '--transcript', trace),
  );
  const r = JSON.parse(ledgerText);
  const ledgerFiles = uniquePaths(r.rows.map((x) => x.file));
  const observedHunks = r.rows.map((x) => x.file + '|' + x.provenance).sort();
  const attributedPromptLinks = r.rows
    .filter((hunk) => hunk.provenance === 'ATTRIBUTED')
    .map((hunk) => ({ file: hunk.file, prompt: hunk.pid }))
    .sort((left, right) => left.file.localeCompare(right.file, 'en'));
  const secondPrompt = mode === 'two-prompts' ? 'p2' : 'p1';
  assert.deepEqual(attributedPromptLinks, [
    { file: paths.opts, prompt: secondPrompt },
    { file: paths.parse, prompt: 'p1' },
    { file: paths.parse, prompt: 'p1' },
    { file: paths.test, prompt: secondPrompt },
  ]);
  assert.deepEqual(ledgerFiles, gold);
  assert.deepEqual(observedHunks, expectedHunks);
  assert.equal(r.requests[0].pid, 'p1');
  assert.deepEqual(
    uniquePaths(r.requests.map((x) => x.pid)),
    mode === 'two-prompts' ? ['p1', 'p2'] : ['p1'],
  );
  assert.deepEqual(inventory, uniquePaths([...gold, paths.dirty]));
  const scopeLoggedByExpected =
    mode === 'two-prompts' ? [paths.opts, paths.test].sort() : trackedByTool;
  assert.deepEqual(scopeCaptured, scopeLoggedByExpected);
  assert.equal(scopePrompt, prompts[mode === 'two-prompts' ? 1 : 0]);
  assert.deepEqual(scopeDiffFiles, mode === 'two-prompts' ? [] : [paths.parse]);
  return {
    result: {
      changedFiles: gold,
      ledgerFiles,
      ledgerHunks: observedHunks,
      attributedPromptLinks,
      ledgerPrompts: uniquePaths(r.requests.map((x) => x.pid)),
      scopeCaptured,
      scopePrompt,
      scopeDiffFiles,
      scopeDiffHunks: [...scopePatch.matchAll(/^@@ /gm)].length,
      gitInventory: inventory,
    },
    timings: {
      ledgerBaselineMs: baselineMs,
      ledgerUnjudgedAuditMs: ledgerMs,
      scopePromptCaptureMs: captureTimes,
      scopePostEditMs: trackTimes,
      scopeDocumentedDiffCommandMs: diffMs,
      gitCombinedInventoryMs: gitMs,
    },
  };
}
try {
  if (values.ledger) {
    run('tar', ['-xzf', inputPath, '-C', scratch], scratch);
    const packageDir = path.join(scratch, 'package');
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageDir, 'package.json')),
    );
    const bin = path.join(packageDir, pkg.bin.hunkledger || pkg.bin.ledger);
    ledger =
      bin.endsWith('.mjs') || bin.endsWith('.js')
        ? [process.execPath, bin]
        : [bin];
  } else {
    ledger = [inputPath];
  }
  ledgerVersion = run(
    ledger[0],
    [...ledger.slice(1), '--version'],
    scratch,
  ).trim();
  const out = {
    benchmark:
      'Session-change inventory, tool attribution and capture visibility',
    ledgerVersion,
    measuredAtUtc: new Date().toISOString(),
    ledgerInput: {
      kind: values.ledger ? 'npm archive' : 'executable',
      name: path.basename(inputPath),
    },
    ledgerSHA256: sha(fs.readFileSync(inputPath)),
    scopeGuard: {
      version: '0.0.1',
      repository: 'https://github.com/atoolz/scope-guard',
      referenceRevision: upstreamRef,
      scripts: hookEvidence,
      stopInstructions:
        'https://github.com/atoolz/scope-guard/blob/' +
        upstreamRef +
        '/hooks/hooks.json',
      haikuStopExecuted: false,
    },
    git: run('git', ['--version'], scratch).trim(),
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    cpu: os.cpus()[0]?.model,
    methodology:
      'Each case uses an actual disposable Git repository and synthetic Claude hook events/transcript. Only the real UserPromptSubmit/PostToolUse JavaScript hooks run. Scope Guard is sampled once at the final prompt boundary in each case. Its documented git diff -- <recorded files> is then executed with standard Git context. Ledger uses zero-context hunks; compare path coverage across tools. Prompt-to-code provenance does not establish semantic authorization. No model, automatic scope verdict, token use comparison or whole-product speed ranking. The Git baseline combines changed paths since HEAD with non-ignored untracked paths. Pre-session edits are deliberate. Each repeated case uses a fresh repository and fresh CLI/hook processes with the OS file cache retained, timings are per distinct operation and exclude fixture setup.',
    repeats,
    cases: {},
  };
  for (const mode of ['one-prompt', 'two-prompts']) {
    const trials = Array.from({ length: repeats }, (_, i) => scenario(mode, i));
    for (const t of trials) assert.deepEqual(t.result, trials[0].result);
    const timingMs = {};
    for (const key of Object.keys(trials[0].timings)) {
      const samples = trials.flatMap((t) => t.timings[key]);
      timingMs[key] = {
        median: round(median(samples)),
        samples: samples.map(round),
      };
    }
    out.cases[mode] = { ...trials[0].result, timingMs };
  }
  const text = JSON.stringify(out, null, 2) + '\n';
  if (values.output) fs.writeFileSync(values.output, text);
  else process.stdout.write(text);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
