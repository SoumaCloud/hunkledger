import fs from 'node:fs';
import path from 'node:path';
import { git } from '../src/git.mjs';
import { appendStateFile, prepare, start } from '../src/state.mjs';
import { audit } from '../src/audit.mjs';
import { balance } from '../src/render.mjs';
import { message } from '../src/types.mjs';
try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const cwd = input.cwd || process.cwd();
    let root;
    try {
        root = git(cwd, ['rev-parse', '--show-toplevel']).trimEnd();
    }
    catch {
        process.exit(0);
    }
    const transcript = path.resolve(cwd, input.transcript_path);
    switch (input.hook_event_name) {
        case 'SessionStart':
            start(root, transcript);
            break;
        case 'UserPromptSubmit':
            if (input.prompt_id && typeof input.prompt === 'string') {
                appendStateFile(path.join(prepare(root, transcript), 'prompts.jsonl'), JSON.stringify({ pid: input.prompt_id, text: input.prompt }) + '\n');
            }
            break;
        case 'Stop': {
            const r = await audit(root, transcript);
            const summary = 'ledger: ' + balance(r) + ' → /ledger:ledger';
            const issues = r.rows.some((h) => ['UNJUDGED', 'UNTRACED'].includes(h.status)) ||
                r.constraints.some((c) => c.status !== 'KEPT');
            const decision = process.env.LEDGER_STRICT === '1' && !input.stop_hook_active && issues
                ? {
                    decision: 'block',
                    reason: summary + ' — review the ledger before stopping.',
                }
                : {};
            console.log(JSON.stringify({ systemMessage: summary, ...decision }));
            break;
        }
    }
}
catch (e) {
    console.error('ledger hook: ' + message(e));
    process.exitCode = 1;
}
