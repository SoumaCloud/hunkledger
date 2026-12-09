import { isText } from './types.mjs';
// Walk each final line backwards through tool patches. Context lines never count as edits.
function origin(pos, text, edits, deletion) {
    for (let i = edits.length - 1; i >= 0; i--) {
        const edit = edits[i];
        let delta = 0;
        for (const group of edit.groups) {
            if (pos < group.now)
                break;
            if (deletion && pos === group.now && group.removed.includes(text))
                return edit;
            if (!deletion && pos < group.now + group.added.length) {
                return group.added[pos - group.now] === text ? edit : undefined;
            }
            delta += group.removed.length - group.added.length;
        }
        pos += delta;
    }
}
function reconstructsBefore(hunk, edits) {
    let start = hunk.newStart + (hunk.added.length ? 0 : 1);
    let lines = [...hunk.added];
    for (const edit of [...edits].reverse()) {
        for (const group of [...edit.groups].reverse()) {
            const end = group.now + group.added.length;
            if (end < start || (end === start && group.added.length)) {
                start += group.removed.length - group.added.length;
                continue;
            }
            const offset = group.now - start;
            if (offset > lines.length ||
                (offset === lines.length && group.added.length))
                continue;
            if (offset < 0 || offset + group.added.length > lines.length)
                return false;
            if (group.added.some((line, i) => lines[offset + i] !== line))
                return false;
            lines.splice(offset, group.added.length, ...group.removed);
        }
    }
    return (lines.length === hunk.removed.length &&
        lines.every((line, i) => line === hunk.removed[i]));
}
export function attribute(hunk, session) {
    const edits = session.edits.filter((e) => e.file === hunk.file);
    let matches = [];
    if (isText(hunk)) {
        if (hunk.added.length) {
            matches = hunk.added.map((line, i) => origin(hunk.newStart + i, line, edits, false));
        }
        else {
            matches = hunk.removed.map((line) => origin(hunk.newStart + 1, line, edits, true));
        }
    }
    const last = matches
        .filter((e) => !!e)
        .sort((a, b) => a.time.localeCompare(b.time) || a.order - b.order)
        .at(-1);
    const complete = matches.length > 0 &&
        matches.every(Boolean) &&
        isText(hunk) &&
        reconstructsBefore(hunk, edits);
    const status = complete
        ? session.requests.has(last.pid)
            ? 'ATTRIBUTED'
            : 'UNKNOWN-PROMPT'
        : 'OFF-BOOK';
    return {
        ...hunk,
        provenance: status,
        pid: last?.pid,
        partial: !!last && !complete,
        modified: matches.some((e) => e?.modified),
        side: matches.some((e) => e?.side),
        candidates: status === 'OFF-BOOK' ? session.commands.map((b) => b.id) : [],
    };
}
