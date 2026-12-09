import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { git } from './git.mjs';
import { readSession, sentences, sessionDirectory, } from './transcript/claude.mjs';
import { stateDir } from './state.mjs';
import { classify } from './hunks.mjs';
import { reconcile, packet } from './judge.mjs';
export function fileMentioned(file, text) {
    const name = path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![\\w.-])' + name + '(?![\\w.-])', 'i').test(text || '');
}
function changeSize(g) {
    return g.added.length + g.removed.length;
}
export async function stats(root, opts) {
    const projects = opts['projects-dir'] || path.join(os.homedir(), '.claude/projects');
    const roots = new Map();
    const files = [];
    if (fs.existsSync(projects))
        for (const d of fs.readdirSync(projects, { withFileTypes: true })) {
            if (!d.isDirectory())
                continue;
            for (const f of fs.readdirSync(path.join(projects, d.name)))
                if (f.endsWith('.jsonl'))
                    files.push(path.join(projects, d.name, f));
        }
    const sample = Number(opts.sample ?? 5);
    if (!Number.isSafeInteger(sample) || sample < 1)
        throw Error('--sample must be a positive integer');
    const totals = {
        sessions: 0,
        lines: 0,
        unmentionedUnread: 0,
        unknownPromptLines: 0,
        savedSessions: 0,
        savedHunks: 0,
        offBookHunks: 0,
        attempted: 0,
        judgedSessions: 0,
        judgedHunks: 0,
        untraced: 0,
        skippedRows: 0,
    };
    // Deterministic ordering makes the judgement sample reproducible.
    for (const f of files.sort()) {
        const cwd = await sessionDirectory(f);
        if (!cwd || (cwd !== root && !cwd.startsWith(root + path.sep)))
            continue;
        if (!roots.has(cwd)) {
            try {
                roots.set(cwd, git(cwd, ['rev-parse', '--show-toplevel']).trimEnd());
            }
            catch {
                roots.set(cwd, null);
            }
        }
        if (roots.get(cwd) !== root)
            continue;
        const s = await readSession(f, root);
        totals.sessions++;
        totals.skippedRows += s.malformed;
        for (const edit of s.edits) {
            const size = edit.groups.reduce((n, g) => n + changeSize(g), 0);
            const prompt = s.requests.get(edit.pid);
            if (!prompt) {
                totals.unknownPromptLines += size;
                continue;
            }
            totals.lines += size;
            const priorRead = s.reads.some((r) => r.file === edit.file &&
                (r.time < edit.time ||
                    (r.time === edit.time && r.order < edit.order)));
            if (!priorRead && !fileMentioned(edit.file, prompt))
                totals.unmentionedUnread += size;
        }
        const saved = path.join(stateDir(root, f), 'report.json');
        if (fs.existsSync(saved)) {
            const r = JSON.parse(fs.readFileSync(saved, 'utf8'));
            totals.savedSessions++;
            totals.savedHunks += r.rows.length;
            totals.offBookHunks += r.rows.filter((h) => h.provenance === 'OFF-BOOK').length;
        }
        if (opts.judge && totals.attempted < sample && s.edits.length) {
            // Logged patch groups, not Git hunks: they have no patch text, and IDs are set below.
            const rows = s.edits.flatMap((e) => e.groups.map((g) => ({
                kind: 'text',
                pid: e.pid,
                file: e.file,
                oldFile: e.file,
                oldStart: g.old,
                newStart: g.now,
                added: g.added,
                removed: g.removed,
                provenance: 'tool log',
            })));
            rows.forEach((h, i) => (h.id = 'H' + (i + 1)));
            classify(rows, null);
            const p = packet({
                requests: sentences(s.requests),
                rows,
                constraints: [],
                evidence: [],
            });
            if (!p.hunks.length)
                continue;
            totals.attempted++;
            const result = reconcile(p);
            if (result.verdict) {
                totals.judgedSessions++;
                totals.judgedHunks += p.hunks.length;
                totals.untraced += result.verdict.hunks.filter((h) => h.status === 'UNTRACED').length;
            }
        }
    }
    return totals;
}
export function describeStats(s) {
    const percent = (n, d) => d ? ((100 * n) / d).toFixed(1) + '%' : 'unavailable';
    const lines = [
        s.sessions +
            ' sessions · ' +
            s.unmentionedUnread +
            '/' +
            s.lines +
            ' recorded line changes (' +
            percent(s.unmentionedUnread, s.lines) +
            ') in files neither named in the causing prompt nor read earlier in the session.',
        s.unknownPromptLines + ' line changes lacked a resolvable prompt.',
        s.savedSessions
            ? 'OFF-BOOK: ' +
                s.offBookHunks +
                '/' +
                s.savedHunks +
                ' hunks (' +
                percent(s.offBookHunks, s.savedHunks) +
                ') across ' +
                s.savedSessions +
                ' saved diff audits.'
            : 'OFF-BOOK share unavailable. Historical transcripts alone lack the working-tree diff.',
    ];
    if (s.attempted)
        lines.push('Judged ' +
            s.judgedSessions +
            '/' +
            s.attempted +
            ' sampled sessions: ' +
            s.untraced +
            '/' +
            s.judgedHunks +
            ' non-mechanical logged patch groups UNTRACED (' +
            percent(s.untraced, s.judgedHunks) +
            ').');
    if (s.skippedRows)
        lines.push('Skipped malformed rows: ' + s.skippedRows);
    return lines.join('\n');
}
