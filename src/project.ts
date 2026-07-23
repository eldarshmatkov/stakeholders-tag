// Stakeholder layer store: DATA_DIR/stakeholders.db (node:sqlite, WAL).
//
// The one non-JSON store in the project, deliberately: it is written by both the
// daemon (ops.ts enactment) and the operator CLI (admin-cli.ts), potentially
// concurrently — WAL gives real cross-process transactions where atomicWriteJson
// cannot. Everything is keyed by team_id: "project = Mattermost team" (see
// docs/DESIGN.md's stakeholder-layer section). DMs/group messages (team_id "")
// never reach this store — ops decline explicitly there.
//
// Trust tiers (docs/DESIGN.md): role assignment is admin-gated (tier 3, like
// workspace_set); tasks and questions are tier-1 chat ops — but answer/override
// attribution is always validated by ops.ts against the triggering post's REAL
// author, never the model's JSON.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { shortId } from "./state.ts";

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

/** Statuses that count as "in flight" for relevance context and duplicate-title checks. */
const ACTIVE_STATUSES = ["todo", "in_progress", "blocked"] as const;

/** A status outside ACTIVE_STATUSES — the task is (or is becoming) closed. The ONE definition of
 * "terminal", shared by ops.ts's owner-close guard, updateTask's disarm, and bot.ts's auto-close
 * candidate filter, so the three can never drift. */
