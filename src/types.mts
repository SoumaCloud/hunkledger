// Shared shapes for transcripts, hunks, reports and verdicts.

export type Env = Record<string, string | undefined>;

/** A parsed JSON line from an agent transcript. Untrusted: every field is checked before use. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** A contiguous run of removed/added lines in a tool patch. `old`/`now` are 1-based line numbers. */
export interface Group {
  old: number;
  now: number;
  added: string[];
  removed: string[];
}

export interface Event {
  pid: string | undefined;
  order: number;
  time: string;
  side: boolean;
}

export interface Edit extends Event {
  file: string;
  groups: Group[];
  modified?: boolean;
}

export interface Command extends Event {
  id?: string;
  command: string;
}

export interface Read extends Event {
  file: string;
}

export interface Session {
  requests: Map<string | undefined, string>;
  edits: Edit[];
  commands: Command[];
  reads: Read[];
  projects: Set<string>;
  versions?: Set<string>;
  malformed: number;
}

export type HunkKind = 'text' | 'binary' | 'submodule' | 'type-change' | 'rename' | 'metadata';

export interface Hunk {
  id: string;
  file: string;
  oldFile?: string;
  gitStatus?: string;
  kind: HunkKind;
  patch: string;
  patchEncoding?: BufferEncoding;
  oldStart?: number;
  oldCount?: number;
  newStart?: number;
  newCount?: number;
  /** Present on text hunks only. */
  added?: string[];
  removed?: string[];
}

/** A text hunk always has line numbers and line arrays. */
export type TextHunk = Hunk &
  Required<Pick<Hunk, 'added' | 'removed' | 'oldStart' | 'oldCount' | 'newStart' | 'newCount'>>;

export const isText = <T extends Hunk>(h: T): h is T & TextHunk => h.kind === 'text';

/** A hunk after attribution, classification and judgment. */
export interface Row extends Hunk {
  pid?: string;
  provenance: string;
  partial?: boolean;
  modified?: boolean;
  side?: boolean;
  candidates: string[];
  mechanical?: 'lockfile' | 'generated' | 'whitespace' | 'imports';
  fingerprint?: string;
  status?: string;
  why?: string;
  req_id?: string | null;
}

export interface Request {
  id: string;
  pid: string | undefined;
  text: string;
}

export interface Evidence {
  id: string;
  text: string;
}

export interface Constraint {
  id: string;
  text: string;
  source: string;
  status: 'KEPT' | 'VIOLATED' | 'UNVERIFIABLE';
  why: string;
  evidence_ref: string[];
}

export interface Report {
  base?: string;
  head?: string;
  parent?: string | null;
  transcript?: string;
  rows: Row[];
  requests: Request[];
  constraints: Constraint[];
  evidence: Evidence[];
  skippedTranscriptRows?: number;
  warning?: string;
}

export interface PacketHunk {
  id: string;
  file: string;
  oldFile?: string;
  kind: HunkKind;
  oldStart?: number;
  newStart?: number;
  added?: string[];
  removed?: string[];
  provenance: string;
  prompt: string[];
}

export interface PacketConstraint {
  id: string;
  text: string;
  source: string;
  verified?: { status: Constraint['status']; evidence_ref: string[] };
}

export interface Packet {
  packetId: string;
  requests: { id: string; text: string }[];
  hunks: PacketHunk[];
  constraints: PacketConstraint[];
  evidence: Evidence[];
}

export interface HunkVerdict {
  id: string;
  status: 'TRACED' | 'UNTRACED';
  why: string;
  req_id: string | null;
}

export interface ConstraintVerdict {
  id: string;
  status: Constraint['status'];
  why: string;
  evidence_ref: string[];
}

export interface Verdict {
  packetId: string;
  hunks: HunkVerdict[];
  constraints: ConstraintVerdict[];
}

export interface Baseline {
  head: string | null;
  tree: string;
  transcript: string;
}

export interface AuditOptions {
  base?: string;
  agent?: string;
  verdict?: string;
  judge?: boolean;
  packet?: boolean;
}

/** Narrow an unknown caught value to its message. */
export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
