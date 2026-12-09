import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
function gitBytes(root, args, env = {}, input) {
    const result = spawnSync('git', ['-C', root, ...args], {
        input,
        env: { ...process.env, ...env },
        maxBuffer: 128 * 1024 * 1024,
    });
    if (result.error)
        throw result.error;
    if (result.status !== 0)
        throw Error(result.stderr.toString('utf8').trim() || 'Git command failed');
    return result.stdout;
}
export function git(root, args, env = {}, input) {
    return gitBytes(root, args, env, input).toString('utf8');
}
// Use the real index as input, preserving tracked files that now match ignore rules.
export function snapshot(root, env = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'ledger-index-'));
    try {
        const original = git(root, [
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'index',
        ]).trimEnd();
        const index = path.join(dir, 'index');
        if (existsSync(original))
            copyFileSync(original, index);
        const opts = { ...env, GIT_INDEX_FILE: index };
        // A copied index has a newer timestamp than the original. Reset its stat cache
        // so same-size edits made in the commit's timestamp window cannot disappear.
        if (existsSync(index)) {
            const staged = git(root, ['write-tree'], opts).trim();
            rmSync(index);
            git(root, ['read-tree', staged], opts);
        }
        const files = gitBytes(root, ['ls-files', '-coz', '--exclude-standard'], opts)
            .toString('latin1')
            .split('\0')
            .filter((f) => f && f !== '.ledger' && !f.startsWith('.ledger/'));
        if (files.length)
            git(root, [
                '-c',
                'core.splitIndex=false',
                'add',
                '-A',
                '--pathspec-from-file=-',
                '--pathspec-file-nul',
            ], { ...opts, GIT_LITERAL_PATHSPECS: '1' }, Buffer.from(files.join('\0') + '\0', 'latin1'));
        return git(root, ['write-tree'], opts).trim();
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
export function readDiff(root, base) {
    const tree = git(root, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        base + '^{tree}',
    ]).trim();
    const dir = mkdtempSync(path.join(tmpdir(), 'ledger-objects-'));
    try {
        const source = git(root, [
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'objects',
        ]).trimEnd();
        const env = {
            GIT_OBJECT_DIRECTORY: dir,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: [
                JSON.stringify(source),
                process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
            ]
                .filter(Boolean)
                .join(path.delimiter),
        };
        const current = snapshot(root, env);
        return diffTrees(root, tree, current, env);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
export function diffTrees(root, tree, current, env = {}) {
    const diff = gitBytes(root, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-relative',
        '--output-indicator-new=+',
        '--output-indicator-old=-',
        '--output-indicator-context= ',
        '--ignore-submodules=none',
        '--submodule=short',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--raw',
        '-z',
        '--binary',
        '--full-index',
        '--patch',
        '-U0',
        '--inter-hunk-context=0',
        '--find-renames',
        tree,
        current,
        '--',
        '.',
        ':(top,exclude).ledger/**',
    ], env);
    return parseDiff(diff);
}
export function parseDiff(diff) {
    if (!diff.length)
        return [];
    // Latin-1 maps every byte to one code point. Split Git's NUL-delimited paths
    // and ASCII patch headers before interpreting human-readable text as UTF-8.
    const raw = Buffer.isBuffer(diff)
        ? diff.toString('latin1')
        : Buffer.from(diff).toString('latin1');
    const boundary = raw.indexOf('\0\0');
    if (boundary < 0)
        throw Error('Incomplete Git diff');
    const rawPaths = Buffer.from(raw.slice(0, boundary), 'latin1');
    if (!isUtf8(rawPaths))
        throw Error('Ledger requires UTF-8 filenames to identify hunks unambiguously.');
    const records = rawPaths.toString('utf8').split('\0');
    const patches = raw
        .slice(boundary + 2)
        .split(/^diff --git /m)
        .slice(1);
    const hunks = [];
    let at = 0, patchAt = 0;
    while (at < records.length) {
        const [oldMode, newMode, , , status] = records[at++].slice(1).split(' ');
        const oldFile = records[at++];
        const file = /^[RC]/.test(status) ? records[at++] : oldFile;
        const entry = { file, oldFile, gitStatus: status };
        // A type change has one raw record but *two* patch sections: delete + add.
        const count = status === 'T' ? 2 : 1;
        if (patchAt + count > patches.length)
            throw Error('Incomplete Git patch');
        const bytes = Buffer.from(patches
            .slice(patchAt, patchAt + count)
            .map((p) => 'diff --git ' + p)
            .join(''), 'latin1');
        patchAt += count;
        const isGitlink = oldMode === '160000' || newMode === '160000';
        if (!isUtf8(bytes) || status === 'T' || isGitlink) {
            // Store opaque patches byte-for-byte. Splitting a type transition or
            // transcoding legacy text can corrupt the saved branch or worktree.
            hunks.push({
                ...entry,
                kind: isGitlink
                    ? 'submodule'
                    : status === 'T'
                        ? 'type-change'
                        : 'binary',
                patchEncoding: 'base64',
                patch: bytes.toString('base64'),
            });
            continue;
        }
        const fullPatch = bytes.toString('utf8');
        const patch = fullPatch.slice('diff --git '.length);
        const sections = fullPatch.split(/^(?=@@ -\d)/m);
        let section = 0;
        const lines = patch.split('\n');
        let hunk;
        for (const line of lines) {
            const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
            if (range) {
                hunk = {
                    ...entry,
                    kind: 'text',
                    patch: sections[0] + sections[++section],
                    oldStart: +range[1],
                    oldCount: +(range[2] ?? 1),
                    newStart: +range[3],
                    newCount: +(range[4] ?? 1),
                    added: [],
                    removed: [],
                };
                hunks.push(hunk);
            }
            else if (hunk && line.startsWith('+'))
                hunk.added.push(line.slice(1));
            else if (hunk && line.startsWith('-'))
                hunk.removed.push(line.slice(1));
        }
        if (!hunk || /^[RC]/.test(status) || /^old mode /m.test(patch)) {
            const kind = /^(Binary files |GIT binary patch$)/m.test(patch)
                ? 'binary'
                : /^[RC]/.test(status)
                    ? 'rename'
                    : 'metadata';
            hunks.push({ ...entry, kind, patch: fullPatch });
        }
    }
    if (patchAt !== patches.length)
        throw Error('Git patch and filename counts disagree');
    return hunks.map((h, i) => ({ ...h, id: 'H' + (i + 1) }));
}
