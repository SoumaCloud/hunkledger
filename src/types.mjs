// Shared shapes for transcripts, hunks, reports and verdicts.
export const isText = (h) => h.kind === 'text';
/** Narrow an unknown caught value to its message. */
export const message = (e) => (e instanceof Error ? e.message : String(e));
