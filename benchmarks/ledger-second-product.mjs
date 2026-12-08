// Usage: node ledger-second-product.mjs INSTALLED_HUNKLEDGER_ROOT EGM_CHECKOUT OUTPUT_JSON
// Requires Git, Ruby with Psych, and the installed EGM repo's 0.1.1 workflow.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [ledgerRoot, egmRoot, output] = process.argv.slice(2).map((p) => path.resolve(p));
if (!output) throw Error('Supply the Hunkledger package directory, EGM source directory and output path');
const workflow = path.join(egmRoot, '.github/workflows/pr-scope-advisory.yml');
const prAction = path.join(ledgerRoot, 'bin/pr.mjs');
const script = execFileSync('ruby', ['-r', 'yaml', '-e',
  'print YAML.load_file(ARGV[0]).fetch("jobs").fetch("scope-advisory").fetch("steps").first.fetch("with").fetch("script")',
  workflow], { encoding: 'utf8' });
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const evaluateEgm = new AsyncFunction('github', 'context', 'core', script);
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
const protectedFile = 'src/protected.js';
const body = [
  '## Contribution Type', 'Track: Bug Fix / Minor Patch',
  '## Summary of Key Changes', 'Update the sample list.', 'Do not edit src/protected.js.',
  '## Human Accountability Affirmation', '[x] I am a human contributor', '## Verification',
  'Inspect the committed diff.'
].join('\n');
const cases = [
  ['one permitted source line', {'src/list.js': 1}, false, false],
  ['one forbidden source line', {[protectedFile]: 1}, true, false],
  ['100 permitted source lines', {'src/list.js': 100}, false, false],
  ['101 permitted source lines', {'src/list.js': 101}, false, true],
  ['100 permitted lines plus one forbidden line', {'src/list.js': 100, [protectedFile]: 1}, true, true],
  ['101 documentation lines', {'docs/example.md': 101}, false, false],
  ['three core skill files', {'skills/alpha/SKILL.md': 1, 'skills/beta/SKILL.md': 1, 'skills/gamma/SKILL.md': 1}, false, true],
];

async function observeEgm(pr, files) {
  const labels = [], comments = [], failures = [];
  const pulls = { listFiles: async () => files };
  const issues = {
    listComments: async () => [],
    createComment: async ({body}) => comments.push(body),
    addLabels: async ({labels: added}) => labels.push(...added),
    removeLabel: async () => {},
  };
  const github = {
    rest: {issues, pulls},
    paginate: async (method, args, map) => {
      const data = await method(args);
      return map ? map({data}, () => {}) : data;
    },
  };
  await evaluateEgm(github, {repo: {owner: 'fixture', repo: 'example'},
    payload: {action:'opened', pull_request:pr}}, {setFailed: (message) => failures.push(message)});
  assert.deepEqual(failures, []);
  return {designNeeded: labels.includes('design-needed'), advisoryComments: comments};
}

const results = [];
for (const [name, edits, forbidden, advisory] of cases) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-egm-'));
  try {
    const git = (...args) => execFileSync('git', args, {cwd:dir, env, encoding:'utf8'}).trim();
    git('init', '-q');
    git('commit', '--allow-empty', '-qm', 'baseline');
    const base = git('rev-parse', 'HEAD');
    for (const [file, count] of Object.entries(edits)) {
      const dest = path.join(dir, file);
      fs.mkdirSync(path.dirname(dest), {recursive:true});
      fs.writeFileSync(dest, Array.from({length:count}, (_, i) => '// Sample entry ' + i + '\n').join(''));
    }
    git('add', '-A');
    git('commit', '-qm', 'fixture changes');
    const head = git('rev-parse', 'HEAD');
    const files = git('diff','--numstat',base,head).split('\n').map((line) => {
      const [add, del, filename] = line.split('\t');
      return {filename, additions:+add, deletions:+del, changes:+add + +del};
    });
    const pr = {number:1, body, labels:[], user:{type:'User'}, base:{sha:base}, head:{sha:head}};
    const event = path.join(dir, '.git', 'event.json');
    fs.writeFileSync(event, JSON.stringify({pull_request:pr}));
    const result = spawnSync(process.execPath, [prAction], {cwd:dir, env:{...env,
      GITHUB_WORKSPACE:dir, GITHUB_EVENT_PATH:event, INPUT_JUDGE:'false', 'INPUT_FAIL-ON':'findings'}, encoding:'utf8'});
    assert.ifError(result.error);
    assert.equal(result.status, forbidden ? 2 : 0, result.stderr);
    const egm = await observeEgm(pr, files);
    assert.equal(egm.designNeeded, advisory);
    results.push({name, files, ledger:{exit:result.status, forbiddenPathChanged:result.stdout.includes('VIOLATED'),
      gateReason:result.stderr.trim()}, egm});
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
}
const result = {
  comparison:'Local replay of two published PR policy entry points on seven synthetic commits',
  ledger:{version:JSON.parse(fs.readFileSync(path.join(ledgerRoot,'package.json'))).version,
    prActionSHA256:sha(prAction), options:{judge:false,failOn:'findings'}},
  egm:{version:JSON.parse(fs.readFileSync(path.join(egmRoot,'.claude-plugin/plugin.json'))).version,
    source:'https://github.com/google/elephant-goldfish-model/blob/main/.github/workflows/pr-scope-advisory.yml',
    workflowSHA256:sha(workflow), component:'Repository PR scope advisory. EGM ships this for its own contributions.'},
  host:{os:process.platform, arch:process.arch, node:process.version, git:execFileSync('git',['--version'],{encoding:'utf8'}).trim()},
  method:'Both components receive the same PR body and underlying commits. Ledger reads the actual Git trees. The exact published EGM workflow JavaScript executes with an in-memory GitHub API adapter returning Git numstat file metadata and recording requested comments and labels. GitHub hosting, model calls and EGM drift reporting are outside this comparison. No product speed or semantic-accuracy estimate.',
  body, results,
};
fs.writeFileSync(output, JSON.stringify(result,null,2)+'\n');
console.log(results.map(r=>[r.name,r.ledger.exit,r.egm.designNeeded].join(' | ')).join('\n'));
