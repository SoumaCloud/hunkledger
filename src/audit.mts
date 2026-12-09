import fs from 'node:fs';
import path from 'node:path';
import { readDiff, git } from './git.mjs';
import { atomic, prepare, readStateFile, stateDir } from './state.mjs';
import { readCodex } from './transcript/codex.mjs';
import { readSession, sentences } from './transcript/claude.mjs';
import { attribute } from './provenance.mjs';
import { classify } from './hunks.mjs';
import { packet, reconcile, validate } from './judge.mjs';
import { constraints } from './constraints.mjs';
import { markdown } from './render.mjs';
import { message, type AuditOptions, type Baseline, type Report, type Verdict } from './types.mjs';

export async function audit(root: string, transcript: string, opts: AuditOptions & { packet: true }): Promise<ReturnType<typeof packet>>;
export async function audit(root: string, transcript: string, opts?: AuditOptions): Promise<Report>;
export async function audit(root: string, transcript: string, opts: AuditOptions = {}) {
  const dir = stateDir(root, transcript),
    saved = path.join(dir, 'base.json');
  const baseline: Baseline | null = fs.existsSync(saved)
    ? JSON.parse(readStateFile(saved))
    : null;
  const revision = opts.base || baseline?.tree;
  if (!revision)
    throw Error('No baseline. Use start before editing or supply --base REV.');
  const base = git(root, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    revision + '^{tree}',
  ]).trim();
  let parent: string | null | undefined = baseline?.head;
  if (opts.base) {
    try {
      parent = git(root, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        revision + '^{commit}',
      ]).trim();
    } catch {
      parent = null;
    }
  }
  const codex =
    opts.agent === 'codex' ||
    (!opts.agent && path.basename(transcript).startsWith('rollout-'));
  const session = codex
    ? await readCodex(transcript, root, base)
    : await readSession(transcript, root);
  const prompts = path.join(dir, 'prompts.jsonl');
  if (fs.existsSync(prompts)) {
    const captured = new Map(
      readStateFile(prompts)
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line): [string, string] => {
          const p = JSON.parse(line);
          return [p.pid, p.text];
        }),
    );
    session.requests = new Map([...session.requests, ...captured]);
  }
  const rows = classify(
    readDiff(root, base).map((h) => attribute(h, session)),
    root,
  );
  for (const h of rows) h.status = h.mechanical ? 'MECHANICAL' : 'UNJUDGED';
  const report: Report = {
    base,
    parent,
    transcript,
    rows,
    requests: sentences(session.requests),
    constraints: [],
    evidence: session.commands.map((b) => ({ id: b.id!, text: b.command })),
    skippedTranscriptRows: session.malformed || undefined,
    warning: session.malformed
      ? 'Skipped malformed transcript rows: ' + session.malformed
      : undefined,
  };
  report.constraints = constraints(root, report);
  const p = packet(report);
  if (opts.packet) return p;
  let verdict: Verdict | undefined;
  const cache = path.join(dir, 'verdict.json');
  if (opts.verdict) {
    verdict = validate(p, JSON.parse(fs.readFileSync(opts.verdict, 'utf8')));
  } else if (fs.existsSync(cache)) {
    // Only the cache is disposable. Explicit user-supplied verdicts still fail loudly.
    const contents = readStateFile(cache);
    try {
      const cached = JSON.parse(contents);
      if (cached?.packetId === p.packetId) verdict = validate(p, cached);
    } catch (error) {
      report.warning = [
        report.warning,
        'Ignoring invalid cached judgment: ' + message(error),
      ]
        .filter(Boolean)
        .join(' ');
    }
  }
  if (!verdict && opts.judge && (p.hunks.length || p.constraints.length)) {
    const result = reconcile(p);
    verdict = result.verdict;
    if (result.warning)
      report.warning = [report.warning, result.warning]
        .filter(Boolean)
        .join(' ');
  }
  if (verdict) {
    for (const v of verdict.hunks)
      Object.assign(
        rows.find((h) => h.id === v.id)!,
        { status: v.status, why: v.why, req_id: v.req_id },
      );
    for (const v of verdict.constraints)
      Object.assign(
        report.constraints.find((c) => c.id === v.id)!,
        { status: v.status, why: v.why, evidence_ref: v.evidence_ref },
      );
  }
  prepare(root, transcript);
  if (verdict) atomic(cache, JSON.stringify(verdict));
  const acceptedFile = path.join(dir, 'accepted.json');
  const accepted: Record<string, string> = fs.existsSync(acceptedFile)
    ? JSON.parse(readStateFile(acceptedFile))
    : {};
  for (const h of rows) {
    const reason = accepted[base + ':' + h.fingerprint];
    if (reason) Object.assign(h, { status: 'TRACED-BY-HUMAN', why: reason });
  }
  atomic(path.join(dir, 'ledger.md'), markdown(report));
  atomic(path.join(dir, 'report.json'), JSON.stringify(report));
  return report;
}
