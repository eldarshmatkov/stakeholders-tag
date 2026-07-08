import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel, enactOps } from "./ops.ts";
import type { OpContext } from "./ops.ts";
import { buildAliases } from "./config.ts";
import { StateStore } from "./state.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore } from "./routines.ts";
import { AdminStore } from "./admin.ts";
import { WorkspaceStore } from "./workspace.ts";
import type { WorkspaceCeiling } from "./workspace.ts";
import type { OpsMattermostClient, MmUser, MmChannel } from "./mattermost.ts";
import type { Op } from "./prompt.ts";

const ALLOWED = ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5-20251001"];
const ALIASES = buildAliases(ALLOWED);

/** Minimal offline fake — no network, no live Mattermost instance (see mattermost.ts's
 * OpsMattermostClient, introduced specifically so ops.ts is unit-testable this way). */
function fakeMm(
  opts: {
    users?: MmUser[];
    /** Distinct source for getUserFresh (cache-bypassing path). Defaults to `users`; set it
     * differently to prove the admin check reads the fresh roles, not a stale cached copy. */
    freshUsers?: MmUser[];
    channels?: MmChannel[];
    channelMembers?: Record<string, string[]>;
  } = {},
): OpsMattermostClient {
  const users = opts.users ?? [];
  const freshUsers = opts.freshUsers ?? users;
  const channels = opts.channels ?? [];
  const channelMembers = opts.channelMembers ?? {};
  return {
    async getUser(userId: string): Promise<MmUser> {
      const u = users.find((x) => x.id === userId);
      if (u === undefined) throw new Error(`fake mm: no such user ${userId}`);
      return u;
    },
    async getUserFresh(userId: string): Promise<MmUser> {
      const u = freshUsers.find((x) => x.id === userId);
      if (u === undefined) throw new Error(`fake mm: no such user ${userId}`);
      return u;
    },
    async getChannelByNameOrId(nameOrId: string): Promise<MmChannel | undefined> {
      const byId = channels.find((c) => c.id === nameOrId);
      if (byId !== undefined) return byId.type === "O" || byId.type === "P" ? byId : undefined;
      const needle = nameOrId.trim().toLowerCase().replace(/^#/, "");
      return channels.find(
        (c) => (c.type === "O" || c.type === "P") && (c.name.toLowerCase() === needle || c.display_name.toLowerCase() === needle),
      );
    },
    async isChannelMember(channelId: string, userId: string): Promise<boolean> {
      return (channelMembers[channelId] ?? []).includes(userId);
    },
  };
}

const EMPTY_CEILING: WorkspaceCeiling = { roots: {}, allowedTools: [], mcpCatalog: {} };

function makeCtx(
  overrides: Partial<{ requesterId: string; mm: OpsMattermostClient; workspaceCeiling: WorkspaceCeiling }> = {},
): { ctx: OpContext; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "ctm-ops-"));
  const ctx: OpContext = {
    channelId: "chan1",
    rootId: "root1",
    memory: new MemoryStore(dir),
    state: new StateStore(dir),
    routines: new RoutineStore(dir),
    allowedModels: ALLOWED,
    modelAliases: ALIASES,
    requesterId: overrides.requesterId ?? "user1",
    mm: overrides.mm ?? fakeMm(),
    admin: new AdminStore(dir),
    workspace: new WorkspaceStore(dir),
    workspaceCeiling: overrides.workspaceCeiling ?? EMPTY_CEILING,
  };
  return { ctx, dir };
}

test("resolveModel: aliases resolve to allowed ids", () => {
  assert.equal(resolveModel("opus", ALLOWED, ALIASES), "claude-opus-4-8");
  assert.equal(resolveModel("sonnet", ALLOWED, ALIASES), "claude-sonnet-5");
  assert.equal(resolveModel("HAIKU", ALLOWED, ALIASES), "claude-haiku-4-5-20251001");
});

test("resolveModel: exact ids pass through, unknown is null", () => {
  assert.equal(resolveModel("claude-sonnet-5", ALLOWED, ALIASES), "claude-sonnet-5");
  assert.equal(resolveModel("gpt-4", ALLOWED, ALIASES), null);
  assert.equal(resolveModel("claude-3-opus", ALLOWED, ALIASES), null);
});

