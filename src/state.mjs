import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, snapshot } from './git.mjs';
import { sessionKey } from './transcript/claude.mjs';
export function stateDir(root, transcript) {
    const parent = path.join(root, '.ledger');
    const session = path.join(parent, sessionKey(transcript));
    for (const dir of [parent, session]) {
        const st = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (st && !st.isDirectory())
            throw Error('Ledger state needs a real directory: ' + dir);
    }
    return session;
}
function openRegular(file, flags) {
    const prior = fs.lstatSync(file, { throwIfNoEntry: false });
    if (prior && !prior.isFile())
        throw Error('Expected a regular file: ' + file);
    const fd = fs.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || (flags & fs.constants.O_APPEND && st.nlink !== 1)) {
            throw Error('Expected a regular, unshared file: ' + file);
        }
        return fd;
    }
    catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}
export function readStateFile(file, encoding = 'utf8') {
    const fd = openRegular(file, fs.constants.O_RDONLY);
    try {
        return fs.readFileSync(fd, encoding);
    }
    finally {
        fs.closeSync(fd);
    }
}
export function appendStateFile(file, data) {
    const { O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
    const fd = openRegular(file, O_WRONLY | O_APPEND | O_CREAT);
    try {
        fs.writeFileSync(fd, data);
    }
    finally {
        fs.closeSync(fd);
    }
}
export function atomic(file, data) {
    const tmp = file + '.' + randomUUID();
    try {
        fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, file);
    }
    finally {
        fs.rmSync(tmp, { force: true });
    }
}
export function prepare(root, transcript) {
    const dir = stateDir(root, transcript);
    if (git(root, ['ls-files', '-z', '--', '.ledger']).length)
        throw Error('The .ledger state path contains tracked files');
    const exclude = git(root, [
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'info/exclude',
    ]).trimEnd();
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const contents = fs.existsSync(exclude) ? readStateFile(exclude) : '';
    if (!contents.split(/\r?\n/).includes('/.ledger/'))
        appendStateFile(exclude, '\n/.ledger/\n');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}
export function start(root, transcript) {
    const dir = prepare(root, transcript), file = path.join(dir, 'base.json');
    if (fs.existsSync(file)) {
        const saved = JSON.parse(readStateFile(file));
        // A prior run may have been interrupted after saving the baseline but
        // before pinning it against Git garbage collection.
        git(root, [
            'update-ref',
            'refs/ledger/bases/' + sessionKey(transcript),
            saved.tree,
        ]);
        return saved;
    }
    let head = null;
    try {
        head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
    }
    catch {
        /* unborn branch */
    }
    const base = { head, tree: snapshot(root), transcript };
    const temp = path.join(dir, randomUUID());
    try {
        fs.writeFileSync(temp, JSON.stringify(base), { mode: 0o600 });
        try {
            fs.linkSync(temp, file);
        }
        catch (e) {
            if (e.code !== 'EEXIST')
                throw e;
        }
        const saved = JSON.parse(readStateFile(file));
        git(root, [
            'update-ref',
            'refs/ledger/bases/' + sessionKey(transcript),
            saved.tree,
        ]);
        return saved;
    }
    finally {
        fs.rmSync(temp, { force: true });
    }
}
