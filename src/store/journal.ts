/**
 * The undo journal, kept in this app's own SQLite database (never on a local disk). Each write
 * records what it changed and how to reverse it. Entries are partitioned by connected account,
 * bounded in size (the whole row, every column, in UTF-8 bytes), and pruned to the newest
 * `LIMITS.undoMaxEntries` on every insert.
 *
 * All functions here are synchronous: SQLite calls must never wait on the network, and
 * `sql.transaction` callbacks must not await.
 */
import type { Sql, SqlReader, SqlTransaction } from "apps";
import { LIMITS } from "../config.ts";
import { InputError } from "../core/errors.ts";
import { undoToolFor, type UndoPlan, type UndoTool } from "../undo/types.ts";

export type EntryStatus =
  | "recorded"
  | "undoing"
  | "undone"
  | "undo_failed"
  | "undo_uncertain"
  | "audit_only"
  /** A write whose outcome in YNAB is unknown; inspect YNAB before doing anything else. */
  | "outcome_uncertain";

export interface JournalInput {
  budget_id: string;
  tool: string;
  summary: string;
  undo: UndoPlan | null;
  before?: unknown;
  after?: unknown;
  note?: string | undefined;
  /** Record the entry as `outcome_uncertain` instead of `recorded`/`audit_only`. */
  uncertain?: boolean;
}

/** How far an interrupted undo got, so recovery can be inspected and resumed exactly. */
export interface UndoProgress {
  /** Entity IDs whose reversing request YNAB confirmed. */
  completed: string[];
  /** The entity whose request failed; whether it was applied is in `in_flight_outcome`. */
  in_flight: string | null;
  in_flight_outcome: "not_applied" | "uncertain" | "unconfirmed" | null;
  /** Entity IDs whose request was never sent. */
  not_sent: string[];
  /** A new journal entry that reverses only what is left, when one could be made. */
  resume_entry_id: string | null;
}

export interface JournalEntry {
  id: string;
  budget_id: string;
  tool: string;
  summary: string;
  created_at: string;
  status: EntryStatus;
  undoable: boolean;
  undo_tool: UndoTool | null;
  undo: UndoPlan | null;
  before: unknown;
  after: unknown;
  note: string | null;
  undone_at: string | null;
  undone_by: string | null;
  progress: UndoProgress | null;
}

type Row = {
  id: string;
  budget_id: string;
  tool: string;
  summary: string;
  created_at: number;
  status: string;
  undoable: number;
  undo_tool: string | null;
  undo_plan: string | null;
  before_state: string | null;
  after_state: string | null;
  note: string | null;
  undone_at: number | null;
  undone_by: string | null;
  undo_progress: string | null;
};

const COLUMNS =
  "id, budget_id, tool, summary, created_at, status, undoable, undo_tool, undo_plan, before_state, after_state, note, undone_at, undone_by, undo_progress";

