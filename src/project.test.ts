import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, normalizeRole, isTaskStatus, collapseStakeholderText, defangGroupMentions } from "./project.ts";

function withStore(fn: (store: ProjectStore, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ctm-proj-"));
  const store = new ProjectStore(dir);
  try {
    fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("normalizeRole: lowercases, collapses whitespace, rejects junk", () => {
  assert.equal(normalizeRole("  Design "), "design");
  assert.equal(normalizeRole("Back  End"), "back end");
  assert.equal(normalizeRole("QA_lead-2"), "qa_lead-2");
  assert.equal(normalizeRole(""), null);
  assert.equal(normalizeRole("-starts-bad"), null);
  assert.equal(normalizeRole("x".repeat(33)), null);
  assert.equal(normalizeRole("naughty\nrole"), "naughty role", "newlines collapse to spaces");
  assert.equal(normalizeRole("role!injection"), null, "punctuation outside [a-z0-9 _-] rejects");
});

test("isTaskStatus: accepts the five statuses only", () => {
  assert.equal(isTaskStatus("todo"), true);
  assert.equal(isTaskStatus("in_progress"), true);
  assert.equal(isTaskStatus("cancelled"), true);
  assert.equal(isTaskStatus("shipped"), false);
});

test("roles: assign/list/holders/has/remove round-trip, team isolation", () => {
  withStore((store) => {
    store.assignRole("teamA", "u1", "marta", "design");
    store.assignRole("teamA", "u2", "eldar", "product");
    store.assignRole("teamA", "u3", "sofia", "design");
    store.assignRole("teamB", "u1", "marta", "backend");

    assert.deepEqual(
      store.listRoles("teamA").map((r) => `${r.role}:${r.username}`),
      ["design:marta", "design:sofia", "product:eldar"],
    );
    assert.deepEqual(
      store.holdersOf("teamA", "design").map((r) => r.userId),
      ["u1", "u3"],
    );
    assert.equal(store.userHasRole("teamA", "u1", "design"), true);
    assert.equal(store.userHasRole("teamA", "u1", "backend"), false);
    assert.equal(store.userHasRole("teamB", "u1", "backend"), true);

    // re-assign refreshes the username snapshot instead of duplicating
    store.assignRole("teamA", "u1", "marta-renamed", "design");
    assert.equal(store.holdersOf("teamA", "design").length, 2);
    assert.equal(store.holdersOf("teamA", "design").find((r) => r.userId === "u1")?.username, "marta-renamed");

    assert.equal(store.removeRole("teamA", "u1", "design"), true);
    assert.equal(store.removeRole("teamA", "u1", "design"), false, "second remove fails");
    assert.equal(store.userHasRole("teamA", "u1", "design"), false);
  });
});

test("tasks: create appends position, duplicate-title lookup is active-only and case-insensitive", () => {
  withStore((store) => {
    const base = {
      teamId: "teamA",
      detail: "",
      dependsOn: [] as string[],
      channelId: "chan1",
      rootId: "root1",
      createdBy: "u1",
      createdByUsername: "eldar",
    };
    const t1 = store.createTask({ ...base, title: "Auth rework" });
    const t2 = store.createTask({ ...base, title: "Payments flow" });
    assert.equal(t1.position, 1);
    assert.equal(t2.position, 2);
    assert.equal(t1.status, "todo");

    assert.equal(store.findActiveTaskByTitle("teamA", "auth REWORK")?.id, t1.id);
    assert.equal(store.findActiveTaskByTitle("teamB", "auth rework"), undefined, "team isolation");

    // done/cancelled tasks stop blocking the title
    store.updateTask("teamA", t1.id, { status: "done" });
    assert.equal(store.findActiveTaskByTitle("teamA", "Auth rework"), undefined);
    assert.deepEqual(
      store.listActiveTasks("teamA").map((t) => t.id),
      [t2.id],
    );
    assert.equal(store.listAllTasks("teamA").length, 2);
  });
});

test("tasks: update patches status/detail, unknown id returns undefined", () => {
  withStore((store) => {
    const t = store.createTask({
      teamId: "teamA",
      title: "Modal design",
      detail: "old",
      dependsOn: [],
      channelId: "c",
      rootId: "",
      createdBy: "u1",
      createdByUsername: "eldar",
    });
    const updated = store.updateTask("teamA", t.id, { status: "in_progress", detail: "new" });
    assert.equal(updated?.status, "in_progress");
    assert.equal(updated?.detail, "new");
    assert.ok((updated?.updatedAt ?? 0) >= t.updatedAt);
    assert.equal(store.updateTask("teamA", "nope", { status: "done" }), undefined);
    assert.equal(store.updateTask("teamB", t.id, { status: "done" }), undefined, "wrong team never matches");
  });
});

test("tasks: reposition renumbers ranks — a NEWER task really moves to position 1, past-the-end means last", () => {
  withStore((store) => {
    const base = {
      teamId: "teamA",
      detail: "",
      dependsOn: [] as string[],
      channelId: "c",
      rootId: "",
      createdBy: "u1",
      createdByUsername: "eldar",
    };
    const a = store.createTask({ ...base, title: "alpha" });
    const b = store.createTask({ ...base, title: "beta" });
    const c = store.createTask({ ...base, title: "gamma" });

    // The regression the review caught: without renumbering, a rank collision made
    // the OLDER task sort first and "move to position 1" silently did nothing.
    store.updateTask("teamA", c.id, { position: 1 });
    assert.deepEqual(
      store.listActiveTasks("teamA").map((t) => t.title),
      ["gamma", "alpha", "beta"],
    );
    assert.deepEqual(
      store.listActiveTasks("teamA").map((t) => t.position),
      [1, 2, 3],
      "ranks stay contiguous after a move",
    );

    store.updateTask("teamA", c.id, { position: 99 });
    assert.deepEqual(
      store.listActiveTasks("teamA").map((t) => t.title),
      ["alpha", "beta", "gamma"],
      "past-the-end clamps to last",
    );

    // Completed tasks drop out of the ranked list; repositioning the rest stays coherent.
    store.updateTask("teamA", a.id, { status: "done" });
    store.updateTask("teamA", c.id, { position: 1 });
    assert.deepEqual(
      store.listActiveTasks("teamA").map((t) => t.title),
      ["gamma", "beta"],
    );
  });
});

test("tasks: dependsOn persists and reads back", () => {
  withStore((store) => {
    const base = {
      teamId: "teamA",
      detail: "",
      channelId: "c",
      rootId: "",
      createdBy: "u1",
      createdByUsername: "eldar",
    };
    const t1 = store.createTask({ ...base, title: "first", dependsOn: [] });
    const t2 = store.createTask({ ...base, title: "second", dependsOn: [t1.id] });
    assert.deepEqual(store.getTask("teamA", t2.id)?.dependsOn, [t1.id]);
  });
});

test("questions: ask -> pending -> answer lifecycle with counts", () => {
  withStore((store) => {
    const q1 = store.createQuestion({
      teamId: "teamA",
      channelId: "chan1",
      rootId: "rootX",
      role: "design",
      question: "Modal or inline?",
      askedBy: "u-req",
      askedByUsername: "eldar",
      holders: ["marta"],
    });
    const q2 = store.createQuestion({
      teamId: "teamA",
      channelId: "chan1",
      rootId: "rootX",
      role: "backend",
      question: "New endpoint or extend existing?",
      askedBy: "u-req",
      askedByUsername: "eldar",
      holders: ["dev"],
    });
    store.createQuestion({
      teamId: "teamA",
      channelId: "chan2",
      rootId: "rootY",
      role: "design",
      question: "Elsewhere",
      askedBy: "u-req",
      askedByUsername: "eldar",
      holders: ["marta"],
    });

    assert.equal(store.hasPendingForThread("rootX"), true);
    assert.equal(store.pendingForThread("rootX").length, 2);
    assert.equal(store.pendingForThread("rootX").filter((q) => q.role === "design").length, 1);
    assert.deepEqual(q1.holders, ["marta"]);
    assert.deepEqual(store.getQuestion(q1.id)?.holders, ["marta"]);
    assert.equal(store.pendingCountElsewhere("teamA", "rootX"), 1);

    assert.equal(store.answerQuestion(q1.id, { answeredBy: "u-marta", answeredByUsername: "marta", answer: "Modal." }), true);
    assert.equal(
      store.answerQuestion(q1.id, { answeredBy: "u-x", answeredByUsername: "x", answer: "again" }),
      false,
      "answering twice fails",
    );
    const answered = store.getQuestion(q1.id);
    assert.equal(answered?.status, "answered");
    assert.equal(answered?.answeredBy, "u-marta");
    assert.equal(answered?.answer, "Modal.");

    assert.equal(store.overrideQuestion(q2.id, "Assume: extend existing endpoint"), true);
    assert.equal(store.overrideQuestion(q2.id, "again"), false);
    assert.equal(store.getQuestion(q2.id)?.status, "overridden");
    assert.equal(store.hasPendingForThread("rootX"), false);

    const decisions = store.recentDecisions("teamA", 10);
    assert.equal(decisions.length, 2);
    assert.ok(decisions.every((d) => d.status !== "pending"));
  });
});

test("questions: nudge selection honors cutoff and once-only marking", () => {
  withStore((store) => {
    const q = store.createQuestion({
      teamId: "teamA",
      channelId: "chan1",
      rootId: "rootX",
      role: "design",
      question: "Ping?",
      askedBy: "u-req",
      askedByUsername: "eldar",
      holders: ["marta"],
    });
    assert.equal(store.needingNudge(Date.now() - 60_000).length, 0, "too fresh to nudge");
    assert.equal(store.needingNudge(Date.now() + 60_000).length, 1);
    assert.equal(store.claimNudge(q.id), true, "first claim wins");
    assert.equal(store.claimNudge(q.id), false, "a second (overlapping) sweep's claim loses");
    assert.equal(store.needingNudge(Date.now() + 60_000).length, 0, "never nudged twice");
  });
});

test("persistence: a reopened store sees the same data (real file, WAL mode)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-proj-"));
  try {
    const store = new ProjectStore(dir);
    store.assignRole("teamA", "u1", "marta", "design");
    store.createTask({
      teamId: "teamA",
      title: "persisted",
      detail: "",
      dependsOn: [],
      channelId: "c",
      rootId: "",
      createdBy: "u1",
      createdByUsername: "eldar",
    });
    store.close();

    const reopened = new ProjectStore(dir);
    try {
      assert.equal(reopened.listRoles("teamA").length, 1);
      assert.equal(reopened.listAllTasks("teamA")[0]?.title, "persisted");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("role descriptions: per (team, role), survive holder churn, update in place, absent = undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-proj-"));
  const store = new ProjectStore(dir);
  try {
    assert.equal(store.getRoleDescription("team1", "design"), undefined);
    store.setRoleDescription("team1", "design", "owns UI/UX");
    assert.equal(store.getRoleDescription("team1", "design"), "owns UI/UX");

    // Belongs to the role, not the holder: removing every holder keeps the description.
    store.assignRole("team1", "u1", "marta", "design");
    store.removeRole("team1", "u1", "design");
    assert.equal(store.getRoleDescription("team1", "design"), "owns UI/UX");

    store.setRoleDescription("team1", "design", "owns UI, UX, and tokens");
    assert.equal(store.getRoleDescription("team1", "design"), "owns UI, UX, and tokens");

    // Team-scoped: another team's identically-named role is independent.
    assert.equal(store.getRoleDescription("team2", "design"), undefined);
    store.setRoleDescription("team1", "backend", "owns API contracts");
    // Compare entries, not the object: listRoleDescriptions deliberately returns a
    // null-prototype record (see the "constructor" test below), which deepEqual distinguishes.
    assert.deepEqual(Object.entries(store.listRoleDescriptions("team1")).sort(), [
      ["backend", "owns API contracts"],
      ["design", "owns UI, UX, and tokens"],
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('role descriptions: a role named "constructor" never resolves through the prototype (regression)', () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-proj-"));
  const store = new ProjectStore(dir);
  try {
    // normalizeRole accepts "constructor" as a role name; with a plain {} the missing-description
    // lookup resolved to Object.prototype.constructor — a FUNCTION — which passed the
    // `desc !== undefined` render guard and crashed list-roles' sanitizeForTerminal.
    assert.equal(normalizeRole("Constructor"), "constructor");
    store.assignRole("team1", "u1", "marta", "constructor");
    const descriptions = store.listRoleDescriptions("team1");
    assert.equal(descriptions["constructor"], undefined, "no stored description must mean undefined, never a function");
    assert.equal(Object.hasOwn(descriptions, "constructor"), false);

    store.setRoleDescription("team1", "constructor", "owns the build pipeline");
    assert.equal(store.listRoleDescriptions("team1")["constructor"], "owns the build pipeline");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collapseStakeholderText + defangGroupMentions: shared neutralization helpers (chat AND CLI paths)", () => {
  assert.equal(collapseStakeholderText("  owns\nUI\t and  UX  "), "owns UI and UX");
  const defanged = defangGroupMentions("ping @channel and @ALL and @here now");
  assert.ok(!defanged.includes("@channel"), "@channel broken up");
  assert.ok(!/@ALL\b/.test(defanged), "@all broken up case-insensitively");
  assert.ok(!defanged.includes("@here"), "@here broken up");
  assert.ok(defanged.includes("​"), "zero-width space inserted");
  // Plain user mentions survive untouched.
  assert.equal(defangGroupMentions("ask @marta"), "ask @marta");
});

// ---------------------------------------------------------------------------
// Task auto-close (owner-confirmed) — arm/clear/lookup, atomic claim, migration.
// ---------------------------------------------------------------------------

const taskBase = {
  teamId: "teamA",
  detail: "",
  dependsOn: [] as string[],
  channelId: "chan1",
  rootId: "root1",
  createdBy: "u1",
  createdByUsername: "eldar",
};

test("auto-close: arm/lookup/clear round-trip; hasClosePendingForThread gate", () => {
  withStore((store) => {
    const t = store.createTask({ ...taskBase, title: "ship it" });
    store.updateTask("teamA", t.id, { status: "in_progress" });
    assert.equal(store.hasClosePendingForThread("root1"), false, "not armed initially");
    assert.equal(store.closePendingTaskForThread("root1"), undefined);

    assert.equal(store.setClosePending("teamA", t.id), true, "arms an in-flight task");
    assert.equal(store.hasClosePendingForThread("root1"), true);
    const armed = store.closePendingTaskForThread("root1");
    assert.equal(armed?.id, t.id);
    assert.ok(typeof armed?.closePendingAt === "number", "closePendingAt is set");
    assert.equal(armed?.closeNudgedAt, undefined);

    store.clearClosePending("teamA", t.id);
    assert.equal(store.hasClosePendingForThread("root1"), false, "disarmed");
    assert.equal(store.getTask("teamA", t.id)?.closePendingAt, undefined);
  });
});

test("auto-close: setClosePending is atomic-once and only for active tasks", () => {
  withStore((store) => {
    const t = store.createTask({ ...taskBase, title: "one" });
    assert.equal(store.setClosePending("teamA", t.id), true, "arms a todo task");
    assert.equal(store.setClosePending("teamA", t.id), false, "second arm while already armed is a no-op");

    const done = store.createTask({ ...taskBase, title: "two" });
    store.updateTask("teamA", done.id, { status: "done" });
    assert.equal(store.setClosePending("teamA", done.id), false, "cannot arm a closed task");
  });
});

test("auto-close: closing (done/cancelled) disarms any pending close-confirmation", () => {
  withStore((store) => {
    for (const status of ["done", "cancelled"] as const) {
      const t = store.createTask({ ...taskBase, title: `close-${status}` });
      store.setClosePending("teamA", t.id);
      store.claimCloseNudge(t.id);
      assert.equal(store.hasClosePendingForThread("root1"), true);
      store.updateTask("teamA", t.id, { status });
      assert.equal(store.hasClosePendingForThread("root1"), false, `${status} clears close_pending_at`);
      assert.equal(store.getTask("teamA", t.id)?.closeNudgedAt, undefined, "and close_nudged_at");
    }
  });
});

test("auto-close: claimCloseNudge fires once; closePendingTasks lists armed", () => {
  withStore((store) => {
    const t = store.createTask({ ...taskBase, title: "nudge me" });
    store.setClosePending("teamA", t.id);
    assert.deepEqual(store.closePendingTasks().map((x) => x.id), [t.id]);
    assert.equal(store.claimCloseNudge(t.id), true, "first claim wins");
    assert.equal(store.claimCloseNudge(t.id), false, "second claim loses (one reminder only)");
    // An un-armed task is never claimable.
    const other = store.createTask({ ...taskBase, title: "not armed" });
    assert.equal(store.claimCloseNudge(other.id), false);
  });
});

test("auto-close: openTasksByRoot returns only active tasks for the thread", () => {
  withStore((store) => {
    const a = store.createTask({ ...taskBase, title: "a", rootId: "rootX" });
    const b = store.createTask({ ...taskBase, title: "b", rootId: "rootX" });
    store.createTask({ ...taskBase, title: "c", rootId: "rootY" });
    store.updateTask("teamA", b.id, { status: "done" });
    assert.deepEqual(store.openTasksByRoot("teamA", "rootX").map((t) => t.id), [a.id], "done task excluded");
    assert.deepEqual(store.openTasksByRoot("teamA", "rootY").map((t) => t.title), ["c"]);
    assert.deepEqual(store.openTasksByRoot("teamA", ""), [], "empty rootId never matches");
    assert.deepEqual(store.openTasksByRoot("teamB", "rootX"), [], "team isolation");
  });
});

test("auto-close migration: ensureCloseConfirmColumns adds columns to a pre-existing tasks table", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-proj-mig-"));
  try {
    // Simulate a DB created BEFORE the auto-close columns existed: the old tasks DDL (no
    // close_pending_at / close_nudged_at) + one row.
    const raw = new DatabaseSync(join(dir, "stakeholders.db"));
    raw.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, team_id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo', position INTEGER NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]',
      channel_id TEXT NOT NULL, root_id TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL,
      created_by_username TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
    raw.prepare(
      `INSERT INTO tasks (id, team_id, title, position, channel_id, created_by, created_at, updated_at)
       VALUES ('old1', 'teamA', 'legacy', 1, 'c', 'u1', 1, 1)`,
    ).run();
    raw.close();

    // Opening the store runs ensureCloseConfirmColumns (the SCHEMA's CREATE TABLE IF NOT EXISTS is a
    // no-op on the existing table, so the ALTER is what adds the columns).
    const store = new ProjectStore(dir);
    try {
      const t = store.getTask("teamA", "old1");
      assert.equal(t?.title, "legacy");
      assert.equal(t?.closePendingAt, undefined, "pre-existing row reads back as not-armed");
      assert.equal(store.setClosePending("teamA", "old1"), true, "the new column is usable after migration");
      assert.equal(store.getTask("teamA", "old1")?.closePendingAt !== undefined, true, "arm persisted via the migrated column");
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