export function isTerminalStatus(status: TaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

/** Injection-spam bounds enforced by ops.ts when enacting ask_stakeholders. */
export const MAX_PENDING_PER_THREAD = 5;
export const MAX_PENDING_PER_ROLE_IN_THREAD = 3;
/** Ceiling on open tasks per team (ops.ts rejects task_create beyond it) — the task-list
 * counterpart of the question caps, so injected replies can't bloat every prompt in the team. */
export const MAX_ACTIVE_TASKS = 50;
/** Length cap for a role's zone-of-responsibility description (rendered into every team prompt;
 * enforced by ops.ts and the admin CLI alike). */
export const MAX_ROLE_DESCRIPTION_CHARS = 500;
/** How many open tasks prompts render before summarizing the rest (prompt.ts). */
export const TASKS_SHOWN_IN_PROMPT = 30;

/** Lowercase, trim, collapse inner whitespace. Returns null when the result is not a valid role name. */
export function normalizeRole(raw: string): string | null {
  const role = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return /^[a-z0-9][a-z0-9 _-]{0,31}$/.test(role) ? role : null;
}

/**
 * Collapse ALL runs of whitespace in stakeholder text (question/answer/role-description) to a
 * single space and trim, so an injected newline cannot forge extra list lines that look
 * daemon-verified when the text is later rendered in the ⏳ Waiting-on block / nudge posts /
 * prompts. Callers measure their length cap on THIS (pre-defang) form so daemon-inserted
 * zero-width chars don't count against it. Shared by ops.ts (chat path) and admin-cli.ts
 * (operator path) so the two neutralizations can never drift.
 */
export function collapseStakeholderText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Break up @channel/@all/@here with a zero-width space after the "@" so a trusted bot post (or a
 * prompt-rendered role description) cannot be turned into a mass-ping. Applied AFTER the length
 * check (see collapseStakeholderText).
 */
export function defangGroupMentions(text: string): string {
  const zeroWidth = String.fromCharCode(0x200b);
  return text.replace(/@(channel|all|here)\b/gi, (_m, kw: string) => `@${zeroWidth}${kw}`);
}

export interface RoleAssignment {
  teamId: string;
  userId: string;
  /** Username snapshot from live resolution at assignment time (display only; ids are ground truth). */
  username: string;
  role: string;
  createdAt: number;
}

export interface Task {
  id: string;
  teamId: string;
  title: string;
  detail: string;
  status: TaskStatus;
  /** Explicit ordering within the team; lower runs earlier. Create appends; task_update can re-position. */
  position: number;
  /** Ids of tasks this one depends on. Only ever references tasks that existed at create time and
   * is immutable afterward — the graph is acyclic by construction, no cycle detection needed. */
  dependsOn: string[];
  /** Origin references, for tracing a task back to the conversation that created it. */
  channelId: string;
  rootId: string;
  createdBy: string;
  createdByUsername: string;
  createdAt: number;
  updatedAt: number;
  /** When set, the daemon has proposed closing this task and is awaiting the owner's fixed-token
   * confirmation (auto-close feature). Cleared on close/cancel and on dismiss. undefined = not armed. */
  closePendingAt?: number;
  /** When the once-ever "still waiting to close?" reminder was posted for an armed task. */
  closeNudgedAt?: number;
}

export type QuestionStatus = "pending" | "answered" | "overridden";

export interface Question {
  id: string;
  teamId: string;
  channelId: string;
  /** Thread the question was asked in — answers arrive as ordinary replies there. */
  rootId: string;
  role: string;
  question: string;
  /** The real triggering post's author at ask time (ground truth requester). */
  askedBy: string;
  /** Username snapshot for display; the id above is what authorization checks use. */
  askedByUsername: string;
  /** Usernames of the role-holders who were verified members of this channel at ask time —
   * the only people the "Waiting on"/nudge posts may @mention, so a non-member holder is never
   * pinged in a (possibly private) channel they can't see. Ground-truth snapshot, display only. */
  holders: string[];
  status: QuestionStatus;
  answer?: string;
  answeredBy?: string;
  answeredByUsername?: string;
  /** For overridden questions: the assumption the requester chose to proceed on. */
  assumption?: string;
  createdAt: number;
  answeredAt?: number;
  nudgedAt?: number;
}

type Row = Record<string, string | number | bigint | Uint8Array | null>;

function asString(v: Row[string]): string {
  return typeof v === "string" ? v : String(v ?? "");
}

function asNumber(v: Row[string]): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

function optString(v: Row[string]): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function optNumber(v: Row[string]): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function rowToRole(r: Row): RoleAssignment {
  return {
    teamId: asString(r.team_id),
    userId: asString(r.user_id),
    username: asString(r.username),
    role: asString(r.role),
    createdAt: asNumber(r.created_at),
  };
}

function rowToTask(r: Row): Task {
  const raw = asString(r.depends_on);
  let dependsOn: string[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
      throw new Error("not a string array");
    }
    dependsOn = parsed as string[];
  } catch {
    // Never a silent fallback: a corrupt row is an explicit error, not an empty list.
    throw new Error(`task ${asString(r.id)} has a corrupt depends_on column: ${raw}`);
  }
  const status = asString(r.status);
  if (!isTaskStatus(status)) {
    throw new Error(`task ${asString(r.id)} has an unknown status "${status}"`);
  }
  return {
    id: asString(r.id),
    teamId: asString(r.team_id),
    title: asString(r.title),
    detail: asString(r.detail),
    status,
    position: asNumber(r.position),
    dependsOn,
    channelId: asString(r.channel_id),
    rootId: asString(r.root_id),
    createdBy: asString(r.created_by),
    createdByUsername: asString(r.created_by_username),
    createdAt: asNumber(r.created_at),
    updatedAt: asNumber(r.updated_at),
    closePendingAt: optNumber(r.close_pending_at),
    closeNudgedAt: optNumber(r.close_nudged_at),
  };
}

