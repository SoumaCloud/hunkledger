#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { git } from '../src/git.mjs';
import { stats, describeStats } from '../src/stats.mjs';
import { start, stateDir, atomic, readStateFile } from '../src/state.mjs';
import { action, confirm, checkCurrent } from '../src/actions.mjs';
import { audit } from '../src/audit.mjs';
import { markdown, htmlReport, redact } from '../src/render.mjs';
import { failPolicy, gateFailure } from '../src/gate.mjs';
import { message } from '../src/types.mjs';
const usage = `ledger — audit requests against Git changes

  ledger start --transcript FILE           Capture the session baseline
  ledger run [--no-judge] [--html|--json]  Audit the current diff
  ledger run --fail-on findings|incomplete Set exit code 2 when the audit trips the gate
  ledger packet                           Print fresh-context reconciler input
  ledger run --verdict FILE               Apply a validated judgment
  ledger accept H4 "reason"               Record a human override
  ledger revert H4 [--yes]                Reverse a reviewed hunk
  ledger split [--yes]                    Preserve untraced hunks on a branch
  ledger note [--yes]                     Preview and save a redacted Git note
  ledger stats [--judge] [--sample N]     Summarize prior Claude Code sessions

Use --repo DIR to choose a repository, --transcript FILE or --session ID to
select a session, and --base REV for a retrospective audit.`;
function resolveSession(root, opts) {
    if (opts.transcript)
        return path.resolve(opts.transcript);
    const dir = path.dirname(stateDir(root, ''));
    const sessions = fs.existsSync(dir)
        ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
            if (!entry.isDirectory())
                return [];
            const id = entry.name;
            const metadata = ['base.json', 'report.json']
                .map((name) => path.join(dir, id, name))
                .find((file) => fs.existsSync(file));
            if (!metadata)
                return [];
            const { transcript } = JSON.parse(readStateFile(metadata));
            return !opts.session ||
                path.basename(transcript, '.jsonl') === opts.session
                ? [transcript]
                : [];
        })
        : [];
    if (sessions.length !== 1)
        throw Error('Select a session with --transcript FILE or --session ID');
    return sessions[0];
}
try {
    const { values: o, positionals: [cmd, ...args], } = parseArgs({
        allowPositionals: true,
        options: {
            repo: { type: 'string' },
            base: { type: 'string' },
            agent: { type: 'string' },
            transcript: { type: 'string' },
            session: { type: 'string' },
            verdict: { type: 'string' },
            'fail-on': { type: 'string' },
            'no-judge': { type: 'boolean' },
            html: { type: 'boolean' },
            judge: { type: 'boolean' },
            sample: { type: 'string' },
            'projects-dir': { type: 'string' },
            yes: { type: 'boolean' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            version: { type: 'boolean', short: 'v' },
        },
    });
    if (o.version) {
        const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        console.log(pkg.name + ' ' + pkg.version);
    }
    else if (!cmd || o.help)
        console.log(usage);
    else {
        const options = {
            start: [],
            run: ['base', 'agent', 'verdict', 'no-judge', 'judge', 'html', 'json', 'fail-on'],
            packet: ['base', 'agent', 'json'],
            split: ['yes'],
            revert: ['yes'],
            accept: [],
            note: ['yes'],
            stats: ['sample', 'projects-dir', 'judge', 'json'],
        };
        if (!Object.hasOwn(options, cmd))
            throw Error('Unknown command ' + cmd + '. See --help.');
        const allowed = [
            'repo',
            ...options[cmd],
            ...(cmd === 'stats' ? [] : ['session', 'transcript']),
        ];
        for (const key of Object.keys(o))
            if (!allowed.includes(key))
                throw Error('--' + key + ' does not apply to ' + cmd);
        if (o.session && o.transcript)
            throw Error('Choose either --session or --transcript');
        if (o['no-judge'] && (o.verdict || o.judge))
            throw Error('Choose one judgment mode');
        if (o.agent && !['claude', 'codex'].includes(o.agent))
            throw Error('--agent expects claude or codex');
        const policy = failPolicy(o['fail-on']);
        if (cmd === 'revert' || cmd === 'accept') {
            if (!/^H[1-9]\d*$/.test(args[0] || ''))
                throw Error(cmd + ' needs a hunk ID such as H1');
            if (cmd === 'revert' && args.length !== 1)
                throw Error('revert takes exactly one hunk ID');
            if (cmd === 'accept' && !args.slice(1).join(' ').trim())
                throw Error('Supply an acceptance reason');
        }
        else if (args.length)
            throw Error(cmd + ' takes no positional arguments. See --help.');
        const root = git(o.repo || '.', ['rev-parse', '--show-toplevel']).trimEnd();
        if (cmd === 'stats') {
            const result = await stats(root, o);
            console.log(o.json ? JSON.stringify(result) : describeStats(result));
        }
        else {
            const transcript = resolveSession(root, o);
            if (cmd === 'start')
                console.log('Base tree ' + start(root, transcript).tree);
            else if (['run', 'packet'].includes(cmd)) {
                const result = await audit(root, transcript, {
                    ...o,
                    judge: !o['no-judge'],
                    packet: cmd === 'packet',
                });
                if (cmd === 'run' && o.html)
                    atomic(path.join(stateDir(root, transcript), 'ledger.html'), htmlReport(result));
                console.log(o.json || cmd === 'packet'
                    ? JSON.stringify(result)
                    : markdown(result));
                if (cmd === 'run') {
                    const failure = gateFailure(result, policy);
                    if (failure) {
                        console.error(failure);
                        process.exitCode = 2;
                    }
                }
            }
            else if (['accept', 'revert', 'split'].includes(cmd))
                console.log(await action(cmd, root, transcript, args, o.yes));
            else if (cmd === 'note') {
                const r = JSON.parse(readStateFile(path.join(stateDir(root, transcript), 'report.json')));
                checkCurrent(root, r);
                const body = redact('<details><summary>Ledger audit</summary>\n\n' +
                    markdown(r) +
                    '\n</details>\n');
                const head = git(root, ['rev-parse', 'HEAD']).trim();
                console.log(body);
                await confirm(o.yes);
                git(root, ['notes', '--ref=ledger', 'add', '-F', '-', head], {}, body);
            }
            else
                throw Error(usage);
        }
    }
}
catch (error) {
    console.error('ledger: ' + message(error));
    process.exitCode = 1;
}
