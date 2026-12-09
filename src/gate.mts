import type { Report } from './types.mjs';

export type Policy = 'none' | 'findings' | 'incomplete';

export function failPolicy(value: string = 'none'): Policy {
  if (!['none', 'findings', 'incomplete'].includes(value))
    throw Error('--fail-on expects none, findings or incomplete');
  return value as Policy;
}

// Gate the final statuses, including verified rules and human overrides.
// Provenance describes how an edit appeared and carries no scope verdict.
export function gateFailure(report: Report, policy: Policy): string | undefined {
  if (policy === 'none') return;
  const reasons: string[] = [];
  function count(rows: { status?: string }[], status: string) {
    const total = rows.filter((row) => row.status === status).length;
    if (total) reasons.push(total + ' ' + status);
  }
  count(report.rows, 'UNTRACED');
  count(report.constraints, 'VIOLATED');
  if (policy === 'incomplete') {
    count(report.rows, 'UNJUDGED');
    count(report.constraints, 'UNVERIFIABLE');
    if (!report.requests.length) reasons.push('no request sentences');
    if (report.skippedTranscriptRows)
      reasons.push(
        'malformed transcript rows skipped: ' + report.skippedTranscriptRows,
      );
  }
  if (reasons.length)
    return (
      'ledger: --fail-on ' + policy + ' triggered (' + reasons.join(', ') + ')'
    );
}