function rowToQuestion(r: Row): Question {
  const status = asString(r.status);
  if (status !== "pending" && status !== "answered" && status !== "overridden") {
    throw new Error(`question ${asString(r.id)} has an unknown status "${status}"`);
  }
  const holdersRaw = asString(r.holders);
  let holders: string[];
  try {
    const parsed: unknown = JSON.parse(holdersRaw);
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
      throw new Error("not a string array");
    }
    holders = parsed as string[];
  } catch {
    // Never a silent fallback: a corrupt row is an explicit error, not an empty list.
    throw new Error(`question ${asString(r.id)} has a corrupt holders column: ${holdersRaw}`);
  }
  return {
    id: asString(r.id),
    teamId: asString(r.team_id),
    channelId: asString(r.channel_id),
    rootId: asString(r.root_id),
    role: asString(r.role),
    question: asString(r.question),
    askedBy: asString(r.asked_by),
    askedByUsername: asString(r.asked_by_username),
    holders,
    status,
    answer: optString(r.answer),
    answeredBy: optString(r.answered_by),
    answeredByUsername: optString(r.answered_by_username),
    assumption: optString(r.assumption),
    createdAt: asNumber(r.created_at),
    answeredAt: optNumber(r.answered_at),
    nudgedAt: optNumber(r.nudged_at),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS roles (
  team_id    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  role       TEXT NOT NULL,
  username   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id, role)
);
-- A role's zone of responsibility, keyed by (team, role) — NOT per holder: the description
-- belongs to the role itself and survives holder churn. Rendered into every team prompt so the
-- model can route ask_stakeholders by actual ownership, not by guessing from the role's name.
-- New table (not a column on roles), so pre-existing DBs migrate via CREATE IF NOT EXISTS alone.
CREATE TABLE IF NOT EXISTS role_descriptions (
  team_id     TEXT NOT NULL,
  role        TEXT NOT NULL,
  description TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (team_id, role)
);
CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT PRIMARY KEY,
  team_id             TEXT NOT NULL,
  title               TEXT NOT NULL,
  detail              TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'todo',
  position            INTEGER NOT NULL,
  depends_on          TEXT NOT NULL DEFAULT '[]',
  channel_id          TEXT NOT NULL,
  root_id             TEXT NOT NULL DEFAULT '',
  created_by          TEXT NOT NULL,
  created_by_username TEXT NOT NULL DEFAULT '',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  close_pending_at    INTEGER,
  close_nudged_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_team ON tasks(team_id, status);
CREATE TABLE IF NOT EXISTS questions (
  id                   TEXT PRIMARY KEY,
  team_id              TEXT NOT NULL,
  channel_id           TEXT NOT NULL,
  root_id              TEXT NOT NULL,
  role                 TEXT NOT NULL,
  question             TEXT NOT NULL,
  asked_by             TEXT NOT NULL,
  asked_by_username    TEXT NOT NULL DEFAULT '',
  holders              TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'pending',
  answer               TEXT,
  answered_by          TEXT,
  answered_by_username TEXT,
  assumption           TEXT,
  created_at           INTEGER NOT NULL,
  answered_at          INTEGER,
  nudged_at            INTEGER
);
CREATE INDEX IF NOT EXISTS idx_questions_root ON questions(root_id, status);
CREATE INDEX IF NOT EXISTS idx_questions_team ON questions(team_id, status);
-- Serves recentDecisions() (runs per triggered team-channel message): the DESC index order
-- satisfies ORDER BY answered_at DESC so LIMIT stops early — no temp b-tree, no growing full scan.
CREATE INDEX IF NOT EXISTS idx_questions_decisions ON questions(team_id, answered_at DESC) WHERE status != 'pending';
-- Serves needingNudge() (the every-60s sweep): a tiny partial index rows leave the moment they are
-- answered/overridden/nudged, turning the sweep's full table scan into a bounded index probe.
CREATE INDEX IF NOT EXISTS idx_questions_nudge ON questions(created_at) WHERE status = 'pending' AND nudged_at IS NULL;
`;

/** Add questions.holders to DBs created before it existed (CREATE TABLE IF NOT EXISTS won't). */
function ensureHoldersColumn(db: DatabaseSync): void {
  const cols = db.prepare(`PRAGMA table_info(questions)`).all() as Row[];
  if (!cols.some((c) => asString(c.name) === "holders")) {
    db.exec(`ALTER TABLE questions ADD COLUMN holders TEXT NOT NULL DEFAULT '[]'`);
  }
}

/** Add tasks.close_pending_at / close_nudged_at to DBs created before the auto-close feature (same
 * reason ensureHoldersColumn exists — CREATE TABLE IF NOT EXISTS never adds a column to an old table).
 * Both are nullable, so no DEFAULT/backfill is needed: pre-existing rows read back as "not armed". */
function ensureCloseConfirmColumns(db: DatabaseSync): void {
  const cols = db.prepare(`PRAGMA table_info(tasks)`).all() as Row[];
  if (!cols.some((c) => asString(c.name) === "close_pending_at")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN close_pending_at INTEGER`);
  }
  if (!cols.some((c) => asString(c.name) === "close_nudged_at")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN close_nudged_at INTEGER`);
  }
  // Created HERE, not in SCHEMA: a partial index on close_pending_at can only be built once the
  // column exists, and on a pre-existing DB the column is added by the ALTERs just above (the
  // SCHEMA's CREATE TABLE IF NOT EXISTS is a no-op there). Serves the auto-close thread lookups and
  // the disarm/nudge sweep — rows enter only while armed and leave the moment a task closes.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_close ON tasks(root_id) WHERE close_pending_at IS NOT NULL`);
}

