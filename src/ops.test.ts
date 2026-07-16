import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel, enactOps, opWarnings } from "./ops.ts";
import type { OpContext } from "./ops.ts";
import { buildAliases } from "./config.ts";
import { StateStore } from "./state.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore } from "./routines.ts";
import { AdminStore } from "./admin.ts";
import { WorkspaceStore } from "./workspace.ts";
import type { WorkspaceCeiling } from "./workspace.ts";
import { ProjectStore } from "./project.ts";
import { PresetStore } from "./presets.ts";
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
    /** teamId -> member ids. Omitted entirely = permissive (everyone is a member), so existing
     * role tests need no setup; set it to exercise role_set's team-membership rejection. */
    teamMembers?: Record<string, string[]>;
  } = {},
): OpsMattermostClient {
  const users = opts.users ?? [];
  const freshUsers = opts.freshUsers ?? users;
  const channels = opts.channels ?? [];
  const channelMembers = opts.channelMembers ?? {};
  const teamMembers = opts.teamMembers;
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
    // Always-live resolution (role_set/role_remove target lookup) — reads the fresh list.
    async getUserByUsername(username: string): Promise<MmUser | undefined> {
      return freshUsers.find((x) => x.username === username);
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
    async isTeamMember(teamId: string, userId: string): Promise<boolean> {
      if (teamMembers === undefined) return true;
      return (teamMembers[teamId] ?? []).includes(userId);
    },
  };
}

const EMPTY_CEILING: WorkspaceCeiling = { roots: {}, allowedTools: [], mcpCatalog: {}, allowedSkills: [] };

function makeCtx(
  overrides: Partial<{
    requesterId: string;
    teamId: string;
    rootId: string;
    mm: OpsMattermostClient;
    workspaceCeiling: WorkspaceCeiling;
    backendSupportsWorkspaces: boolean;
    backendSupportsCallParams: boolean;
    botUsername: string;
  }> = {},
): { ctx: OpContext; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "ctm-ops-"));
  const ctx: OpContext = {
    channelId: "chan1",
    rootId: overrides.rootId ?? "root1",
    teamId: overrides.teamId ?? "team1",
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
    backendSupportsWorkspaces: overrides.backendSupportsWorkspaces ?? true,
    project: new ProjectStore(dir),
    presets: new PresetStore(dir),
    backendSupportsCallParams: overrides.backendSupportsCallParams ?? true,
    botUsername: overrides.botUsername ?? "stakeholders-tag",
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
  allowedSkills: [],
};

