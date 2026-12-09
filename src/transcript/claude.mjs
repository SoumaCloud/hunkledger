import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
function changes(patch) {
    const parts = [];
    let old = patch.oldStart, now = patch.newStart, group;
    for (const line of patch.lines) {
        if (line[0] === '\\')
            continue;
        if (line[0] === ' ') {
            old++;
            now++;
            group = undefined;
            continue;
        }
        if (!['+', '-'].includes(line[0]))
            continue;
        if (!group) {
            group = {
                old: Math.max(1, old),
                now: Math.max(1, now),
                added: [],
                removed: [],
            };
            parts.push(group);
        }
        if (line[0] === '+') {
            group.added.push(line.slice(1));
            now++;
        }
        else {
            group.removed.push(line.slice(1));
            old++;
        }
    }
    return parts;
}
function humanText(row) {
    if (row.type !== 'user' ||
        row.isSidechain ||
        row.isMeta ||
        row.isCompactSummary ||
        row.toolUseResult ||
        row.promptSource === 'system' ||
        (row.origin && row.origin.kind !== 'human'))
        return;
    const c = row.message?.content;
    if (typeof c === 'string')
        return c;
    if (Array.isArray(c) && !c.some((x) => x.type === 'tool_result')) {
        return c
            .filter((x) => x.type === 'text')
            .map((x) => x.text)
            .join('\n');
    }
}
function isLedgerInspection(command) {
    // The packet command itself lands in the transcript after the packet is built.
    // Exclude only single, read-only CLI invocations so they cannot invalidate their own verdict.
    if (/[;&|<>\n`]/.test(command) || command.includes('$('))
        return false;
    return /^\s*(?:(?:hunk)?ledger|node\s+(?:"[^"]*\/bin\/ledger\.mjs"|'[^']*\/bin\/ledger\.mjs'|[^\s]+\/bin\/ledger\.mjs))\s+(?:packet|run|stats)(?:\s|$)/.test(command);
}
export async function sessionDirectory(file) {
    const stream = fs.createReadStream(file, 'utf8');
    try {
        for await (const line of createInterface({
            input: stream,
            crlfDelay: Infinity,
        })) {
            let row;
            try {
                row = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (typeof row?.cwd === 'string' && path.isAbsolute(row.cwd))
                return row.cwd;
        }
    }
    finally {
        stream.destroy();
    }
}
export async function readSession(filename, root) {
    const requests = new Map(), edits = [], commands = [], reads = [], projects = new Set();
    const agentPrompts = new Map(), uuidPrompts = new Map(), versions = new Set();
    let malformed = 0, seq = 0;
    async function load(file, sideId) {
        const calls = new Map();
        let parentPrompt = agentPrompts.get(sideId);
        const input = fs.createReadStream(file, 'utf8');
        for await (const line of createInterface({ input, crlfDelay: Infinity })) {
            if (!line.trim())
                continue;
            let row;
            try {
                row = JSON.parse(line);
            }
            catch {
                malformed++;
                continue;
            }
            if (!row || typeof row !== 'object' || Array.isArray(row)) {
                malformed++;
                continue;
            }
            if (row.version)
                versions.add(row.version);
            if (!sideId && row.cwd)
                projects.add(path.resolve(root, row.cwd));
            if (sideId && row.parentLastUuid)
                parentPrompt ??= uuidPrompts.get(row.parentLastUuid);
            const pid = parentPrompt || row.promptId;
            if (pid && row.uuid)
                uuidPrompts.set(row.uuid, pid);
            const text = sideId ? undefined : humanText(row);
            if (text && pid && !requests.has(pid))
                requests.set(pid, text);
            const blocks = Array.isArray(row.message?.content)
                ? row.message.content
                : [];
            const meta = {
                pid,
                order: seq++,
                time: row.timestamp || '',
                side: Boolean(sideId || row.isSidechain),
            };
            for (const b of blocks) {
                if (b.type === 'tool_use')
                    calls.set(b.id, { name: b.name, input: b.input || {}, pid });
                if (b.type !== 'tool_result' || b.is_error)
                    continue;
                const call = calls.get(b.tool_use_id);
                if (!call)
                    continue;
                const result = row.toolUseResult;
                const cwd = path.resolve(root, row.cwd || '.');
                const event = { ...meta, pid: pid || call.pid };
                if (result?.agentId && event.pid)
                    agentPrompts.set(result.agentId, event.pid);
                if (call.name === 'Bash' && typeof call.input.command === 'string') {
                    if (isLedgerInspection(call.input.command))
                        continue;
                    commands.push({ ...event, command: call.input.command });
                    continue;
                }
                const filePath = result?.filePath || call.input.file_path;
                if (!filePath)
                    continue;
                const rel = path.relative(root, path.resolve(cwd, filePath));
                if (rel === '..' || rel.startsWith('..' + path.sep))
                    continue;
                if (call.name === 'Read') {
                    reads.push({ ...event, file: rel });
                    continue;
                }
                if (!['Edit', 'Write', 'MultiEdit'].includes(call.name) || !result)
                    continue;
                let groups = (Array.isArray(result.structuredPatch) ? result.structuredPatch : [])
                    .filter((p) => Array.isArray(p?.lines) &&
                    Number.isInteger(p.newStart) &&
                    Number.isInteger(p.oldStart))
                    .flatMap(changes);
                if (!groups.length &&
                    result.type === 'create' &&
                    typeof result.content === 'string') {
                    const added = result.content.split('\n');
                    if (added.at(-1) === '')
                        added.pop();
                    groups = [{ old: 1, now: 1, removed: [], added }];
                }
                if (groups.length)
                    edits.push({
                        ...event,
                        file: rel,
                        groups,
                        modified: !!result.userModified,
                    });
            }
        }
    }
    await load(filename);
    const dir = path.join(path.dirname(filename), path.basename(filename, '.jsonl'), 'subagents');
    if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir).sort()) {
            if (/^agent-.+\.jsonl$/.test(name))
                await load(path.join(dir, name), name.slice(6, -6));
        }
    }
    const compare = (a, b) => a.time.localeCompare(b.time) || a.order - b.order;
    edits.sort(compare);
    commands.sort(compare);
    reads.sort(compare);
    commands.forEach((cmd, i) => (cmd.id = 'B' + (i + 1)));
    return { requests, edits, commands, reads, projects, versions, malformed };
}
export function sentences(requests) {
    const out = [];
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    for (const [pid, prompt] of requests) {
        for (const line of prompt.split(/\r?\n/)) {
            for (const { segment } of segmenter.segment(line)) {
                if (segment.trim())
                    out.push({ id: 'R' + (out.length + 1), pid, text: segment.trim() });
            }
        }
    }
    return out;
}
export function sessionKey(file) {
    return createHash('sha256')
        .update(path.resolve(file))
        .digest('hex')
        .slice(0, 24);
}
