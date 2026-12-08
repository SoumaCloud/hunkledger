import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, reconcile } from '../src/judge.mjs';
import { classify } from '../src/hunks.mjs';
import { repo } from '../support/fixture.mjs';
test('mechanical prepass respects attributes, lockfiles, imports and whitespace', (t) => {
  const { dir, write } = repo(t);
  write('.gitattributes', 'out.js linguist-generated\n');
  const rows = ['out.js', 'yarn.lock', 'app.ts', 'f.json', 'app2.js'].map(
    (file, i) => ({
      file,
      kind: 'text',
      added: [
        ['new', 'new', "import type { X } from './x';", '{ "a": 2 }', 'new'][i],
      ],
      removed: [i === 3 ? '{"a":2}' : 'old'],
    }),
  );
  rows[2].removed = [];
  assert.deepEqual(
    classify(rows, dir).map((h) => h.mechanical),
    ['generated', 'lockfile', 'imports', 'whitespace', undefined],
  );
});
test('strict verdict validation, one retry, deterministic fallback', () => {
  const p = {
    packetId: 'p',
    hunks: [{ id: 'H1' }],
    requests: [{ id: 'R1' }],
    constraints: [{ id: 'C1' }],
    evidence: [],
  };
  const v = {
    packetId: 'p',
    hunks: [
      { id: 'H1', status: 'TRACED', req_id: 'R1', why: 'test for change' },
    ],
    constraints: [
      { id: 'C1', status: 'KEPT', why: 'observed', evidence_ref: ['H1'] },
    ],
  };
  let n = 0;
  assert.deepEqual(
    reconcile(p, () => (++n === 1 ? 'bad' : JSON.stringify(v))).verdict,
    v,
  );
  assert.equal(n, 2);
  v.constraints[0].evidence_ref = ['H8'];
  assert.throws(() => validate(p, v), /reference/);
  n = 0;
  assert.ok(
    reconcile(p, () => {
      n++;
      return 'bad';
    }).warning,
  );
  assert.equal(n, 2);
});
