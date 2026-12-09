import type { Report } from './types.mjs';

const cell = (s: unknown): string =>
  String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(
      /[&<>|\\`]/g,
      (c) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '|': '&#124;',
          '\\': '&#92;',
          '`': '&#96;',
        })[c]!,
    );
type Shown = Pick<Report, 'rows' | 'constraints'>;

export function balance(r: Shown): string {
  const counts = new Map<string | undefined, number>();
  for (const h of r.rows) counts.set(h.status, (counts.get(h.status) || 0) + 1);
  const parts = [
    r.rows.length + (r.rows.length === 1 ? ' hunk' : ' hunks'),
    ...[...counts].map(([k, n]) => n + ' ' + k),
  ];
  const off = r.rows.filter((h) => h.provenance === 'OFF-BOOK').length;
  if (off) parts.push(off + ' OFF-BOOK');
  for (const k of ['KEPT', 'VIOLATED', 'UNVERIFIABLE']) {
    const n = r.constraints.filter((c) => c.status === k).length;
    if (n) parts.push(n + (n === 1 ? ' constraint ' : ' constraints ') + k);
  }
  return parts.join(' · ');
}
export function markdown(r: Report): string {
  const lines = [
    '# Ledger',
    '',
    balance(r),
    '',
    '| Hunk | Location | Provenance | Scope | Evidence |',
    '|---|---|---|---|---|',
  ];
  for (const h of r.rows) {
    const prompt = r.requests
      .filter((q) => q.pid === h.pid)
      .map((q) => q.id)
      .join(', ');
    const info = [
      h.req_id,
      h.why,
      h.mechanical,
      h.modified ? 'user-modified edit' : '',
      h.partial ? 'partial tool match' : '',
      h.candidates.length
        ? 'possible shell calls ' + h.candidates.join(', ')
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(
      '| ' +
        [
          h.id,
          h.file + ':' + (h.newStart ?? h.kind),
          h.provenance + ' ' + prompt,
          h.status,
          info,
        ]
          .map(cell)
          .join(' | ') +
        ' |',
    );
  }
  if (r.requests.length) lines.push('', '## Requests', '');
  for (const q of r.requests) {
    const links = r.rows
      .filter((h) => h.req_id === q.id)
      .map((h) => h.id)
      .concat(r.constraints.filter((c) => c.source === q.id).map((c) => c.id));
    lines.push(
      '- ' +
        q.id +
        ' ' +
        cell(q.text) +
        ' → ' +
        (links.join(', ') || 'no judged link'),
    );
  }
  if (r.constraints.length) lines.push('', '## Constraints', '');
  for (const c of r.constraints)
    lines.push(
      '- ' +
        [c.id, c.source, c.text, c.status, c.why, ...c.evidence_ref]
          .map(cell)
          .join(' · '),
    );
  if (r.evidence.length) lines.push('', '## Evidence', '');
  for (const e of r.evidence) lines.push('- ' + e.id + ' ' + cell(e.text));
  if (r.warning) lines.push('', cell(r.warning));
  return lines.join('\n') + '\n';
}

const html = (s: unknown): string =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
export function htmlReport(r: Report): string {
  const tr = (cells: unknown[]) =>
    '<tr>' + cells.map((c) => '<td>' + html(c) + '</td>').join('') + '</tr>';
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<title>Ledger report</title><style>body{font:1rem system-ui;max-width:72rem;margin:3rem auto;padding:0 1rem}table{border-collapse:collapse}td,th{padding:.55rem;border-bottom:1px solid #bbb;text-align:left}pre{white-space:pre-wrap}</style>' +
    '<h1>Ledger</h1><p>' +
    html(balance(r)) +
    '</p><table><thead><tr><th>Hunk</th><th>File</th><th>Provenance</th><th>Scope</th><th>Reason</th></tr></thead><tbody>' +
    r.rows
      .map((h) =>
        tr([
          h.id,
          h.file,
          h.provenance,
          h.status,
          [h.req_id, h.why || h.mechanical].filter(Boolean).join(' '),
        ]),
      )
      .join('') +
    '</tbody></table>' +
    '<pre>' +
    html(markdown(r).split('## Requests').at(-1)) +
    '</pre></html>\n'
  );
}
export function redact(s: string): string {
  return s
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\n]*PRIVATE KEY-----/g,
      '[REDACTED PRIVATE KEY]',
    )
    .replace(
      /\b(?:sk-(?:ant-|proj-)?[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      '[REDACTED]',
    )
    .replace(
      /(\b(?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/(\bBearer\s+)[^\s]+/gi, '$1[REDACTED]');
}