function parse(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toEntry(row: Row): JournalEntry {
  return {
    id: row.id,
    budget_id: row.budget_id,
    tool: row.tool,
    summary: row.summary,
    created_at: new Date(row.created_at).toISOString(),
    status: row.status as EntryStatus,
    undoable: row.undoable === 1,
    undo_tool: (row.undo_tool as UndoTool | null) ?? null,
    undo: parse(row.undo_plan) as UndoPlan | null,
    before: parse(row.before_state),
    after: parse(row.after_state),
    note: row.note,
    undone_at: row.undone_at === null ? null : new Date(row.undone_at).toISOString(),
    undone_by: row.undone_by,
    progress: parse(row.undo_progress) as UndoProgress | null,
  };
}

const encoder = new TextEncoder();

export function utf8Bytes(text: string | null | undefined): number {
  return text === null || text === undefined ? 0 : encoder.encode(text).length;
}

/** Cut text to at most `maxChars` characters without splitting a surrogate pair. */
export function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Room kept free in every row for what a failed undo adds later (a longer note, up to
 * `undoMaxNoteChars` characters of up to 4 UTF-8 bytes each, and the progress record), so the
 * row stays within the bound for its whole life.
 */
export const ROW_GROWTH_RESERVE = LIMITS.undoMaxNoteChars * 4 + 8 * 1024;

export interface SerializedEntry {
  summary: string;
  undo: string | null;
  before: string | null;
  after: string | null;
  note: string | null;
}

/**
 * Serialize an entry so the whole stored row (every text column, IDs included) stays within
 * `LIMITS.undoMaxEntryBytes`: the note and summary are bounded first, then snapshots are dropped,
 * then the undo plan (the entry becomes audit-only).
 */
export function serializeEntry(id: string, owner: string, input: JournalInput, extraBytes = ROW_GROWTH_RESERVE): SerializedEntry {
  const limit = LIMITS.undoMaxEntryBytes;
  const summary = clip(input.summary, 1000);
  let undo = input.undo ? JSON.stringify(input.undo) : null;
  let before = input.before === undefined ? null : JSON.stringify(input.before);
  let after = input.after === undefined ? null : JSON.stringify(input.after);
  const notes = input.note ? [clip(input.note, LIMITS.undoMaxNoteChars - 200)] : [];
  // Fixed columns: IDs, tool, status, undo tool and timestamps, with room to spare.
  const fixed = utf8Bytes(id) + utf8Bytes(owner) + utf8Bytes(input.budget_id) + utf8Bytes(input.tool) + utf8Bytes(summary) + 256 + extraBytes;
  const total = () => fixed + utf8Bytes(undo) + utf8Bytes(before) + utf8Bytes(after) + utf8Bytes(notes.join(" "));
  if (total() > limit) {
    before = null;
    after = null;
    notes.push("Before/after snapshots were dropped to keep the entry small.");
  }
  if (total() > limit) {
    undo = null;
    notes.push("The undo plan was too large to keep; this entry is audit-only.");
  }
  let note = notes.length > 0 ? notes.join(" ") : null;
  while (note !== null && fixed + utf8Bytes(undo) + utf8Bytes(before) + utf8Bytes(after) + utf8Bytes(note) > limit) {
    note = clip(note, Math.floor(note.length / 2));
  }
  return { summary, undo, before, after, note };
}

/**
 * Insert a journal entry and prune old ones, in the caller's transaction. Returns the entry ID.
 * Call it inside `sql.transaction((tx) => recordEntry(tx, ...))`.
 */
export function recordEntry(tx: SqlTransaction, owner: string, now: number, id: string, input: JournalInput): string {
  return insertEntry(tx, owner, now, id, input).id;
}

/**
 * `recordEntry`, returning what was stored: the status and the undo tool, which is null when the
 * entry is not undoable (including when its undo plan was too large to keep).
 */
export function insertEntry(tx: SqlTransaction, owner: string, now: number, id: string, input: JournalInput): { id: string; status: EntryStatus; undo_tool: UndoTool | null } {
  const data = serializeEntry(id, owner, input);
  const undoable = data.undo !== null && input.undo !== null;
  const status: EntryStatus = input.uncertain ? "outcome_uncertain" : undoable ? "recorded" : "audit_only";
  tx.exec(
    `INSERT INTO undo_journal (id, owner, budget_id, tool, summary, created_at, status, undoable, undo_tool, undo_plan, before_state, after_state, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    owner,
    input.budget_id,
    input.tool,
    data.summary,
    now,
    status,
    undoable ? 1 : 0,
    undoable && input.undo ? undoToolFor(input.undo) : null,
    undoable ? data.undo : null,
    data.before,
    data.after,
    data.note,
  );
  pruneEntries(tx, owner);
  return { id, status, undo_tool: undoable && input.undo ? undoToolFor(input.undo) : null };
}

/** Keep only the newest `LIMITS.undoMaxEntries` entries for an account. */
export function pruneEntries(tx: SqlTransaction, owner: string): number {
  const cursor = tx.exec(
    `DELETE FROM undo_journal WHERE owner = ? AND seq NOT IN (
       SELECT seq FROM undo_journal WHERE owner = ? ORDER BY seq DESC LIMIT ?
     )`,
    owner,
    owner,
    LIMITS.undoMaxEntries,
  );
  return cursor.rowsWritten;
}

export interface ListOptions {
  limit: number;
  offset: number;
  budget_id?: string;
  undoable_only?: boolean;
}

/** Newest entries first. */
export function listEntries(sql: SqlReader, owner: string, options: ListOptions): { entries: JournalEntry[]; total: number } {
  const filters = ["owner = ?"];
  const bindings: Array<string | number> = [owner];
  if (options.budget_id) {
    filters.push("budget_id = ?");
    bindings.push(options.budget_id);
  }
  if (options.undoable_only) filters.push("status = 'recorded'");
  const where = filters.join(" AND ");
  const total = Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM undo_journal WHERE ${where}`, ...bindings).one().n);
  const rows = sql
    .exec<Row>(`SELECT ${COLUMNS} FROM undo_journal WHERE ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`, ...bindings, options.limit, options.offset)
    .toArray();
  return { entries: rows.map(toEntry), total };
}