test("enactOps: set_thread_model via alias updates state", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const outcomes = await enactOps([{ op: "set_thread_model", model: "sonnet" }], ctx);
    assert.equal(outcomes[0].ok, true);
    assert.equal(ctx.state.getThread("root1").model, "claude-sonnet-5");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: unknown model rejected, state untouched", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const outcomes = await enactOps([{ op: "set_channel_default_model", model: "gpt-4" }], ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /allowlist/);
    assert.equal(ctx.state.getChannel("chan1").defaultModel, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: routine with bad cron rejected", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const outcomes = await enactOps(
      [{ op: "routine_create", name: "standup", schedule: "not a cron", instruction: "post standup" }],
      ctx,
    );
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /invalid cron/);
    assert.equal(ctx.routines.list("chan1").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: duplicate routine name rejected", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const ops: Op[] = [
      { op: "routine_create", name: "standup", schedule: "0 9 * * 1-5", instruction: "post standup" },
      { op: "routine_create", name: "Standup", schedule: "0 10 * * *", instruction: "another" },
    ];
    const outcomes = await enactOps(ops, ctx);
    assert.equal(outcomes[0].ok, true);
    assert.equal(outcomes[1].ok, false);
    assert.match(outcomes[1].detail, /already exists/);
    assert.equal(ctx.routines.list("chan1").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: routine enable/delete by name, missing name rejected", async () => {
  const { ctx, dir } = makeCtx();
  try {
    await enactOps([{ op: "routine_create", name: "digest", schedule: "0 8 * * *", instruction: "digest" }], ctx);
    const off = await enactOps([{ op: "routine_set_enabled", name: "digest", enabled: false }], ctx);
    assert.equal(off[0].ok, true);
    assert.equal(ctx.routines.list("chan1")[0].enabled, false);

    const missing = await enactOps([{ op: "routine_delete", name: "nope" }], ctx);
    assert.equal(missing[0].ok, false);

    const del = await enactOps([{ op: "routine_delete", name: "digest" }], ctx);
    assert.equal(del[0].ok, true);
    assert.equal(ctx.routines.list("chan1").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: memory add/remove and unknown id rejected", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const added = await enactOps([{ op: "memory_add", text: "deploys happen on Fridays" }], ctx);
    assert.equal(added[0].ok, true);
    const entries = ctx.memory.list("chan1");
    assert.equal(entries.length, 1);

    const bad = await enactOps([{ op: "memory_remove", id: "zzzzzz" }], ctx);
    assert.equal(bad[0].ok, false);

    const removed = await enactOps([{ op: "memory_remove", id: entries[0].id }], ctx);
    assert.equal(removed[0].ok, true);
    assert.equal(ctx.memory.list("chan1").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enactOps: quiet_mode toggles channel state; unknown op rejected", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const on = await enactOps([{ op: "quiet_mode", enabled: true }], ctx);
    assert.equal(on[0].ok, true);
    assert.equal(ctx.state.getChannel("chan1").quiet, true);

    const unknown = await enactOps([{ op: "self_destruct" } as unknown as Op], ctx);
    assert.equal(unknown[0].ok, false);
    assert.match(unknown[0].detail, /unknown op/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// workspace_set / workspace_clear — admin-gated via a LIVE Mattermost role
// check on the real requester, never anything the model's JSON claims.
// ---------------------------------------------------------------------------

const ADMIN_USER: MmUser = { id: "admin1", username: "root", roles: "system_user system_admin" };
const REGULAR_USER: MmUser = { id: "user1", username: "bob", roles: "system_user" };
const FULL_CEILING: WorkspaceCeiling = {
  roots: { "app-a": "/srv/repos/app-a" },
  allowedTools: ["Read", "Bash"],
  mcpCatalog: { github: { type: "stdio", command: "gh-mcp" } },
};

test("workspace_set: non-admin requester is rejected, nothing persisted", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "user1",
    mm: fakeMm({ users: [REGULAR_USER] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    const outcomes = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /system admin/);
    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: admin requester outside the ceiling (root/tool/mcp) is rejected, nothing persisted", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    const badRoot = await enactOps(
      [{ op: "workspace_set", rootName: "not-a-real-root", tools: [], mcpServers: [] }],
      ctx,
    );
    assert.equal(badRoot[0].ok, false);
    assert.match(badRoot[0].detail, /not an operator-approved workspace root/);

    const badTool = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Write"], mcpServers: [] }],
      ctx,
    );
    assert.equal(badTool[0].ok, false);
    assert.match(badTool[0].detail, /not on the operator allowlist/);

    const badMcp = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: ["not-cataloged"] }],
      ctx,
    );
    assert.equal(badMcp[0].ok, false);
    assert.match(badMcp[0].detail, /not in the operator catalog/);

    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: admin requester within the ceiling succeeds and persists; workspace_clear reverts it", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    const set = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read", "Bash"], mcpServers: ["github"] }],
      ctx,
    );
    assert.equal(set[0].ok, true);
    assert.deepEqual(ctx.workspace.get("chan1"), { rootName: "app-a", tools: ["Read", "Bash"], mcpServers: ["github"] });

    // A non-admin cannot clear it either — same enforcement both directions.
    const nonAdminClear = await enactOps(
      [{ op: "workspace_clear" }],
      { ...ctx, requesterId: "user1", mm: fakeMm({ users: [REGULAR_USER] }) },
    );
    assert.equal(nonAdminClear[0].ok, false);
    assert.notEqual(ctx.workspace.get("chan1"), undefined);

    const cleared = await enactOps([{ op: "workspace_clear" }], ctx);
    assert.equal(cleared[0].ok, true);
    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: admin check reads FRESH roles, not a stale cached copy (demotion takes effect)", async () => {
  // Regression: the enactment path must call getUserFresh, so an admin demoted after their roles
  // were first cached can no longer bind a workspace. `users` (the cached path) still says admin;
  // `freshUsers` reflects the demotion. A grant here would mean the check read the stale cache.
  const demoted: MmUser = { id: "admin1", username: "root", roles: "system_user" };
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER], freshUsers: [demoted] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    const outcomes = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /system admin/);
    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: routine/intro context (no live requester) always rejects", async () => {
  // bot.ts passes requesterId "" for routine/intro deliveries — there is no human to admin-check.
  const { ctx, dir } = makeCtx({ requesterId: "", mm: fakeMm({ users: [ADMIN_USER] }), workspaceCeiling: FULL_CEILING });
  try {
    const outcomes = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: [], mcpServers: [] }],
      ctx,
    );
    assert.equal(outcomes[0].ok, false);
    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// read_channel — never admin-gated, but only ever reaches channels the bot is
