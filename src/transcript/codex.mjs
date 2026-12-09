import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { git } from '../git.mjs';
function splitLines(input) {
    const lines = input.split('\n');
    if (lines.at(-1) === '')
        lines.pop();
    return lines;
}
// Codex apply_patch chunks often use context text in place of line numbers.
// Replay only uniquely located chunks against the baseline and prior successful calls.
function applyPatch(input, cwd, root, base, files, event) {
    const result = [];
    const sections = input.split(/^\*\*\* (Add|Update|Delete) File: /m);
    for (let i = 1; i < sections.length; i += 2) {
        const kind = sections[i], lines = sections[i + 1]
            .replace(/^\*\*\* End Patch[\s\S]*$/m, '')
            .replace(/\n+$/, '');
        const [name, ...body] = lines.split('\n');
        const file = path.relative(root, path.resolve(cwd, name));
        if (!file || file === '..' || file.startsWith('..' + path.sep))
            continue;
        if (!files.has(file)) {
            try {
                files.set(file, splitLines(git(root, ['show', base + ':' + file])));
            }
            catch {
                files.set(file, []);
            }
        }
        const prior = files.get(file);
        if (!prior)
            continue;
        const next = [...prior], groups = [];
        if (kind === 'Delete') {
            groups.push({ old: 1, now: 1, removed: prior, added: [] });
            next.length = 0;
        }
        else if (kind === 'Add') {
            if (prior.length || body.some((s) => !s.startsWith('+'))) {
                files.set(file, null);
                continue;
            }
            const added = body.map((s) => s.slice(1));
            groups.push({ old: 1, now: 1, removed: [], added });
            next.push(...added);
        }
        else {
            const chunks = [];
            let chunk;
            for (const line of body) {
                if (line.startsWith('*** Move to:')) {
                    files.set(file, null);
                    break;
                }
                if (line.startsWith('@@')) {
                    chunk = [];
                    chunks.push(chunk);
                    continue;
                }
                if (line.startsWith('*** End of File'))
                    continue;
                if (!chunk) {
                    chunk = [];
                    chunks.push(chunk);
                }
                chunk.push(line);
            }
            if (!files.get(file))
                continue;
            let floor = 0;
            for (const lines of chunks) {
                const old = lines
                    .filter((s) => !s.startsWith('+'))
                    .map((s) => s.slice(1));
                const offsets = [];
                for (let j = floor; j <= next.length - old.length; j++)
                    if (old.every((s, k) => next[j + k] === s))
                        offsets.push(j);
                if (offsets.length !== 1) {
                    files.set(file, null);
                    break;
                }
                let pos = offsets[0], part;
                for (const line of lines) {
                    if (line[0] === ' ') {
                        pos++;
                        part = undefined;
                        continue;
                    }
                    if (!part) {
                        part = { old: pos + 1, now: pos + 1, added: [], removed: [] };
                        groups.push(part);
                    }
                    if (line[0] === '-') {
                        part.removed.push(line.slice(1));
                        next.splice(pos, 1);
                    }
                    else if (line[0] === '+') {
                        part.added.push(line.slice(1));
                        next.splice(pos++, 0, line.slice(1));
                    }
                }
                floor = pos;
            }
        }
        if (files.get(file) !== null) {
            files.set(file, next);
            if (groups.length)
                result.push({ ...event, file, groups });
        }
    }
    return result;
}
export async function readCodex(filename, root, base) {
    const s = {
        requests: new Map(),
        edits: [],
        commands: [],
        reads: [],
        projects: new Set(),
        malformed: 0,
    };
    const calls = new Map(), files = new Map();
    let cwd = root, pid, turn = 'initial', order = 0, lastTurn, lastText;
    for await (const line of createInterface({
        input: fs.createReadStream(filename, 'utf8'),
        crlfDelay: Infinity,
    })) {
        if (!line.trim())
            continue;
        let row;
        try {
            row = JSON.parse(line);
        }
        catch {
            s.malformed++;
            continue;
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            s.malformed++;
            continue;
        }
        const p = row.payload;
        if (!p)
            continue;
        if (row.type === 'session_meta' || row.type === 'turn_context') {
            if (p.cwd) {
                cwd = path.resolve(root, p.cwd);
                s.projects.add(cwd);
            }
            if (p.turn_id)
                turn = p.turn_id;
        }
        let text;
        if (row.type === 'event_msg' && p.type === 'user_message')
            text = p.message;
        if (row.type === 'response_item' && p.role === 'user')
            text = p.content
                ?.filter((b) => b.type === 'input_text')
                .map((b) => b.text)
                .join('\n');
        if (text &&
            !/^(?:<environment_context>|<subagent_notification>|# AGENTS\.md instructions for )/.test(text.trim())) {
            if (lastTurn !== turn || lastText !== text) {
                pid = p.id || turn + '-' + order;
                s.requests.set(pid, text);
                lastTurn = turn;
                lastText = text;
            }
        }
        const event = {
            pid,
            order: order++,
            time: row.timestamp || '',
            side: false,
        };
        if (row.type !== 'response_item')
            continue;
        if (['function_call', 'custom_tool_call'].includes(p.type) && p.call_id)
            calls.set(p.call_id, { p, event, cwd });
        if (!['function_call_output', 'custom_tool_call_output'].includes(p.type))
            continue;
        const call = calls.get(p.call_id);
        if (!call)
            continue;
        calls.delete(p.call_id);
        let output = p.output;
        if (typeof output === 'string')
            try {
                output = JSON.parse(output);
            }
            catch { }
        const success = output?.metadata?.exit_code === 0 ||
            output?.exit_code === 0 ||
            (typeof output === 'string' &&
                /^(?:Success\. Updated the following files:|Process exited with code 0\b)/m.test(output));
        if (!success)
            continue;
        if (call.p.name === 'apply_patch' && typeof call.p.input === 'string')
            s.edits.push(...applyPatch(call.p.input, call.cwd, root, base, files, call.event));
        if (['exec_command', 'shell_command', 'shell'].includes(call.p.name)) {
            let args;
            try {
                args = JSON.parse(call.p.arguments);
            }
            catch {
                continue;
            }
            const command = args.cmd ?? args.command;
            if (command)
                s.commands.push({
                    ...call.event,
                    id: 'B' + (s.commands.length + 1),
                    command: Array.isArray(command) ? command.join(' ') : command,
                });
        }
    }
    return s;
}
