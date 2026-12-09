import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { git, readDiff } from './git.mjs';
import { classify } from './hunks.mjs';
import { atomic, stateDir, readStateFile } from './state.mjs';
import { markdown } from './render.mjs';
import { message } from './types.mjs';
export async function confirm(yes) {
    if (yes)
        return;
    if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw Error('Pass --yes to confirm outside an interactive terminal');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        if ((await rl.question('Proceed? [y/N] ')).toLowerCase() !== 'y')
            throw Error('Cancelled');
    }
    finally {
        rl.close();
    }
}
export function checkCurrent(root, r) {
    const current = classify(readDiff(root, r.base), root);
    if (current.length !== r.rows.length ||
        current.some((h, i) => h.fingerprint !== r.rows[i].fingerprint))
        throw Error('The diff has changed. Run ledger again before taking action.');
    for (const [i, h] of current.entries())
        Object.assign(r.rows[i], h);
}
function selectedPatch(rows, selected, reverse = false) {
    const chunks = [];
    for (const file of new Set(selected.map((h) => h.file))) {
        const all = rows.filter((h) => h.file === file), pick = selected.filter((h) => h.file === file);
        const meta = all.find((h) => h.kind !== 'text');
        if (meta) {
            if (all.length !== pick.length)
                throw Error('Metadata and content changes to ' + file + ' must move together');
            chunks.push(Buffer.from(meta.patch, meta.patchEncoding || 'utf8'));
        }
        else {
            const first = pick[0].patch;
            chunks.push(Buffer.from(first.slice(0, first.search(/^@@ -/m))));
            let offset = 0;
            for (const h of pick) {
                // A partial patch omits the line shifts introduced by unselected hunks.
                // Anchor forwards at the base coordinate and backwards at the worktree coordinate.
                const oldIndex = h.oldStart - (h.oldCount ? 1 : 0);
                const newIndex = h.newStart - (h.newCount ? 1 : 0);
                const oldStart = reverse
                    ? newIndex + offset + (h.oldCount ? 1 : 0)
                    : h.oldStart;
                const newStart = reverse
                    ? h.newStart
                    : oldIndex + offset + (h.newCount ? 1 : 0);
                const body = h.patch.slice(h.patch.search(/^@@ -/m));
                chunks.push(Buffer.from(body.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/, '@@ -' +
                    oldStart +
                    ',' +
                    h.oldCount +
                    ' +' +
                    newStart +
                    ',' +
                    h.newCount +
                    ' @@')));
                offset += reverse ? h.oldCount - h.newCount : h.newCount - h.oldCount;
            }
        }
    }
    return Buffer.concat(chunks);
}
function commit(root, tree, parent, message) {
    const ident = git(root, ['var', 'GIT_COMMITTER_IDENT'])
        .replace(/>.*$/s, '>')
        .trim();
    return git(root, ['commit-tree', tree, ...(parent ? ['-p', parent] : [])], {}, message + '\n\nSigned-off-by: ' + ident + '\n').trim();
}
export async function action(cmd, root, transcript, args, yes) {
    const dir = stateDir(root, transcript), file = path.join(dir, 'report.json');
    if (!fs.existsSync(file))
        throw Error('Run ledger first');
    const lock = path.join(dir, 'action.lock');
    fs.mkdirSync(lock);
    try {
        const r = JSON.parse(readStateFile(file));
        checkCurrent(root, r);
        const selected = cmd === 'split'
            ? r.rows.filter((h) => h.status === 'UNTRACED')
            : r.rows.filter((h) => h.id === args[0]);
        if (!selected.length)
            throw Error(cmd === 'split' ? 'No judged UNTRACED hunks' : 'Unknown hunk ID');
        if (cmd === 'accept') {
            const reason = args.slice(1).join(' ').trim();
            if (!reason)
                throw Error('Supply an acceptance reason');
            const dst = path.join(dir, 'accepted.json'), a = fs.existsSync(dst) ? JSON.parse(readStateFile(dst)) : {};
            const h = selected[0];
            a[r.base + ':' + h.fingerprint] = reason;
            atomic(dst, JSON.stringify(a));
            Object.assign(h, { status: 'TRACED-BY-HUMAN', why: reason });
            atomic(file, JSON.stringify(r));
            atomic(path.join(dir, 'ledger.md'), markdown(r));
            return h.id + ' accepted';
        }
        if (git(root, ['diff', '--cached', '--name-only', '-z']))
            throw Error('Index is dirty');
        if (selected.some((h) => h.kind === 'submodule')) {
            throw Error('A gitlink records a commit, not the nested worktree. Review this change in the submodule.');
        }
        const patch = selectedPatch(r.rows, selected, true);
        console.log(patch.toString('utf8').replace(/[\u001b\u0007]/g, '?'));
        await confirm(yes);
        checkCurrent(root, r);
        if (git(root, ['diff', '--cached', '--name-only', '-z']))
            throw Error('Index is dirty');
        const apply = ['apply', '--unidiff-zero', '--whitespace=nowarn'];
        git(root, [...apply, '--check', '-R'], {}, patch);
        let branch;
        if (cmd === 'split') {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-split-'));
            try {
                const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
                let parent = r.parent;
                const branchBase = (parent || r.base);
                if (parent) {
                    const paths = [
                        ...new Set(selected.flatMap((h) => [h.file, h.oldFile])),
                    ];
                    const preExisting = git(root, ['diff', '--name-only', '-z', parent, r.base, '--', ...paths], { GIT_LITERAL_PATHSPECS: '1' });
                    if (preExisting)
                        throw Error('Selected paths had pre-session edits. Split would copy unrelated work onto the branch.');
                }
                git(root, ['read-tree', branchBase], env);
                git(root, [...apply, '--cached'], env, selectedPatch(r.rows, selected));
                const tree = git(root, ['write-tree'], env).trim();
                if (!parent) {
                    const empty = git(root, ['mktree'], {}, '').trim();
                    if (r.base !== empty)
                        throw Error('Splitting a nonempty baseline needs a base commit. Supply --base COMMIT.');
                }
                const id = commit(root, tree, parent, 'Preserve untraced ledger hunks');
                branch =
                    'ledger/untraced-' + Date.now() + '-' + randomUUID().slice(0, 8);
                git(root, ['update-ref', 'refs/heads/' + branch, id, '']);
            }
            finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
        try {
            git(root, [...apply, '-R'], {}, patch);
        }
        catch (e) {
            throw Error((branch ? 'Changes preserved on ' + branch + '. ' : '') + message(e));
        }
        return branch
            ? 'Moved ' +
                selected.length +
                (selected.length === 1 ? ' hunk to ' : ' hunks to ') +
                branch
            : 'Reverted ' + selected[0].id;
    }
    finally {
        fs.rmdirSync(lock);
    }
}
