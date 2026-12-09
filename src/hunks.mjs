import { git } from './git.mjs';
import { createHash } from 'node:crypto';
import { isText } from './types.mjs';
export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export function classify(rows, root) {
    let generated = new Set();
    if (root && rows.length) {
        const attrs = git(root, ['check-attr', '-z', '--stdin', 'linguist-generated'], {}, [...new Set(rows.map((h) => h.file))].join('\0') + '\0').split('\0');
        for (let i = 0; i + 2 < attrs.length; i += 3)
            if (['set', 'true'].includes(attrs[i + 2]))
                generated.add(attrs[i]);
    }
    for (const h of rows) {
        const p = h.file;
        if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|bun\.lockb?)$/.test(p))
            h.mechanical = 'lockfile';
        else if (generated.has(p) || /(^|\/)dist\/|\.gen\./.test(p))
            h.mechanical = 'generated';
        else if (isText(h)) {
            const lines = [...h.removed, ...h.added];
            // JSON strings cannot span lines. Compare the tokens, including complete
            // string literals, so a change inside a string stays visible to the judge.
            const jsonTokens = (xs) => xs.join('\n').match(/"(?:\\.|[^"\\])*"|[^\s"{}[\],:]+|[^\s]/g) || [];
            if (p.endsWith('.json') &&
                JSON.stringify(jsonTokens(h.added)) ===
                    JSON.stringify(jsonTokens(h.removed))) {
                h.mechanical = 'whitespace';
            }
            else if (/\.[cm]?tsx?$/.test(p) &&
                lines.length &&
                lines.every((line) => /^\s*import\s+type\s+(?:[\w$]+|\{[\w$, \t]+\})\s+from\s+(['"])[^'"]+\1;?\s*$/.test(line)))
                h.mechanical = 'imports';
        }
        h.fingerprint = digest([h.file, h.oldFile, h.kind, h.patch]);
    }
    return rows;
}
