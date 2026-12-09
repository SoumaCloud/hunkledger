import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { digest } from './hunks.mjs';
import { message } from './types.mjs';
const guide = fs
    .readFileSync(new URL('../agents/reconciler.md', import.meta.url), 'utf8')
    .split('---')
    .at(-1)
    .trim();
export function packet(report) {
    const data = {
        requests: report.requests.map(({ id, text }) => ({ id, text })),
        hunks: report.rows
            .filter((h) => !h.mechanical)
            .map((h) => ({
            id: h.id,
            file: h.file,
            oldFile: h.oldFile,
            kind: h.kind,
            oldStart: h.oldStart,
            newStart: h.newStart,
            added: h.added,
            removed: h.removed,
            provenance: h.provenance,
            prompt: report.requests.filter((r) => r.pid === h.pid).map((r) => r.id),
        })),
        constraints: report.constraints.map(({ id, text, source, status, evidence_ref }) => ({
            id,
            text,
            source,
            ...(status === 'KEPT' || status === 'VIOLATED'
                ? { verified: { status, evidence_ref } }
                : {}),
        })),
        evidence: report.evidence,
    };
    return {
        packetId: digest(report.base
            ? [data, report.base, report.rows.map((h) => h.fingerprint)]
            : data),
        ...data,
    };
}
/** Check an untrusted model answer against the packet it was asked about. */
export function validate(p, v) {
    const exact = (value, keys) => value &&
        Object.keys(value).length === keys.length &&
        keys.every((k) => Object.hasOwn(value, k));
    if (!exact(v, ['packetId', 'hunks', 'constraints']) ||
        v.packetId !== p.packetId)
        throw Error('Verdict packet ID differs from the current audit');
    const check = (expected, actual, valid) => {
        const ids = new Set(expected.map((x) => x.id));
        if (!Array.isArray(actual) || actual.length !== ids.size)
            throw Error('Incomplete verdict');
        for (const row of actual) {
            if (!row ||
                !ids.delete(row.id) ||
                typeof row.why !== 'string' ||
                !row.why.trim() ||
                !valid(row))
                throw Error('Invalid verdict or unresolved reference for ' + row?.id);
        }
    };
    const reqs = new Set(p.requests.map((r) => r.id));
    check(p.hunks, v.hunks, (h) => exact(h, ['id', 'status', 'why', 'req_id']) &&
        ((h.status === 'TRACED' && reqs.has(h.req_id)) ||
            (h.status === 'UNTRACED' && h.req_id === null)));
    const refs = new Set([...p.hunks, ...p.evidence].map((x) => x.id));
    check(p.constraints, v.constraints, (c) => exact(c, ['id', 'status', 'why', 'evidence_ref']) &&
        ['KEPT', 'VIOLATED', 'UNVERIFIABLE'].includes(c.status) &&
        Array.isArray(c.evidence_ref) &&
        (c.status === 'UNVERIFIABLE' || c.evidence_ref.length > 0) &&
        c.evidence_ref.every((r) => refs.has(r)));
    for (const { id, verified } of p.constraints) {
        if (!verified)
            continue;
        const row = v.constraints.find((c) => c.id === id);
        if (row.status !== verified.status ||
            !verified.evidence_ref.every((ref) => row.evidence_ref.includes(ref))) {
            throw Error('Verdict conflicts with verified Git evidence for ' + id);
        }
    }
    return v;
}
export function invoke(p) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-judge-'));
    try {
        const options = {
            cwd: dir,
            input: JSON.stringify(p),
            encoding: 'utf8',
            timeout: 90000,
            maxBuffer: 8 * 1024 * 1024,
        };
        let r = process.env.LEDGER_JUDGE === 'codex'
            ? { error: { code: 'ENOENT' } }
            : spawnSync('claude', [
                '-p',
                '--bare',
                '--no-session-persistence',
                '--tools',
                '',
                '--system-prompt',
                guide,
            ], options);
        if (r.error?.code === 'ENOENT') {
            r = spawnSync('codex', [
                'exec',
                '--ephemeral',
                '--ignore-user-config',
                '--ignore-rules',
                '--sandbox',
                'read-only',
                '--skip-git-repo-check',
                '-o',
                'answer.json',
                '-',
            ], { ...options, input: guide + '\n' + options.input });
            if (r.status === 0)
                return fs.readFileSync(path.join(dir, 'answer.json'), 'utf8');
        }
        if (r.status !== 0)
            throw Error(r.error?.code || 'Model CLI exited unsuccessfully');
        return r.stdout;
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
export function reconcile(p, call = invoke) {
    let error;
    for (let i = 0; i < 2; i++) {
        try {
            return { verdict: validate(p, JSON.parse(call(p))) };
        }
        catch (e) {
            error = message(e);
        }
    }
    return { warning: 'Deterministic output only. ' + error };
}
