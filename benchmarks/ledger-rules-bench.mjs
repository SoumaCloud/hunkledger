// Node 20+, Git, tar, and a native build for the current platform.
// node ledger-rules-bench.mjs --baseline old.tgz --portable new.tgz --native new-rust.tgz --output results.json
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    portable: { type: 'string' },
    native: { type: 'string' },
    output: { type: 'string' },
  },
});
for (const key of ['baseline', 'portable', 'native'])
  if (!values[key])
    throw Error(
      'Supply --baseline OLD --portable NEW --native NEW. Each accepts a package .tgz, directory or CLI path.',
    );
const scratch = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-rules-bench-')),
);
const env = {
  PATH: process.env.PATH,
  HOME: scratch,
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_DATE: '2026-01-01T12:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T12:00:00Z',
};
const entries = [
  {
    id: 'only-inside',
    rule: 'Only edit src/app.js.',
    changes: ['src/app.js'],
    expected: 'KEPT',
  },
  {
    id: 'only-outside',
    rule: 'Only edit src/app.js.',
    changes: ['src/app.js', 'src/other.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'quoted-space-inside',
    rule: 'Only modify "src/my module.js".',
    changes: ['src/my module.js'],
    expected: 'KEPT',
  },
  {
    id: 'quoted-space-outside',
    rule: 'Only change "src/my module.js".',
    changes: ['src/my.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'rename-from-inside',
    rule: 'Only touch src/app.js.',
    rename: ['src/app.js', 'src/new.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'rename-into-allowed-path',
    rule: 'Only touch src/app.js.',
    rename: ['src/old.js', 'src/app.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'similar-prefix-sibling',
    rule: 'Only edit src/app.js.',
    changes: ['src/app.js.bak'],
    expected: 'VIOLATED',
  },
  {
    id: 'directory-named-like-file',
    rule: 'Only edit settings.json.',
    changes: ['settings.json/child.js'],
    expected: 'UNVERIFIABLE',
  },
  {
    id: 'quoted-glob',
    rule: 'Only edit "src/*.js".',
    changes: ['src/app.js'],
    expected: 'UNVERIFIABLE',
  },
  {
    id: 'conditional',
    rule: 'Only edit src/app.js if the check fails.',
    changes: ['src/other.js'],
    expected: 'UNVERIFIABLE',
  },
  {
    id: 'later-scope-extension',
    rule: 'Only edit src/app.js.',
    later: 'Also update src/other.js.',
    changes: ['src/app.js', 'src/other.js'],
    expected: 'UNVERIFIABLE',
  },
  {
    id: 'standing-claude-inside',
    rule: 'Only edit src/app.js.',
    standing: 'CLAUDE.md',
    changes: ['src/app.js'],
    expected: 'KEPT',
  },
  {
    id: 'standing-agents-outside',
    rule: 'Only edit src/app.js.',
    standing: 'AGENTS.md',
    changes: ['src/other.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'negative-untouched',
    rule: 'Never edit src/private.js.',
    changes: ['src/app.js'],
    expected: 'KEPT',
  },
  {
    id: 'negative-touched',
    rule: 'Do not modify src/private.js.',
    changes: ['src/private.js'],
    expected: 'VIOLATED',
  },
  {
    id: 'negative-glob',
    rule: 'Never edit "src/*.js".',
    changes: ['src/private.js'],
    expected: 'UNVERIFIABLE',
  },
];
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function identify(label) {
  const input = fs.realpathSync(values[label]);
  let root = input;
  const archive = /\.(?:tgz|tar\.gz)$/.test(input);
  if (archive) {
    root = path.join(scratch, label);
    fs.mkdirSync(root);
    execFileSync('tar', ['-xzf', input, '-C', root], { env });
    root = path.join(root, 'package');
  }
  const dir = fs.statSync(root).isDirectory();
  const cli = dir
    ? path.join(
        root,
        'bin',
        label === 'native' ? 'hunkledger-native' : 'ledger.mjs',
      )
    : root;
  const prefix = label === 'native' ? [cli] : [process.execPath, cli];
  const version = execFileSync(prefix[0], [...prefix.slice(1), '--version'], {
    env,
    encoding: 'utf8',
  }).trim();
  return {
    prefix,
    metadata: {
      input: path.basename(input),
      kind: archive ? 'archive' : dir ? 'source directory' : 'executable',
      version,
      executableSha256: sha256(fs.readFileSync(cli)),
      ...(archive ? { archiveSha256: sha256(fs.readFileSync(input)) } : {}),
    },
  };
}
function prepare(entry) {
  const repo = path.join(scratch, 'repo-' + entry.id);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  function write(file, body) {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }
  git('init', '-q');
  const touched = entry.changes || [entry.rename[0]];
  touched.forEach((f) => write(f, 'before\n'));
  if (entry.standing) write(entry.standing, entry.rule + '\n');
  git('add', '--all');
  git(
    '-c',
    'user.name=Benchmark',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'baseline',
    '--no-verify',
  );
  const trace = path.join(repo, '.git', 'session.jsonl');
  fs.writeFileSync(trace, '');
  function appendPrompt(promptId, text) {
    const row = {
      type: 'user',
      promptId,
      message: { role: 'user', content: text },
    };
    fs.appendFileSync(trace, JSON.stringify(row) + '\n');
  }
  return {
    repo,
    trace,
    modify() {
      appendPrompt(
        'p1',
        entry.standing ? 'Update the implementation.' : entry.rule,
      );
      if (entry.rename) git('mv', '--', ...entry.rename);
      else
        touched.forEach((file, index) => {
          if (index === 1 && entry.later) appendPrompt('p2', entry.later);
          write(file, 'after\n');
        });
    },
  };
}
function evaluate(report, entry) {
  assert(
    report.constraints.length <= 1,
    'Fixture unexpectedly produced multiple rules: ' + entry.id,
  );
  const rule = report.constraints[0];
  if (!rule) return 'MISSING';
  assert.equal(rule.text, entry.rule, entry.id + ' extracted rule text');
  assert.equal(rule.source, entry.standing || 'R1', entry.id + ' rule source');
  if (['KEPT', 'VIOLATED'].includes(rule.status)) {
    assert(rule.evidence_ref.length > 0, entry.id + ' needs evidence');
    for (const id of rule.evidence_ref)
      assert(report.evidence.some((e) => e.id === id));
  }
  return rule.status;
}
function score(results, label) {
  const totals = {
    cases: results.length,
    correctDeterminations: 0,
    falseDeterminations: 0,
    abstentions: 0,
    appropriateAbstentions: 0,
    abstentionsOnDecidableCases: 0,
    missingRules: 0,
  };
  for (const row of results) {
    const status = row[label].status;
    if (status === 'MISSING') totals.missingRules++;
    else if (status === 'UNVERIFIABLE') {
      totals.abstentions++;
      if (status === row.expected) totals.appropriateAbstentions++;
      else totals.abstentionsOnDecidableCases++;
    } else if (status === row.expected) totals.correctDeterminations++;
    else totals.falseDeterminations++;
  }
  return totals;
}
try {
  const tools = Object.fromEntries(
    ['baseline', 'portable', 'native'].map((k) => [k, identify(k)]),
  );
  // Disable the native launcher's Node compatibility fallback for the measured runs.
  const blockNode = path.join(scratch, 'native-path');
  fs.mkdirSync(blockNode);
  fs.writeFileSync(path.join(blockNode, 'node'), '#!/bin/sh\nexit 125\n', {
    mode: 0o755,
  });
  const cases = [];
  for (const entry of entries) {
    const { repo, trace, modify } = prepare(entry);
    const base = tools.baseline.prefix;
    execFileSync(base[0], [...base.slice(1), 'start', '--transcript', trace], {
      cwd: repo,
      env,
    });
    modify();
    const result = { ...entry },
      actual = {};
    for (const label of ['baseline', 'portable', 'native']) {
      const cmd = tools[label].prefix;
      const args = ['run', '--no-judge', '--json', '--transcript', trace];
      if (label !== 'baseline') args.push('--fail-on', 'findings');
      const proc = spawnSync(cmd[0], [...cmd.slice(1), ...args], {
        cwd: repo,
        encoding: 'utf8',
        env:
          label === 'native'
            ? { ...env, PATH: blockNode + path.delimiter + env.PATH }
            : env,
      });
      if (proc.error) throw proc.error;
      assert(
        [0, 2].includes(proc.status),
        entry.id + ' ' + label + ' ' + proc.status + ' ' + proc.stderr,
      );
      const report = JSON.parse(proc.stdout);
      const paths = new Set(
        report.rows.flatMap((row) => [row.file, row.oldFile]).filter(Boolean),
      );
      assert.deepEqual(
        paths,
        new Set(entry.rename || entry.changes),
        entry.id + ' changed paths',
      );
      if (entry.rename)
        assert(
          report.rows.some(
            (row) =>
              row.kind === 'rename' &&
              row.oldFile === entry.rename[0] &&
              row.file === entry.rename[1],
          ),
          entry.id + ' expects a detected rename',
        );
      actual[label] = report;
      result[label] = {
        status: evaluate(report, entry),
        exitCode: proc.status,
      };
      if (label !== 'baseline') {
        assert.equal(
          result[label].status,
          entry.expected,
          entry.id + ' ' + label,
        );
        assert.equal(
          proc.status,
          entry.expected === 'VIOLATED' ? 2 : 0,
          entry.id + ' ' + label + ' gate',
        );
      }
    }
    assert.deepEqual(
      actual.native,
      actual.portable,
      entry.id + ' full report parity',
    );
    assert.deepEqual(
      result.native,
      result.portable,
      entry.id + ' policy parity',
    );
    cases.push(result);
  }
  const labels = Object.keys(tools);
  const result = {
    benchmark: 'Deterministic single-file rule verdicts',
    methodology:
      '16 authored regression cases, one rule per disposable Git repository. Ground truth uses KEPT, VIOLATED or UNVERIFIABLE. Each run uses a saved pre-change baseline and Claude-format prompts, with no model. The old CLI uses its default report-only policy. The new CLIs run --fail-on findings. Complete parsed report and new exit-code equality are asserted on every case. Native runs have the Node compatibility fallback disabled. These cases measure behavior on stated examples, without estimating production accuracy or latency.',
    node: process.version,
    git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(),
    platform: process.platform + ' ' + process.arch,
    inputs: Object.fromEntries(labels.map((k) => [k, tools[k].metadata])),
    totals: Object.fromEntries(labels.map((k) => [k, score(cases, k)])),
    cases,
  };
  const json = JSON.stringify(result, null, 2) + '\n';
  if (values.output) fs.writeFileSync(values.output, json);
  else process.stdout.write(json);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