export class ProjectStore {
  private db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "stakeholders.db"));
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    // The CLI and the daemon may write concurrently; wait briefly instead of failing on a lock.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    ensureHoldersColumn(this.db);
    ensureCloseConfirmColumns(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** A shortId not already used in `table`'s id column (same retry discipline as memory.ts). */
  private freshId(table: "tasks" | "questions"): string {
    const stmt = this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`);
    let id = shortId();
    while (stmt.get(id) !== undefined) id = shortId();
    return id;
  }

  // -------------------------------------------------------------------------
  // Roles
  // -------------------------------------------------------------------------

  assignRole(teamId: string, userId: string, username: string, role: string): RoleAssignment {
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO roles (team_id, user_id, role, username, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(team_id, user_id, role) DO UPDATE SET username = excluded.username`,
      )
      .run(teamId, userId, role, username, createdAt);
    return { teamId, userId, username, role, createdAt };
  }

  /** Returns true when an assignment was actually removed. */
  removeRole(teamId: string, userId: string, role: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM roles WHERE team_id = ? AND user_id = ? AND role = ?`)
      .run(teamId, userId, role);
    return result.changes > 0;
  }

  listRoles(teamId: string): RoleAssignment[] {
    const rows = this.db
      .prepare(`SELECT * FROM roles WHERE team_id = ? ORDER BY role, username`)
      .all(teamId) as Row[];
    return rows.map(rowToRole);
  }

  holdersOf(teamId: string, role: string): RoleAssignment[] {
    const rows = this.db
      .prepare(`SELECT * FROM roles WHERE team_id = ? AND role = ? ORDER BY username`)
      .all(teamId, role) as Row[];
    return rows.map(rowToRole);
  }

  userHasRole(teamId: string, userId: string, role: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM roles WHERE team_id = ? AND user_id = ? AND role = ?`)
        .get(teamId, userId, role) !== undefined
    );
  }

  /** Set/replace a role's zone-of-responsibility description (per team+role, holder-independent). */
  setRoleDescription(teamId: string, role: string, description: string): void {
    this.db
      .prepare(
        `INSERT INTO role_descriptions (team_id, role, description, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(team_id, role) DO UPDATE SET description = excluded.description, updated_at = excluded.updated_at`,
      )
      .run(teamId, role, description, Date.now());
  }

  /** The role's stored description, or undefined when none was ever recorded. */
  getRoleDescription(teamId: string, role: string): string | undefined {
    const row = this.db
      .prepare(`SELECT description FROM role_descriptions WHERE team_id = ? AND role = ?`)
      .get(teamId, role) as Row | undefined;
    return row === undefined ? undefined : asString(row.description);
  }

  /** role -> description for a whole team (prompt rendering / CLI listing). Null-prototype: role
   * names are semi-trusted keys, and on a plain `{}` a role named "constructor" with no stored
   * description would resolve through the prototype to Object.prototype.constructor — rendering
   * function source into every team prompt and crashing the CLI's list-roles. */
  listRoleDescriptions(teamId: string): Record<string, string> {
    const rows = this.db
      .prepare(`SELECT role, description FROM role_descriptions WHERE team_id = ?`)
      .all(teamId) as Row[];
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const r of rows) out[asString(r.role)] = asString(r.description);
    return out;
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  createTask(args: {
    teamId: string;
    title: string;
    detail: string;
    dependsOn: string[];
    channelId: string;
    rootId: string;
    createdBy: string;
    createdByUsername: string;
  }): Task {
    const id = this.freshId("tasks");
    const now = Date.now();
    const posRow = this.db
      .prepare(`SELECT COALESCE(MAX(position), 0) + 1 AS next FROM tasks WHERE team_id = ?`)
      .get(args.teamId) as Row;
    const position = asNumber(posRow.next);
    this.db
      .prepare(
        `INSERT INTO tasks (id, team_id, title, detail, status, position, depends_on, channel_id, root_id,
                            created_by, created_by_username, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        args.teamId,
        args.title,
        args.detail,
        position,
        JSON.stringify(args.dependsOn),
        args.channelId,
        args.rootId,
        args.createdBy,
        args.createdByUsername,
        now,
        now,
      );
    // Construct the return value from what we just inserted — same as createQuestion; the insert
    // is synchronous on this connection and no computed columns exist, so a re-read is redundant.
    return {
      id,
      teamId: args.teamId,
      title: args.title,
      detail: args.detail,
      status: "todo",
      position,
      dependsOn: args.dependsOn,
      channelId: args.channelId,
      rootId: args.rootId,
      createdBy: args.createdBy,
      createdByUsername: args.createdByUsername,
      createdAt: now,
      updatedAt: now,
    };
  }

  getTask(teamId: string, id: string): Task | undefined {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE team_id = ? AND id = ?`).get(teamId, id) as
      | Row
      | undefined;
    return row === undefined ? undefined : rowToTask(row);
  }

  /** Case-insensitive title match among in-flight tasks (duplicate-title rejection, routine_create precedent). */
  findActiveTaskByTitle(teamId: string, title: string): Task | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks WHERE team_id = ? AND lower(title) = lower(?)
         AND status IN ('${ACTIVE_STATUSES.join("','")}') LIMIT 1`,
      )
      .get(teamId, title.trim()) as Row | undefined;
    return row === undefined ? undefined : rowToTask(row);
  }

  /** In-flight tasks (todo/in_progress/blocked) in explicit order — the relevance-layer prompt context. */
  listActiveTasks(teamId: string): Task[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE team_id = ? AND status IN ('${ACTIVE_STATUSES.join("','")}')
         ORDER BY position, created_at`,
      )
      .all(teamId) as Row[];
    return rows.map(rowToTask);
  }

  countActiveTasks(teamId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks WHERE team_id = ? AND status IN ('${ACTIVE_STATUSES.join("','")}')`,
      )
      .get(teamId) as Row;
    return asNumber(row.n);
  }

  /** Every task including done/cancelled (operator CLI view). */
  listAllTasks(teamId: string): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE team_id = ? ORDER BY position, created_at`)
      .all(teamId) as Row[];
    return rows.map(rowToTask);
  }

  /**
   * Patch a task. `position` means "target rank among the team's IN-FLIGHT tasks,
   * 1 = first" — repositioning renumbers every active task 1..n in one transaction,
   * so a rank collision can never silently leave the task where it was (values past
   * the end mean "last"). Callers (ops.ts) reject repositioning a closed task.
   */
  updateTask(
    teamId: string,
    id: string,
    patch: { status?: TaskStatus; detail?: string; position?: number },
  ): Task | undefined {
    const existing = this.getTask(teamId, id);
    if (existing === undefined) return undefined;
    // Closing (done/cancelled) also disarms any pending close-confirmation — a closed task must never
    // stay armed (the wake-gate, sweep, and short-circuit all key off close_pending_at IS NOT NULL).
    const closing = patch.status !== undefined && isTerminalStatus(patch.status);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // COALESCE(?, col) writes ONLY the patched columns, reading the rest from the live row inside
      // the transaction — so a concurrent write (operator CLI) to an unpatched column is never
      // clobbered by this call's pre-transaction snapshot (the lost-update WAL was chosen to avoid).
      this.db
        .prepare(
          `UPDATE tasks SET status = COALESCE(?, status), detail = COALESCE(?, detail), updated_at = ?` +
            (closing ? `, close_pending_at = NULL, close_nudged_at = NULL` : ``) +
            ` WHERE id = ?`,
        )
        .run(patch.status ?? null, patch.detail ?? null, Date.now(), id);
      if (patch.position !== undefined) {
        const others = this.listActiveTasks(teamId).filter((t) => t.id !== id);
        const index = Math.min(Math.max(patch.position - 1, 0), others.length);
        const ordered = [...others.slice(0, index), existing, ...others.slice(index)];
        const renumber = this.db.prepare(`UPDATE tasks SET position = ? WHERE id = ?`);
        ordered.forEach((t, i) => renumber.run(i + 1, t.id));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getTask(teamId, id);
  }

  // -------------------------------------------------------------------------
  // Task auto-close (owner-confirmed): the daemon arms close_pending_at after a workspace turn
  // produced commits, then closes the task only when the task's OWNER replies the fixed token.
  // -------------------------------------------------------------------------

  /** In-flight tasks whose origin thread is `rootId` — the fallback candidate lookup for auto-close
   * (the primary signal is the task the model touched this turn). Empty rootId never matches usefully. */
  openTasksByRoot(teamId: string, rootId: string): Task[] {
    if (rootId === "") return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE team_id = ? AND root_id = ? AND status IN ('${ACTIVE_STATUSES.join("','")}')
         ORDER BY position, created_at`,
      )
      .all(teamId, rootId) as Row[];
    return rows.map(rowToTask);
  }

  /**
   * Atomically ARM a task for close-confirmation. Sets close_pending_at (and resets any prior nudge)
   * only if the task is in-flight and not already armed, returning true to exactly one caller — so a
   * second workspace turn that lands more commits while a proposal is already outstanding is a natural
   * no-op (no duplicate proposal post), same claim discipline as claimNudge.
   */
  setClosePending(teamId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE tasks SET close_pending_at = ?, close_nudged_at = NULL
         WHERE team_id = ? AND id = ? AND close_pending_at IS NULL
         AND status IN ('${ACTIVE_STATUSES.join("','")}')`,
      )
      .run(Date.now(), teamId, id);
    return result.changes > 0;
  }

  /** Disarm a close-confirmation (owner dismissed, or the disarm-TTL sweep gave up). Idempotent. */
  clearClosePending(teamId: string, id: string): void {
    this.db
      .prepare(`UPDATE tasks SET close_pending_at = NULL, close_nudged_at = NULL WHERE team_id = ? AND id = ?`)
      .run(teamId, id);
  }

  /** The armed task awaiting confirmation in a thread (oldest first), or undefined. At most one is
   * ever armed per thread in practice — the daemon only arms a single candidate. */
  closePendingTaskForThread(rootId: string): Task | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks WHERE root_id = ? AND close_pending_at IS NOT NULL
         ORDER BY close_pending_at LIMIT 1`,
      )
      .get(rootId) as Row | undefined;
    return row === undefined ? undefined : rowToTask(row);
  }

  /** Cheap indexed check for the respond-policy gate (wake even in quiet mode to catch a confirmation). */
  hasClosePendingForThread(rootId: string): boolean {
    return (
      this.db.prepare(`SELECT 1 FROM tasks WHERE root_id = ? AND close_pending_at IS NOT NULL LIMIT 1`).get(rootId) !==
      undefined
    );
  }

  /** All armed tasks (bounded by the partial index) — the reminder/disarm sweep iterates these. */
  closePendingTasks(): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE close_pending_at IS NOT NULL ORDER BY close_pending_at`)
      .all() as Row[];
    return rows.map(rowToTask);
  }

  /** Atomically CLAIM an armed task for its one reminder (mirrors claimNudge): sets close_nudged_at
   * only if still unset, so exactly one of two overlapping sweeps posts the reminder. */
  claimCloseNudge(id: string): boolean {
    const result = this.db
      .prepare(`UPDATE tasks SET close_nudged_at = ? WHERE id = ? AND close_nudged_at IS NULL AND close_pending_at IS NOT NULL`)
      .run(Date.now(), id);
    return result.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Questions (pending = the durable "waiting on stakeholders" state)
  // -------------------------------------------------------------------------

  createQuestion(args: {
    teamId: string;
    channelId: string;
    rootId: string;
    role: string;
    question: string;
    askedBy: string;
    askedByUsername: string;
    /** Usernames of the channel-present role-holders at ask time — the only ones the daemon may @mention. */
    holders: string[];
  }): Question {
    const id = this.freshId("questions");
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO questions (id, team_id, channel_id, root_id, role, question, asked_by, asked_by_username,
                                holders, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        args.teamId,
        args.channelId,
        args.rootId,
        args.role,
        args.question,
        args.askedBy,
        args.askedByUsername,
        JSON.stringify(args.holders),
        createdAt,
      );
    return {
      id,
      teamId: args.teamId,
      channelId: args.channelId,
      rootId: args.rootId,
      role: args.role,
      question: args.question,
      askedBy: args.askedBy,
      askedByUsername: args.askedByUsername,
      holders: args.holders,
      status: "pending",
      createdAt,
    };
  }

  getQuestion(id: string): Question | undefined {
    const row = this.db.prepare(`SELECT * FROM questions WHERE id = ?`).get(id) as Row | undefined;
    return row === undefined ? undefined : rowToQuestion(row);
  }

  pendingForThread(rootId: string): Question[] {
    const rows = this.db
      .prepare(`SELECT * FROM questions WHERE root_id = ? AND status = 'pending' ORDER BY created_at`)
      .all(rootId) as Row[];
    return rows.map(rowToQuestion);
  }

  /** Cheap indexed check used by the respond-policy gate (quiet-mode bypass for answerable threads). */
  hasPendingForThread(rootId: string): boolean {
    return (
      this.db.prepare(`SELECT 1 FROM questions WHERE root_id = ? AND status = 'pending' LIMIT 1`).get(rootId) !==
      undefined
    );
  }

  /** Every pending question in a team, oldest first (operator CLI view). */
  pendingForTeam(teamId: string): Question[] {
    const rows = this.db
      .prepare(`SELECT * FROM questions WHERE team_id = ? AND status = 'pending' ORDER BY created_at`)
      .all(teamId) as Row[];
    return rows.map(rowToQuestion);
  }

  /** Pending questions in the rest of the project (other threads), for the awareness line in prompts. */
  pendingCountElsewhere(teamId: string, excludeRootId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM questions WHERE team_id = ? AND root_id != ? AND status = 'pending'`)
      .get(teamId, excludeRootId) as Row;
    return asNumber(row.n);
  }

  /** Record an answer; returns false when the question is missing or no longer pending. */
  answerQuestion(id: string, args: { answeredBy: string; answeredByUsername: string; answer: string }): boolean {
    const result = this.db
      .prepare(
        `UPDATE questions SET status = 'answered', answer = ?, answered_by = ?, answered_by_username = ?,
         answered_at = ? WHERE id = ? AND status = 'pending'`,
      )
      .run(args.answer, args.answeredBy, args.answeredByUsername, Date.now(), id);
    return result.changes > 0;
  }

  /** The requester chose to proceed without this answer; the assumption goes on record. */
  overrideQuestion(id: string, assumption: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE questions SET status = 'overridden', assumption = ?, answered_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(assumption, Date.now(), id);
    return result.changes > 0;
  }

  /** Answered/overridden questions, newest first — the project's decision log. */
  recentDecisions(teamId: string, limit: number): Question[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions WHERE team_id = ? AND status != 'pending'
         ORDER BY answered_at DESC LIMIT ?`,
      )
      .all(teamId, limit) as Row[];
    return rows.map(rowToQuestion);
  }

  /** Pending questions old enough to nudge (created before `cutoff`) that were never nudged. */
  needingNudge(cutoff: number): Question[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions WHERE status = 'pending' AND nudged_at IS NULL AND created_at <= ?
         ORDER BY created_at`,
      )
      .all(cutoff) as Row[];
    return rows.map(rowToQuestion);
  }

  /**
   * Atomically CLAIM a question for nudging: sets nudged_at only if still unset, returning true to
   * exactly one caller. Two overlapping sweeps (the 60s tick is fire-and-forget) can both read the
   * same question from needingNudge(); the `AND nudged_at IS NULL` guard means only the first claim
   * wins, so the loser skips the post — at most one reminder per question, even across processes.
   */
  claimNudge(id: string): boolean {
    const result = this.db
      .prepare(`UPDATE questions SET nudged_at = ? WHERE id = ? AND nudged_at IS NULL`)
      .run(Date.now(), id);
    return result.changes > 0;
  }
}
