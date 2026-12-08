import fs from 'node:fs';
import { git, diffTrees } from '../src/git.mjs';
import { sentences } from '../src/transcript/claude.mjs';
import { classify } from '../src/hunks.mjs';
import { constraints } from '../src/constraints.mjs';
import { reconcile, packet } from '../src/judge.mjs';
import { markdown, redact } from '../src/render.mjs';
import { failPolicy, gateFailure } from '../src/gate.mjs';

try {
  const policy = failPolicy(process.env['INPUT_FAIL-ON']);
  const pr = JSON.parse(
    fs.readFileSync(process.env.GITHUB_EVENT_PATH),
  ).pull_request;
  if (
    !pr ||
    ![pr.base?.sha, pr.head?.sha].every((x) =>
      /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(x),
    )
  )
    throw Error('Expected a pull_request event with base and head commit IDs');
  const root = process.env.GITHUB_WORKSPACE,
    head = pr.head.sha;
  const base = git(root, ['merge-base', pr.base.sha, head]).trim();
  const rows = classify(diffTrees(root, base, head), root);
  const r = {
    base,
    head,
    rows,
    requests: sentences(new Map([['pr', pr.body || '']])),
    evidence: [],
  };
  for (const h of rows)
    Object.assign(h, {
      provenance: 'NO TRANSCRIPT',
      status: h.mechanical ? 'MECHANICAL' : 'UNJUDGED',
      candidates: [],
    });
  r.constraints = constraints(root, r);
  if (process.env.INPUT_JUDGE === 'true') {
    const result = reconcile(packet(r));
    r.warning = result.warning;
    for (const v of result.verdict?.hunks || [])
      Object.assign(
        rows.find((h) => h.id === v.id),
        v,
      );
    for (const v of result.verdict?.constraints || [])
      Object.assign(
        r.constraints.find((c) => c.id === v.id),
        v,
      );
  }
  const report = redact(markdown(r));
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  else process.stdout.write(report);
  const failure = gateFailure(r, policy);
  if (failure) {
    console.error(failure);
    process.exitCode = 2;
  }
} catch (e) {
  console.error('ledger PR: ' + e.message);
  process.exitCode = 1;
}