export function getEntry(sql: SqlReader, owner: string, id: string): JournalEntry {
  const rows = sql.exec<Row>(`SELECT ${COLUMNS} FROM undo_journal WHERE owner = ? AND id = ?`, owner, id).toArray();
  const row = rows[0];
  if (!row) throw new InputError(`No undo journal entry ${id} for this account. Use list_undo_history to find entry IDs.`);
  return toEntry(row);
}

/** Move an entry from `recorded` to `undoing`, so two undo calls can never both run. */
export function reserveUndo(sql: Sql, owner: string, id: string): boolean {
  return sql.transaction((tx) => {
    const cursor = tx.exec(`UPDATE undo_journal SET status = 'undoing' WHERE owner = ? AND id = ? AND status = 'recorded'`, owner, id);
    return cursor.rowsWritten === 1;
  });
}

/** Return a reserved entry to `recorded` after an undo that sent nothing to YNAB. */
export function releaseUndo(sql: Sql, owner: string, id: string): void {
  sql.transaction((tx) => {
    tx.exec(`UPDATE undo_journal SET status = 'recorded' WHERE owner = ? AND id = ? AND status = 'undoing'`, owner, id);
  });
}

/** Finish an undo: mark the original and record the undo itself as an audit entry. */
export function completeUndo(sql: Sql, owner: string, now: number, id: string, auditId: string, audit: JournalInput): void {
  sql.transaction((tx) => {
    tx.exec(
      `UPDATE undo_journal SET status = 'undone', undone_at = ?, undone_by = ? WHERE owner = ? AND id = ? AND status = 'undoing'`,
      now,
      auditId,
      owner,
      id,
    );
    recordEntry(tx, owner, now, auditId, audit);
  });
}

/**
 * Mark an undo that failed after it may have changed YNAB, with exactly how far it got and, when
 * one could be made, a new entry that reverses only what is left. One transaction.
 */
export function failUndo(
  sql: Sql,
  owner: string,
  now: number,
  id: string,
  status: "undo_failed" | "undo_uncertain",
  note: string,
  progress: UndoProgress | null = null,
  resume: { id: string; input: JournalInput } | null = null,
): void {
  sql.transaction((tx) => {
    tx.exec(
      `UPDATE undo_journal SET status = ?, note = substr(COALESCE(note || ' ', '') || ?, 1, ?), undo_progress = ? WHERE owner = ? AND id = ? AND status = 'undoing'`,
      status,
      clip(note, LIMITS.undoMaxNoteChars),
      LIMITS.undoMaxNoteChars,
      progress ? JSON.stringify(progress) : null,
      owner,
      id,
    );
    if (resume) recordEntry(tx, owner, now, resume.id, resume.input);
  });
}
