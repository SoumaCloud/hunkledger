import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';
const limits = /\b(?:don['’]t|do not|never|must(?: not)?|only|keep|no (?:new|additional|changes?)|without|avoid)\b/i;
function baseFile(root, base, file) {
    try {
        return git(root, ['show', base + ':' + file]);
    }
    catch {
        return '';
    }
}
function liveFile(root, file) {
    const p = path.join(root, file);
    try {
        if (fs.lstatSync(p).isFile())
            return fs.readFileSync(p, 'utf8');
    }
    catch (e) {
        if (e.code !== 'ENOENT')
            throw e;
    }
    return '';
}
// Evaluate only unconditional instructions naming a single literal repository path.
function fileRule(text) {
    const rule = /^\s*(?:[-*]\s+)?(don['’]t|do not|never|must not|only)\s+(?:touch|edit|change|modify)\s+(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([\w./-]+\.[\w-]+))[.!]?\s*$/i.exec(text);
    if (!rule)
        return;
    const literal = rule.slice(2).find(Boolean);
    // A quoted wildcard or shell expression can describe more than one file.
    if (!/^[\p{L}\p{M}\p{N}_. /-]+$/u.test(literal) ||
        literal.split('/').includes('..') ||
        literal.endsWith('/.'))
        return;
    const file = path.posix.normalize(literal);
    if (path.posix.isAbsolute(file) || !/[.][\w-]+$/.test(file))
        return;
    return { file, only: rule[1].toLowerCase() === 'only' };
}
export function constraints(root, r) {
    const out = [], seen = new Set();
    function add(text, source) {
        const key = source + '\n' + text;
        if (seen.has(key))
            return;
        seen.add(key);
        out.push({
            id: 'C' + (out.length + 1),
            text,
            source,
            status: 'UNVERIFIABLE',
            why: 'Evidence needs review',
            evidence_ref: [],
        });
    }
    for (const q of r.requests)
        if (limits.test(q.text))
            add(q.text, q.id);
    for (const file of ['CLAUDE.md', 'AGENTS.md']) {
        const old = baseFile(root, r.base, file), live = r.head ? baseFile(root, r.head, file) : liveFile(root, file);
        for (const line of new Set([
            ...old.split(/\r?\n/),
            ...live.split(/\r?\n/),
        ])) {
            if (/\b(?:must|never|don['’]t|do not)\b/i.test(line) ||
                /^\s*(?:[-*]\s+)?only\s+(?:touch|edit|change|modify)\b/i.test(line))
                add(line.trim(), file);
        }
    }
    const multiplePrompts = new Set(r.requests.map((q) => q.pid)).size > 1;
    for (const c of out) {
        const rule = fileRule(c.text);
        if (rule) {
            const { file, only } = rule;
            // A later request may extend the allowed scope. The final diff alone has no turn boundary.
            if (only && multiplePrompts && /^R\d+$/.test(c.source))
                continue;
            const prefix = file + '/';
            if (r.rows.some((h) => h.file.startsWith(prefix) || h.oldFile?.startsWith(prefix)))
                continue;
            const hits = r.rows.filter((h) => [h.file, h.oldFile].some((p) => p && (only ? p !== file : p === file)));
            const e = {
                id: 'T' + (r.evidence.filter((e) => e.id[0] === 'T').length + 1),
                text: (only ? 'Git changes outside ' : 'Git comparison for ') +
                    JSON.stringify(file) +
                    ': ' +
                    (hits.map((h) => h.id).join(', ') || (only ? 'none' : 'unchanged')),
            };
            r.evidence.push(e);
            Object.assign(c, {
                status: hits.length ? 'VIOLATED' : 'KEPT',
                why: e.text,
                evidence_ref: [e.id],
            });
        }
    }
    return out;
}
