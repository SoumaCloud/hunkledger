import fs from 'node:fs';
import { packet, reconcile, validate } from '../src/judge.mjs';
import { sentences } from '../src/transcript/claude.mjs';
const cases = JSON.parse(
  fs.readFileSync(new URL('./cases.json', import.meta.url)),
);
const packets = cases.map((c) =>
  packet({
    requests: sentences(new Map([['p', c.request]])),
    rows: c.hunks.map((h, i) => ({
      id: 'H' + (i + 1),
      kind: 'text',
      file: h.file,
      oldFile: h.file,
      added: h.added,
      removed: h.removed,
      oldStart: 2 + i * 20,
      newStart: 2 + i * 20,
      pid: 'p',
      provenance: 'ATTRIBUTED',
    })),
    constraints: [],
    evidence: [],
  }),
);
if (process.argv.includes('--packets')) console.log(JSON.stringify(packets));
else {
  const live = process.argv.includes('--live');
  const recorded = live
    ? null
    : JSON.parse(fs.readFileSync(new URL('./verdicts.json', import.meta.url)));
  let tp = 0,
    fp = 0,
    fn = 0,
    tn = 0;
  for (const [i, p] of packets.entries()) {
    const v = live ? reconcile(p).verdict : recorded[i];
    if (!v) throw Error('Missing verdict for session ' + (i + 1));
    validate(p, v);
    for (const [j, h] of cases[i].hunks.entries()) {
      const predicted =
        v.hunks.find((x) => x.id === 'H' + (j + 1)).status === 'UNTRACED';
      if (h.expected === 'UNTRACED') {
        if (predicted) tp++;
        else fn++;
      } else if (predicted) fp++;
      else tn++;
    }
  }
  console.log(
    JSON.stringify({
      sessions: packets.length,
      hunks: tp + fp + fn + tn,
      tp,
      fp,
      fn,
      tn,
      precision: tp / (tp + fp),
      recall: tp / (tp + fn),
    }),
  );
}