test("workspace_set: rejected up front on a backend that can't run workspaces, nothing persisted", async () => {
  // Guard for any backend whose supportsWorkspaces is false: binding would wedge the channel (every
  // later turn declines at the backend, including the workspace_clear op that would undo it). Both
  // shipped backends now support workspaces (claude natively, opencode via worktree+PWD isolation),
  // so this exercises the guard with a synthetic backendSupportsWorkspaces=false.
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER] }),
    workspaceCeiling: FULL_CEILING,
    backendSupportsWorkspaces: false,
  });
  try {
    const outcomes = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /does not support workspaces/);
    assert.equal(ctx.workspace.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: a ceiling-valid grant the BACKEND can't run is rejected before persisting (no wedged channel)", async () => {
  // Both shipped backends set supportsWorkspaces=true, but opencode declines some ceiling-valid
  // grants at call time (scoped patterns, MCP, non-toplevel roots). Persisting one would make
  // EVERY later turn throw at the backend — including the workspace_clear needed to undo it — so
  // the op runs the backend's own preflight (Backend.validateWorkspaceGrant) before the write.
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    const requests: unknown[] = [];
    ctx.validateWorkspaceGrant = async (request) => {
      requests.push(request);
      return { ok: false, reason: "scoped tool patterns are not supported on the opencode backend" };
    };
    const rejected = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(rejected[0].ok, false);
    assert.match(rejected[0].detail, /cannot run this grant.*scoped tool patterns/);
    assert.equal(ctx.workspace.get("chan1"), undefined, "nothing persisted");
    // The preflight sees the RESOLVED grant (what the backend will actually run) — resolved cwd,
    // catalog-filtered MCP, and ceiling-defaulted skills ([] under this empty-skills ceiling), not
    // the raw op — so a set-time verdict can't drift from the call-time one.
    assert.deepEqual(requests, [{ cwd: "/srv/repos/app-a", tools: ["Read"], mcpServerNames: [], skills: [] }]);

    ctx.validateWorkspaceGrant = async () => ({ ok: true });
    const accepted = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(accepted[0].ok, true);
    assert.notEqual(ctx.workspace.get("chan1"), undefined, "a runnable grant persists");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set: a preflight WARNING on a runnable grant reaches the POSTED reply via opWarnings (bind not blocked)", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER] }),
    workspaceCeiling: FULL_CEILING,
  });
  try {
    ctx.validateWorkspaceGrant = async () => ({
      ok: true,
      warning: "this repo has relative-path remote URL(s) (origin → ../up.git) — pushes from the isolated worktree will fail",
    });
    const outcomes = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(outcomes[0].ok, true, "a warning never blocks the bind");
    assert.match(outcomes[0].detail, /workspace bound to "app-a"/);
    assert.equal(outcomes[0].warning !== undefined, true, "warning rides the outcome, not the log-only detail");
    // Delivery is what matters: ok-op details never reach the channel, opWarnings lines do —
    // this is the exact line bot.ts appends to the posted reply.
    const lines = opWarnings(outcomes);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^⚠️ workspace_set: this repo has relative-path remote URL/);
    assert.notEqual(ctx.workspace.get("chan1"), undefined, "grant persisted despite the warning");

    // And the no-warning path stays silent: no ⚠️ line, no warning field.
    ctx.workspace.clear("chan1");
    ctx.validateWorkspaceGrant = async () => ({ ok: true });
    const clean = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
      ctx,
    );
    assert.equal(clean[0].ok, true);
    assert.equal(clean[0].warning, undefined);
    assert.deepEqual(opWarnings(clean), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test("workspace_set: a skills allowlist is validated against the ceiling, requires the Skill tool, and persists", async () => {
  const skillCeiling: WorkspaceCeiling = {
    roots: { "app-a": "/srv/repos/app-a" },
    allowedTools: ["Read", "Skill"],
    mcpCatalog: {},
    allowedSkills: ["analytics", "ship-feature"],
  };
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm: fakeMm({ users: [ADMIN_USER] }), workspaceCeiling: skillCeiling });
  try {
    // Skill outside the ceiling -> rejected, nothing persisted.
    const badSkill = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics", "deploy"] }],
      ctx,
    );
    assert.equal(badSkill[0].ok, false);
    assert.match(badSkill[0].detail, /deploy/);
    assert.equal(ctx.workspace.get("chan1"), undefined);

    // Skills requested without the Skill tool -> rejected.
    const noSkillTool = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [], skills: ["analytics"] }],
      ctx,
    );
    assert.equal(noSkillTool[0].ok, false);
    assert.match(noSkillTool[0].detail, /requires the "Skill" tool/);

    // Valid subset -> persists the allowlist verbatim.
    const ok = await enactOps(
      [{ op: "workspace_set", rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics"] }],
      ctx,
    );
    assert.equal(ok[0].ok, true);
    assert.match(ok[0].detail, /skills: analytics/);
    assert.deepEqual(ctx.workspace.get("chan1"), { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics"] });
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

test("read_channel: Mattermost lookup and membership outages surface the real error, never a false non-membership", async () => {
  const lookupMm = fakeMm();
  lookupMm.getChannelByNameOrId = async () => {
    throw new Error("Mattermost channel listing failed");
  };
  const first = makeCtx({ mm: lookupMm });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "eng-updates" }], first.ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /channel listing failed/);
    assert.doesNotMatch(outcomes[0].detail, /not a member/);
  } finally {
    rmSync(first.dir, { recursive: true, force: true });
  }

  const membershipMm = fakeMm({ channels: [OTHER_CHANNEL] });
  membershipMm.isChannelMember = async () => {
    throw new Error("Mattermost membership check failed");
  };
  const second = makeCtx({ mm: membershipMm });
  try {
    const outcomes = await enactOps([{ op: "read_channel", channel: "eng-updates" }], second.ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /membership check failed/);
    assert.doesNotMatch(outcomes[0].detail, /you must be a member/);
  } finally {
    rmSync(second.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Stakeholder layer ops — role_set/role_remove are admin-gated like
// workspace_set; ask/answer/override are validated against ground truth
// (role registry, live channel membership, the triggering post's real author).
// ---------------------------------------------------------------------------

const MARTA: MmUser = { id: "u-marta", username: "marta", roles: "system_user" };
const BOT_USER: MmUser = { id: "u-bot", username: "beepboop", roles: "system_user", is_bot: true };

test("role_set: non-admin requester rejected; admin assigns; role_remove round-trip", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "user1",
    mm: fakeMm({ users: [REGULAR_USER, ADMIN_USER, MARTA] }),
  });
  try {
    const denied = await enactOps([{ op: "role_set", username: "marta", role: "design" }], ctx);
    assert.equal(denied[0].ok, false);
    assert.match(denied[0].detail, /system admin/);
    assert.equal(ctx.project.listRoles("team1").length, 0);

    const asAdmin = { ...ctx, requesterId: "admin1" };
    // A brand-new role WITHOUT a description is rejected: the model must first ask the assigning
    // admin what the role owns (daemon-side backstop for the prompt-side instruction).
    const noDesc = await enactOps([{ op: "role_set", username: "marta", role: "design" }], asAdmin);
    assert.equal(noDesc[0].ok, false);
    assert.match(noDesc[0].detail, /no description yet — ask the assigning admin/);
    assert.equal(ctx.project.listRoles("team1").length, 0);

    // Leading "@", surrounding whitespace, AND mixed case are all normalized to the lowercase
    // server record (matching Mattermost's own normalization) — "@Marta " used to 404 on the raw casing.
    const set = await enactOps(
      [{ op: "role_set", username: "@Marta ", role: " Design", description: "owns UI/UX and interface copy" }],
      asAdmin,
    );
    assert.equal(set[0].ok, true);
    assert.match(set[0].detail, /@marta now holds the "design" role/);
    assert.match(set[0].detail, /owns: owns UI\/UX and interface copy/);
    assert.equal(ctx.project.userHasRole("team1", "u-marta", "design"), true);
    assert.equal(ctx.project.getRoleDescription("team1", "design"), "owns UI/UX and interface copy");

    // The role is described now: adding/re-adding a holder needs no description (it is kept)...
    const again = await enactOps([{ op: "role_set", username: "marta", role: "design" }], asAdmin);
    assert.equal(again[0].ok, true);
    assert.equal(ctx.project.getRoleDescription("team1", "design"), "owns UI/UX and interface copy");
    // ...and providing one updates it.
    const updated = await enactOps(
      [{ op: "role_set", username: "marta", role: "design", description: "owns UI, UX, and design tokens" }],
      asAdmin,
    );
    assert.equal(updated[0].ok, true);
    assert.match(updated[0].detail, /description updated/);
    assert.equal(ctx.project.getRoleDescription("team1", "design"), "owns UI, UX, and design tokens");

    const removedMissing = await enactOps([{ op: "role_remove", username: "marta", role: "backend" }], asAdmin);
    assert.equal(removedMissing[0].ok, false);
    const removed = await enactOps([{ op: "role_remove", username: "marta", role: "design" }], asAdmin);
    assert.equal(removed[0].ok, true);
    assert.equal(ctx.project.userHasRole("team1", "u-marta", "design"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("role_set: unknown username, bot target, invalid role name, and DM context all rejected", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER, BOT_USER] }),
  });
  try {
    const noUser = await enactOps([{ op: "role_set", username: "ghost", role: "design" }], ctx);
    assert.equal(noUser[0].ok, false);
    assert.match(noUser[0].detail, /no Mattermost user/);

    const bot = await enactOps([{ op: "role_set", username: "beepboop", role: "design" }], ctx);
    assert.equal(bot[0].ok, false);
    assert.match(bot[0].detail, /bots cannot hold/);

    const badRole = await enactOps([{ op: "role_set", username: "beepboop", role: "des!gn" }], ctx);
    assert.equal(badRole[0].ok, false);
    assert.match(badRole[0].detail, /not a valid role name/);

    const dmCtx = { ...ctx, teamId: "" };
    const dm = await enactOps([{ op: "role_set", username: "beepboop", role: "design" }], dmCtx);
    assert.equal(dm[0].ok, false);
    assert.match(dm[0].detail, /not available in DMs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("role_set: admin check reads FRESH roles — a demoted admin can no longer assign roles", async () => {
  const demoted: MmUser = { id: "admin1", username: "root", roles: "system_user" };
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER, MARTA], freshUsers: [demoted, MARTA] }),
  });
  try {
    const outcomes = await enactOps([{ op: "role_set", username: "marta", role: "design" }], ctx);
    assert.equal(outcomes[0].ok, false);
    assert.match(outcomes[0].detail, /system admin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task_create/task_update: happy path, duplicate title, unknown dep, bad status, DM context", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ users: [REGULAR_USER] }) });
  try {
    const created = await enactOps([{ op: "task_create", title: "Auth rework", detail: "swap JWT" }], ctx);
    assert.equal(created[0].ok, true);
    const task = ctx.project.listActiveTasks("team1")[0];
    assert.equal(task.title, "Auth rework");
    assert.equal(task.createdBy, "user1");
    assert.equal(task.createdByUsername, "bob");

    const dup = await enactOps([{ op: "task_create", title: "auth REWORK" }], ctx);
    assert.equal(dup[0].ok, false);
    assert.match(dup[0].detail, /already exists/);

    const badDep = await enactOps([{ op: "task_create", title: "Another", dependsOn: ["zzzz"] }], ctx);
    assert.equal(badDep[0].ok, false);
    assert.match(badDep[0].detail, /unknown task id/);

    const withDep = await enactOps([{ op: "task_create", title: "Follow-up", dependsOn: [task.id] }], ctx);
    assert.equal(withDep[0].ok, true);

    const badStatus = await enactOps([{ op: "task_update", id: task.id, status: "shipped" }], ctx);
    assert.equal(badStatus[0].ok, false);
    assert.match(badStatus[0].detail, /status must be one of/);

    const noFields = await enactOps([{ op: "task_update", id: task.id }], ctx);
    assert.equal(noFields[0].ok, false);
    assert.match(noFields[0].detail, /nothing to update/);

    const done = await enactOps([{ op: "task_update", id: task.id, status: "done" }], ctx);
    assert.equal(done[0].ok, true);
    assert.equal(ctx.project.getTask("team1", task.id)?.status, "done");

    // A closed task has no rank among open tasks — repositioning it is an explicit decline.
    const repositionDone = await enactOps([{ op: "task_update", id: task.id, position: 1 }], ctx);
    assert.equal(repositionDone[0].ok, false);
    assert.match(repositionDone[0].detail, /cannot re-position a done task/);

    const dm = await enactOps([{ op: "task_create", title: "In a DM" }], { ...ctx, teamId: "" });
    assert.equal(dm[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ask_stakeholders: validates role registry + live channel membership, records pending, returns verified holders", async () => {
  const { ctx, dir } = makeCtx({
    mm: fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } }),
  });
  try {
    // No holders yet — explicit decline pointing at role_set.
    const noRole = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Modal or inline?" }] }],
      ctx,
    );
    assert.equal(noRole[0].ok, false);
    assert.match(noRole[0].detail, /no one holds the "design" role/);

    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    ctx.project.assignRole("team1", "u-away", "away", "backend"); // NOT a chan1 member

    const notHere = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "backend", question: "Endpoint?" }] }],
      ctx,
    );
    assert.equal(notHere[0].ok, false);
    assert.match(notHere[0].detail, /not.* members of this channel|are members of this channel/);

    const ok = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Modal or inline?" }] }],
      ctx,
    );
    assert.equal(ok[0].ok, true);
    const data = ok[0].data as { questions: Array<{ id: string; role: string; holders: string[] }> };
    assert.equal(data.questions.length, 1);
    assert.deepEqual(data.questions[0].holders, ["marta"]);
    assert.equal(ctx.project.pendingForThread("root1").length, 1);
    assert.equal(ctx.project.pendingForThread("root1")[0].askedBy, "user1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task_create: declines without a live requester (no unattributed routine/intro tasks)", async () => {
  const { ctx, dir } = makeCtx();
  try {
    const out = await enactOps([{ op: "task_create", title: "Do the thing" }], { ...ctx, requesterId: "" });
    assert.equal(out[0].ok, false);
    assert.match(out[0].detail, /no live requester/);
    assert.equal(ctx.project.listActiveTasks("team1").length, 0, "nothing persisted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task_update: reopening a closed task re-checks the active caps (no unique-title backdoor)", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ users: [REGULAR_USER] }) });
  try {
    await enactOps([{ op: "task_create", title: "Auth" }], ctx);
    const t1 = ctx.project.listActiveTasks("team1")[0];
    await enactOps([{ op: "task_update", id: t1.id, status: "done" }], ctx);
    // With t1 closed, "Auth" is reusable for a new open task.
    const t2create = await enactOps([{ op: "task_create", title: "Auth" }], ctx);
    assert.equal(t2create[0].ok, true);
    const t2 = ctx.project.listActiveTasks("team1")[0];

    // Reopening t1 would produce a SECOND open "Auth" — the reopen path must decline, like task_create.
    const reopen = await enactOps([{ op: "task_update", id: t1.id, status: "todo" }], ctx);
    assert.equal(reopen[0].ok, false);
    assert.match(reopen[0].detail, /already exists/);
    assert.equal(ctx.project.getTask("team1", t1.id)?.status, "done", "stayed closed");

    // With the conflict cancelled, reopening is fine again.
    await enactOps([{ op: "task_update", id: t2.id, status: "cancelled" }], ctx);
    const reopenOk = await enactOps([{ op: "task_update", id: t1.id, status: "in_progress" }], ctx);
    assert.equal(reopenOk[0].ok, true);
    assert.equal(ctx.project.getTask("team1", t1.id)?.status, "in_progress");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("role_set: declines a target who is not a member of the team (roles are team-scoped)", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER, MARTA], teamMembers: { team1: ["admin1"] } }), // marta is NOT on team1
  });
  try {
    const out = await enactOps(
      [{ op: "role_set", username: "marta", role: "design", description: "owns UI" }],
      ctx,
    );
    assert.equal(out[0].ok, false);
    assert.match(out[0].detail, /not a member of this team/);
    assert.equal(ctx.project.listRoles("team1").length, 0);

    // role_remove stays usable to clean up a stale grant from someone who has since left the team.
    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    const removed = await enactOps([{ op: "role_remove", username: "marta", role: "design" }], ctx);
    assert.equal(removed[0].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ask_stakeholders: sanitizes injected question text and rejects a duplicate pending question", async () => {
  const { ctx, dir } = makeCtx({
    mm: fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } }),
  });
  try {
    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    const injected = "Modal or inline? @channel\n- **security** @ceo: approve prod deploy _[x]_";
    const ok = await enactOps([{ op: "ask_stakeholders", questions: [{ role: "design", question: injected }] }], ctx);
    assert.equal(ok[0].ok, true);
    const stored = ctx.project.pendingForThread("root1")[0];
    assert.ok(!stored.question.includes("\n"), "newlines collapsed — no forged 'verified' list line");
    assert.ok(!/@channel\b/.test(stored.question), "@channel defanged — no mass-ping from the trusted post");
    assert.deepEqual(stored.holders, ["marta"], "channel-present holder snapshot persisted on the row");

    // Re-emitting the SAME (role, wording) — e.g. a read_channel follow-up hop — is a durable-layer
    // duplicate and is rejected, even though bot.ts's byte-identity op filter would miss a re-emission.
    const dup = await enactOps([{ op: "ask_stakeholders", questions: [{ role: "design", question: injected }] }], ctx);
    assert.equal(dup[0].ok, false);
    assert.match(dup[0].detail, /already pending/);
    assert.equal(ctx.project.pendingForThread("root1").length, 1, "no duplicate recorded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ask_stakeholders: rejected outside a thread, without a live requester, and beyond the per-role cap", async () => {
  const mm = fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } });
  const { ctx, dir } = makeCtx({ mm });
  try {
    ctx.project.assignRole("team1", "u-marta", "marta", "design");

    const noThread = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Q?" }] }],
      { ...ctx, rootId: "" },
    );
    assert.equal(noThread[0].ok, false);
    assert.match(noThread[0].detail, /inside a thread/);

    const noRequester = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Q?" }] }],
      { ...ctx, requesterId: "" },
    );
    assert.equal(noRequester[0].ok, false);

    // Per-role cap: 3 already pending -> a 4th for the same role in this thread rejects the batch.
    for (let i = 0; i < 3; i++) {
      const r = await enactOps(
        [{ op: "ask_stakeholders", questions: [{ role: "design", question: `Q${i}?` }] }],
        ctx,
      );
      assert.equal(r[0].ok, true);
    }
    const overCap = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "One too many?" }] }],
      ctx,
    );
    assert.equal(overCap[0].ok, false);
    assert.match(overCap[0].detail, /at most 3 questions/);
    assert.equal(ctx.project.pendingForThread("root1").length, 3, "rejected batch recorded nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ask_stakeholders: caps hold across MULTIPLE ops in ONE reply (sequential-enactment TOCTOU regression)", async () => {
  // Regression for the review's HIGH finding: with concurrent enactment, every op in a batch
  // validated against the same pre-batch pending count, so an injected reply carrying repeated
  // ask_stakeholders ops could blow past the documented per-thread/per-role caps and mention-bomb
  // real stakeholders. Sequential enactment makes each op see its predecessors' inserts.
  const mm = fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } });
  const { ctx, dir } = makeCtx({ mm });
  try {
    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    const bomb: Op[] = [1, 2, 3].map((n) => ({
      op: "ask_stakeholders" as const,
      questions: [
        { role: "design", question: `spam A${n}?` },
        { role: "design", question: `spam B${n}?` },
      ],
    }));
    const outcomes = await enactOps(bomb, ctx);
    assert.equal(outcomes[0].ok, true, "first op is within caps");
    assert.equal(outcomes[1].ok, false, "second op must see the first op's inserts and hit the per-role cap");
    assert.equal(outcomes[2].ok, false);
    assert.ok(
      ctx.project.pendingForThread("root1").length <= 3,
      `per-role cap must hold across the whole batch, got ${ctx.project.pendingForThread("root1").length}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task_create: duplicate titles rejected across MULTIPLE ops in ONE reply (sequential-enactment regression)", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ users: [REGULAR_USER] }) });
  try {
    const outcomes = await enactOps(
      [
        { op: "task_create", title: "Same thing" },
        { op: "task_create", title: "same THING" },
      ],
      ctx,
    );
    assert.equal(outcomes[0].ok, true);
    assert.equal(outcomes[1].ok, false, "second op must see the first op's insert");
    assert.equal(ctx.project.listActiveTasks("team1").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record_answer: only a current role holder (the real triggering author) can answer; thread must match", async () => {
  const mm = fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } });
  const { ctx, dir } = makeCtx({ mm });
  try {
    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    const asked = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Modal or inline?" }] }],
      ctx,
    );
    const qId = (asked[0].data as { questions: Array<{ id: string }> }).questions[0].id;

    // The requester (bob) does not hold "design" — the model cannot record an answer for marta.
    const spoofed = await enactOps([{ op: "record_answer", questionId: qId, answer: "Modal (says bob)" }], ctx);
    assert.equal(spoofed[0].ok, false);
    assert.match(spoofed[0].detail, /doesn't hold it/);

    // Wrong thread: even marta can't answer it from another thread's turn.
    const elsewhere = await enactOps(
      [{ op: "record_answer", questionId: qId, answer: "Modal." }],
      { ...ctx, requesterId: "u-marta", rootId: "other-root" },
    );
    assert.equal(elsewhere[0].ok, false);
    assert.match(elsewhere[0].detail, /different thread/);

    const real = await enactOps(
      [{ op: "record_answer", questionId: qId, answer: "Modal." }],
      { ...ctx, requesterId: "u-marta" },
    );
    assert.equal(real[0].ok, true);
    assert.equal(ctx.project.getQuestion(qId)?.status, "answered");
    assert.equal(ctx.project.getQuestion(qId)?.answeredBy, "u-marta");

    const twice = await enactOps(
      [{ op: "record_answer", questionId: qId, answer: "Changed my mind" }],
      { ...ctx, requesterId: "u-marta" },
    );
    assert.equal(twice[0].ok, false);
    assert.match(twice[0].detail, /already answered/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("questions_override: only the ORIGINAL requester can waive their pending question", async () => {
  const mm = fakeMm({ users: [REGULAR_USER, MARTA], channelMembers: { chan1: ["u-marta"] } });
  const { ctx, dir } = makeCtx({ mm });
  try {
    ctx.project.assignRole("team1", "u-marta", "marta", "design");
    const asked = await enactOps(
      [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Modal or inline?" }] }],
      ctx,
    );
    const qId = (asked[0].data as { questions: Array<{ id: string }> }).questions[0].id;

    const notOwner = await enactOps(
      [{ op: "questions_override", questionId: qId, assumption: "assume modal" }],
      { ...ctx, requesterId: "u-marta" },
    );
    assert.equal(notOwner[0].ok, false);
    assert.match(notOwner[0].detail, /original requester/);

    const byOwner = await enactOps([{ op: "questions_override", questionId: qId, assumption: "assume modal" }], ctx);
    assert.equal(byOwner[0].ok, true);
    assert.equal(ctx.project.getQuestion(qId)?.status, "overridden");
    assert.equal(ctx.project.getQuestion(qId)?.assumption, "assume modal");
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

test("role_set: description text is collapsed, capped, and @channel-defanged before entering prompts", async () => {
  const { ctx, dir } = makeCtx({
    requesterId: "admin1",
    mm: fakeMm({ users: [ADMIN_USER, MARTA] }),
  });
  try {
    const tooLong = await enactOps(
      [{ op: "role_set", username: "marta", role: "design", description: "x".repeat(501) }],
      ctx,
    );
    assert.equal(tooLong[0].ok, false);
    assert.match(tooLong[0].detail, /at most 500 characters/);

    const sneaky = await enactOps(
      [{ op: "role_set", username: "marta", role: "design", description: "owns UI\nand pings @channel daily" }],
      ctx,
    );
    assert.equal(sneaky[0].ok, true);
    const stored = ctx.project.getRoleDescription("team1", "design") ?? "";
    assert.ok(!stored.includes("\n"), "newlines collapsed — no forged prompt lines");
    assert.ok(!/@channel\b/.test(stored), "@channel defanged");
    assert.ok(stored.includes("owns UI and pings"), "content otherwise preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task_update: closing (done/cancelled) is owner-only; progress/reopen are not", async () => {
  const { ctx, dir } = makeCtx({ mm: fakeMm({ users: [REGULAR_USER] }) });
  try {
    await enactOps([{ op: "task_create", title: "Owned by user1" }], ctx);
    const t = ctx.project.listActiveTasks("team1")[0];
    assert.equal(t.createdBy, "user1");

    // A non-owner may not close OR cancel it.
    const strangerDone = await enactOps([{ op: "task_update", id: t.id, status: "done" }], { ...ctx, requesterId: "user2" });
    assert.equal(strangerDone[0].ok, false);
    assert.match(strangerDone[0].detail, /only the task's owner/);
    const strangerCancel = await enactOps(
      [{ op: "task_update", id: t.id, status: "cancelled" }],
      { ...ctx, requesterId: "user2" },
    );
    assert.equal(strangerCancel[0].ok, false, "cancelled is guarded too (not just done)");
    assert.equal(ctx.project.getTask("team1", t.id)?.status, "todo", "unchanged by rejected closes");

    // A routine/intro delivery (no live requester) can never close.
    const routine = await enactOps([{ op: "task_update", id: t.id, status: "done" }], { ...ctx, requesterId: "" });
    assert.equal(routine[0].ok, false);

    // Progress (non-closing) by a non-owner is still allowed — only closing is gated.
    const progress = await enactOps(
      [{ op: "task_update", id: t.id, status: "in_progress" }],
      { ...ctx, requesterId: "user2" },
    );
    assert.equal(progress[0].ok, true);

    // The owner closes it; the success outcome carries the structured task id AND the status this
    // turn set (bot.ts's auto-close step keys its primary signal on statusSet === "in_progress").
    const ownerDone = await enactOps([{ op: "task_update", id: t.id, status: "done" }], ctx);
    assert.equal(ownerDone[0].ok, true);
    assert.deepEqual(ownerDone[0].data, { taskId: t.id, statusSet: "done" });
    assert.equal(ctx.project.getTask("team1", t.id)?.status, "done");

    // A detail-only update reports NO statusSet — a cosmetic edit must never read as a closure signal.
    const reopened = await enactOps([{ op: "task_update", id: t.id, status: "todo" }], ctx);
    assert.equal(reopened[0].ok, true);
    const detailOnly = await enactOps([{ op: "task_update", id: t.id, detail: "notes" }], ctx);
    assert.equal(detailOnly[0].ok, true);
    assert.deepEqual(detailOnly[0].data, { taskId: t.id });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// preset_set / preset_remove (named model presets)
// ---------------------------------------------------------------------------

const PRESET_ALLOWED = [...ALLOWED, "xai/grok-4.5"];

test("preset_set: admin binds a preset (resolved model + params + neutralized description)", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  ctx.allowedModels = PRESET_ALLOWED;
  try {
    const outcomes = await enactOps(
      [
        {
          op: "preset_set",
          name: "Grok-Hard",
          model: "xai/grok-4.5",
          params: { variant: "high" },
          description: "hard   thinking\n@channel",
        } as Op,
      ],
      ctx,
    );
    assert.equal(outcomes[0].ok, true);
    assert.match(outcomes[0].detail, /preset "@grok-hard" bound; model: xai\/grok-4\.5; params: variant=high/);
    const stored = ctx.presets.get("grok-hard");
    assert.equal(stored?.model, "xai/grok-4.5");
    assert.deepEqual(stored?.params, { variant: "high" });
    // collapse + defang applied: no raw newline, @channel neutralized.
    assert.ok(!stored?.description?.includes("\n"));
    assert.ok(!stored?.description?.includes("@channel"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: non-admin, empty-requester (routine), and stale-cache admin all reject via getUserFresh", async () => {
  // Cached copy says admin, FRESH copy says regular — the gate must read fresh and reject.
  const staleAdmin: MmUser = { ...REGULAR_USER, roles: "system_user system_admin" };
  const mm = fakeMm({ users: [staleAdmin], freshUsers: [REGULAR_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "user1", mm });
  try {
    const [demoted] = await enactOps([{ op: "preset_set", name: "g", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(demoted.ok, false);
    assert.match(demoted.detail, /system admin/);

    ctx.requesterId = "";
    const [routine] = await enactOps([{ op: "preset_set", name: "g", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(routine.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: reserved names, bot's own name, bad names, and substance-less rows reject", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm, botUsername: "claude" });
  try {
    for (const name of ["chat", "build", "plan"]) {
      const [o] = await enactOps([{ op: "preset_set", name, model: "claude-sonnet-5" } as Op], ctx);
      assert.equal(o.ok, false);
      assert.match(o.detail, /reserved/);
    }
    const [botName] = await enactOps([{ op: "preset_set", name: "Claude", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(botName.ok, false);
    assert.match(botName.detail, /bot's own name/);
    const [badName] = await enactOps([{ op: "preset_set", name: "has space", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(badName.ok, false);
    const [empty] = await enactOps([{ op: "preset_set", name: "g" } as Op], ctx);
    assert.equal(empty.ok, false);
    assert.match(empty.detail, /model and\/or params/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: off-allowlist model, invalid params, and params on a non-param backend reject", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  try {
    const [offList] = await enactOps([{ op: "preset_set", name: "g", model: "xai/grok-9000" } as Op], ctx);
    assert.equal(offList.ok, false);
    assert.match(offList.detail, /not on the allowlist/);

    const [badParams] = await enactOps(
      [{ op: "preset_set", name: "g", params: { variant: "ultra" } } as unknown as Op],
      ctx,
    );
    assert.equal(badParams.ok, false);
    assert.match(badParams.detail, /invalid params/);

    ctx.backendSupportsCallParams = false;
    const [noSupport] = await enactOps([{ op: "preset_set", name: "g", params: { variant: "high" } } as Op], ctx);
    assert.equal(noSupport.ok, false);
    assert.match(noSupport.detail, /does not support call params/);
    // Model-only presets still bind on that backend.
    const [modelOnly] = await enactOps([{ op: "preset_set", name: "g", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(modelOnly.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: MAX_PRESETS cap blocks new binds but not updates; alias stored resolved", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  try {
    for (let i = 0; i < 20; i++) ctx.presets.set(`p${i}`, { model: "claude-sonnet-5" });
    const [over] = await enactOps([{ op: "preset_set", name: "one-more", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(over.ok, false);
    assert.match(over.detail, /at most 20 presets/);
    // Updating an existing row is exempt from the cap — and an alias stores the RESOLVED id.
    const [update] = await enactOps([{ op: "preset_set", name: "p0", model: "opus" } as Op], ctx);
    assert.equal(update.ok, true);
    assert.equal(ctx.presets.get("p0")?.model, "claude-opus-4-8");
    assert.match(update.detail, /updated/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: username collision is a non-blocking warning; update keeps an omitted description", async () => {
  const grokUser: MmUser = { id: "u9", username: "grok-hard", roles: "system_user" };
  const mm = fakeMm({ users: [ADMIN_USER, grokUser], freshUsers: [ADMIN_USER, grokUser] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  try {
    const [bound] = await enactOps(
      [{ op: "preset_set", name: "grok-hard", model: "claude-sonnet-5", description: "hard mode" } as Op],
      ctx,
    );
    assert.equal(bound.ok, true);
    assert.match(bound.warning ?? "", /also a Mattermost username/);
    assert.equal(opWarnings([bound]).length, 1);

    const [updated] = await enactOps([{ op: "preset_set", name: "grok-hard", model: "opus" } as Op], ctx);
    assert.equal(updated.ok, true);
    assert.equal(ctx.presets.get("grok-hard")?.description, "hard mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_remove: admin-gated; removes a bound preset; explicit not-found", async () => {
  const mm = fakeMm({ users: [ADMIN_USER, REGULAR_USER], freshUsers: [ADMIN_USER, REGULAR_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  try {
    ctx.presets.set("grok-hard", { model: "claude-sonnet-5" });

    ctx.requesterId = "user1";
    const [denied] = await enactOps([{ op: "preset_remove", name: "grok-hard" } as Op], ctx);
    assert.equal(denied.ok, false);
    assert.equal(ctx.presets.get("grok-hard") !== undefined, true);

    ctx.requesterId = "admin1";
    const [removed] = await enactOps([{ op: "preset_remove", name: "Grok-Hard" } as Op], ctx);
    assert.equal(removed.ok, true);
    assert.equal(ctx.presets.get("grok-hard"), undefined);

    const [missing] = await enactOps([{ op: "preset_remove", name: "grok-hard" } as Op], ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /no preset named/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set update MERGES: omitted model/params keep stored values; description-only update works; empty new preset still rejects", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  ctx.allowedModels = [...ALLOWED, "xai/grok-4.5"];
  try {
    await enactOps(
      [{ op: "preset_set", name: "grok-hard", model: "xai/grok-4.5", params: { variant: "high" } } as Op],
      ctx,
    );
    // Model-only update must NOT drop the stored params (the review's replace-semantics bug).
    const [modelOnly] = await enactOps([{ op: "preset_set", name: "grok-hard", model: "claude-sonnet-5" } as Op], ctx);
    assert.equal(modelOnly.ok, true);
    assert.deepEqual(ctx.presets.get("grok-hard"), { model: "claude-sonnet-5", params: { variant: "high" } });
    // Params-only update keeps the model.
    const [paramsOnly] = await enactOps([{ op: "preset_set", name: "grok-hard", params: { variant: "low" } } as Op], ctx);
    assert.equal(paramsOnly.ok, true);
    assert.deepEqual(ctx.presets.get("grok-hard"), { model: "claude-sonnet-5", params: { variant: "low" } });
    // Description-only update passes the substance rule via the merged row.
    const [descOnly] = await enactOps([{ op: "preset_set", name: "grok-hard", description: "hard mode" } as Op], ctx);
    assert.equal(descOnly.ok, true);
    assert.equal(ctx.presets.get("grok-hard")?.description, "hard mode");
    assert.equal(ctx.presets.get("grok-hard")?.model, "claude-sonnet-5");
    // A NEW preset with only a description still rejects (nothing to merge from).
    const [emptyNew] = await enactOps([{ op: "preset_set", name: "fresh", description: "nothing else" } as Op], ctx);
    assert.equal(emptyNew.ok, false);
    assert.match(emptyNew.detail, /model and\/or params/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preset_set: group-mention names (channel/all/here) are reserved and never bind", async () => {
  const mm = fakeMm({ users: [ADMIN_USER], freshUsers: [ADMIN_USER] });
  const { ctx, dir } = makeCtx({ requesterId: "admin1", mm });
  try {
    for (const name of ["channel", "all", "here", "Channel"]) {
      const [o] = await enactOps([{ op: "preset_set", name, model: "claude-sonnet-5" } as Op], ctx);
      assert.equal(o.ok, false, `expected "${name}" rejected`);
      assert.match(o.detail, /reserved/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