// already a member of, and still respects the current admin channelPolicy.
// ---------------------------------------------------------------------------

const OTHER_CHANNEL: MmChannel = { id: "chan2", type: "O", name: "eng-updates", display_name: "Eng Updates", team_id: "team1" };
const DM_CHANNEL: MmChannel = { id: "dm1", type: "D", name: "dm1", display_name: "dm1", team_id: "" };

test("read_channel: resolves a channel the bot belongs to by name (case-insensitive) and returns its id", async () => {
  const { ctx, dir } = makeCtx({
    mm: fakeMm({ channels: [OTHER_CHANNEL], channelMembers: { chan2: ["user1"] } }),
  });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "Eng-Updates" }], ctx);
    assert.equal(outcomes[0].ok, true);
    assert.deepEqual(outcomes[0].data, { channelId: "chan2", channelName: "Eng Updates" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: a channel the bot is not a member of is an explicit decline, not a fetch", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ channels: [] }) });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "some-other-channel" }], ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /not a member of/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: a DM channel id never resolves — cannot be used to leak DM content cross-channel", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ channels: [DM_CHANNEL] }) });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "dm1" }], ctx);
    assert.equal(outcomes[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: requester who is NOT themselves a member of the target channel is declined — confused-deputy fix (the bot's own membership is never sufficient)", async () => {
  const { ctx, dir } = makeCtx({
    // The bot belongs to chan2, but the requester ("user1") does not — e.g. chan2 is a private
    // channel the requester was never added to, even though it's visible to the bot for other reasons.
    mm: fakeMm({ channels: [OTHER_CHANNEL], channelMembers: { chan2: ["someone-else"] } }),
  });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "eng-updates" }], ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /you must be a member/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: routine/intro context (no live requester) always rejects, even for a channel the bot belongs to", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "",
    mm: fakeMm({ channels: [OTHER_CHANNEL] }), // no channelMembers entries — "" is never a member of anything
  });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "eng-updates" }], ctx);
    assert.equal(outcomes[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: respects the current admin channelPolicy for the TARGET channel", async () => {
  const { ctx, dir } = makeCtx({
    mm: fakeMm({ channels: [OTHER_CHANNEL], channelMembers: { chan2: ["user1"] } }),
  });
  try {
    ctx.admin.setPolicy("allowlist"); // chan2 not allow-listed
    const blocked = await enactOps([{ op: "read_channel", channel: "eng-updates" }], ctx);
    assert.equal(blocked[0].ok, false);
    assert.match(blocked[0].detail, /not enabled under the current admin policy/);

    ctx.admin.allowChannel("chan2");
    const allowed = await enactOps([{ op: "read_channel", channel: "eng-updates" }], ctx);
    assert.equal(allowed[0].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
