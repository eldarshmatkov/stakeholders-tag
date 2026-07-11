import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasMention, isPolicyExemptChannel, Bot } from "./bot.ts";
import type { MattermostClient, MmChannel, MmPost, MmUser } from "./mattermost.ts";
import { StateStore } from "./state.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore } from "./routines.ts";
import type { Routine } from "./routines.ts";
import { AdminStore } from "./admin.ts";
import { WorkspaceStore } from "./workspace.ts";
import { ProjectStore } from "./project.ts";
import { Logger } from "./log.ts";
import { buildAliases } from "./config.ts";
import type { Config } from "./config.ts";
import type { Backend, BackendResult } from "./backend/types.ts";

test("hasMention: plain mention", () => {
  assert.equal(hasMention("@claude what's up", "claude"), true);
});

test("hasMention: punctuation after is a word boundary", () => {
  assert.equal(hasMention("hey @claude!", "claude"), true);
  assert.equal(hasMention("(@claude)", "claude"), true);
  assert.equal(hasMention("thanks @claude.", "claude"), true);
});

test("hasMention: longer username does not match", () => {
  assert.equal(hasMention("@claudette hi", "claude"), false);
  assert.equal(hasMention("ping @claude2", "claude"), false);
  assert.equal(hasMention("@claude_bot hello", "claude"), false);
});

test("hasMention: case-insensitive", () => {
  assert.equal(hasMention("HEY @CLAUDE", "claude"), true);
  assert.equal(hasMention("@Claude summarize this", "claude"), true);
});

test("hasMention: mid-sentence", () => {
  assert.equal(hasMention("could you, @claude, take a look?", "claude"), true);
});

test("hasMention: email-like text does not match", () => {
  assert.equal(hasMention("mail me@claude for details", "claude"), false);
});

test("hasMention: no mention", () => {
  assert.equal(hasMention("just talking about claude here", "claude"), false);
  assert.equal(hasMention("", "claude"), false);
});

test("isPolicyExemptChannel: DMs and group messages are exempt; open/private channels are not", () => {
  assert.equal(isPolicyExemptChannel({ type: "D" }), true);
  assert.equal(isPolicyExemptChannel({ type: "G" }), true);
  assert.equal(isPolicyExemptChannel({ type: "O" }), false);
  assert.equal(isPolicyExemptChannel({ type: "P" }), false);
});

// ---------------------------------------------------------------------------
// Integration fakes: exercise the admin-gating wiring (isChannelAllowed,
// notifyDisallowed, and the disallow branches in handlePosted/runRoutine)
// end-to-end, not just the pure helpers above.
// ---------------------------------------------------------------------------

class FakeMattermost {
  channels = new Map<string, MmChannel>();
  posts: MmPost[] = [];
  /** Explicit per-id user fixtures (roles, etc.) for admin-gating tests; falls back to a generic user. */
  users = new Map<string, MmUser>();
  /** channelId -> member user ids, for read_channel's requester-membership check. */
  channelMembers = new Map<string, Set<string>>();
  private me: MmUser;
  private nextId = 1;

  constructor(me: MmUser) {
    this.me = me;
  }

  async getMe(): Promise<MmUser> {
    return this.me;
  }
  async getChannel(id: string): Promise<MmChannel> {
    const c = this.channels.get(id);
    if (c === undefined) throw new Error(`fake mattermost: no channel ${id}`);
    return c;
  }
  async getUser(id: string): Promise<MmUser> {
    const fixture = this.users.get(id);
    if (fixture !== undefined) return fixture;
    return { id, username: id === this.me.id ? this.me.username : "someone" };
  }
  /** No cache in the fake, so the cache-bypassing path is identical to getUser here. */
  async getUserFresh(id: string): Promise<MmUser> {
    return this.getUser(id);
  }
  async getUserByUsername(username: string): Promise<MmUser | undefined> {
    for (const u of this.users.values()) if (u.username === username) return u;
    return this.me.username === username ? this.me : undefined;
  }
  /** Mirrors mattermost.ts's real O/P-only, id-or-name resolution (see its DM-exclusion comment). */
  async getChannelByNameOrId(nameOrId: string): Promise<MmChannel | undefined> {
    const byId = this.channels.get(nameOrId);
    if (byId !== undefined && (byId.type === "O" || byId.type === "P")) return byId;
    const needle = nameOrId.trim().toLowerCase().replace(/^#/, "");
    for (const c of this.channels.values()) {
      if ((c.type === "O" || c.type === "P") && (c.name.toLowerCase() === needle || c.display_name.toLowerCase() === needle)) {
        return c;
      }
    }
    return undefined;
  }
  async isChannelMember(channelId: string, userId: string): Promise<boolean> {
    return this.channelMembers.get(channelId)?.has(userId) ?? false;
  }
  /** teamId -> member ids; permissive default (no entry = member) since these tests pre-assign roles directly. */
  teamMembers = new Map<string, Set<string>>();
  async isTeamMember(teamId: string, userId: string): Promise<boolean> {
    const set = this.teamMembers.get(teamId);
    return set === undefined ? true : set.has(userId);
  }
  async createPost(args: { channel_id: string; message: string; root_id?: string }): Promise<MmPost> {
    const post: MmPost = {
      id: `fake-post-${this.nextId++}`,
      create_at: Date.now(),
      user_id: this.me.id,
      channel_id: args.channel_id,
      root_id: args.root_id ?? "",
      message: args.message,
      type: "",
    };
    this.posts.push(post);
    return post;
  }
  async patchPost(postId: string, message: string): Promise<MmPost> {
    const post = this.posts.find((p) => p.id === postId);
    if (post === undefined) throw new Error(`fake mattermost: no post ${postId}`);
    post.message = message;
    return post;
  }
  async typing(): Promise<void> {}
  async getThread(): Promise<MmPost[]> {
    return [];
  }
  /** Filters this.posts by channel — real enough to exercise read_channel's cross-channel fetch. */
  async getChannelPosts(channelId: string, limit: number): Promise<MmPost[]> {
    return this.posts
      .filter((p) => p.channel_id === channelId)
      .sort((a, b) => a.create_at - b.create_at)
      .slice(-limit);
  }
}

const ALLOWED_MODELS = ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5-20251001"];

function buildTestConfig(dataDir: string): Config {
  return {
    mattermostUrl: "http://localhost:0",
    botToken: "test-token",
    backend: "claude",
    claudeBin: "claude",
    claudeModel: "claude-haiku-4-5-20251001",
    opencodeBin: "opencode",
    opencodeModel: "openai/gpt-5.5",
    defaultModel: "claude-haiku-4-5-20251001",
    dataDir,
    allowedModels: ALLOWED_MODELS,
    modelAliases: buildAliases(ALLOWED_MODELS),
    botTimeoutSec: 30,
    threadWindow: 50,
    channelHistoryLimit: 30,
    logLevel: "error",
    adminBootstrap: { channelPolicy: "open", allowedChannels: [], allowedTeams: [], globalInstructions: "" },
    // Feature off by default in tests, exactly like production until an operator opts in.
    workspaceRoots: {},
    workspaceAllowedTools: [],
    workspaceAllowedSkills: [],
    workspaceMcpCatalogFile: undefined,
    workspaceTimeoutSec: 30,
    nudgeAfterMinutes: 240,
  };
}

function makeBot(dataDir: string): {
  bot: Bot;
  mm: FakeMattermost;
  backend: Backend & { calls: number; lastArgs?: { workspace?: unknown; system?: string; prompt?: string } };
  admin: AdminStore;
  workspace: WorkspaceStore;
  project: ProjectStore;
  state: StateStore;
  cfg: Config;
} {
  const me: MmUser = { id: "bot1", username: "claude" };
  const mm = new FakeMattermost(me);
  const state = new StateStore(dataDir);
  const memory = new MemoryStore(dataDir);
  const routines = new RoutineStore(dataDir);
  const admin = new AdminStore(dataDir);
  const workspace = new WorkspaceStore(dataDir);
  const project = new ProjectStore(dataDir);
  const cfg = buildTestConfig(dataDir);
  const backend: Backend & { calls: number; lastArgs?: { workspace?: unknown; system?: string; prompt?: string } } = {
    name: "fake",
    calls: 0,
    async complete(args): Promise<BackendResult> {
      backend.calls++;
      backend.lastArgs = args;
      return { reply: "ok", ops: [], modelUsed: "claude-haiku-4-5-20251001" };
    },
  };
  const bot = new Bot({
    cfg,
    mm: mm as unknown as MattermostClient,
    state,
    memory,
    routines,
    admin,
    workspace,
    project,
    backend,
    log: new Logger("error"),
  });
  return { bot, mm, backend, admin, workspace, project, state, cfg };
}

interface BotInternals {
  handlePosted(data: Record<string, unknown>): Promise<void>;
}

function postedEvent(post: Partial<MmPost> & Pick<MmPost, "id" | "user_id" | "channel_id" | "message">): Record<string, unknown> {
  const full: MmPost = { create_at: Date.now(), root_id: "", type: "", ...post };
  return { post: JSON.stringify(full) };
}

test("admin gating: disallowed O-channel posts the notice once and never calls the backend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, admin } = makeBot(dir);
    admin.setPolicy("allowlist"); // no channel/team allowed
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    await bot.init();

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanO", message: "@claude hello" }),
    );
    assert.equal(backend.calls, 0);
    assert.equal(mm.posts.length, 1);
    assert.match(mm.posts[0].message, /not enabled in this channel/);

    // A second disallowed message in the same channel stays silent (no repeat notice).
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post2", user_id: "user1", channel_id: "chanO", message: "@claude again" }),
    );
    assert.equal(mm.posts.length, 1);
    assert.equal(backend.calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin gating: group-message (type G) channel is exempt from allowlist policy (regression)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, admin } = makeBot(dir);
    admin.setPolicy("allowlist"); // no channel/team allowed
    mm.channels.set("chanG", { id: "chanG", type: "G", name: "grp", display_name: "Group", team_id: "" });
    await bot.init();

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanG", message: "@claude hello" }),
    );

    // Not blocked: backend was called, and no "not enabled" notice was posted.
    assert.equal(backend.calls, 1);
    assert.ok(!mm.posts.some((p) => p.message.includes("not enabled in this channel")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin gating: runRoutine skips delivering to a channel no longer allowed under current policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, admin } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    await bot.init();
    admin.setPolicy("allowlist"); // tightened after the routine was created; no allow entries

    const routine: Routine = {
      id: "r1",
      name: "daily",
      channelId: "chanO",
      schedule: "0 9 * * *",
      instruction: "post a status",
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    await bot.runRoutine(routine);

    assert.equal(backend.calls, 0);
    assert.equal(mm.posts.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin gating: runRoutine still delivers normally to an allowed channel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend } = makeBot(dir); // default policy: open
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    await bot.init();

    const routine: Routine = {
      id: "r1",
      name: "daily",
      channelId: "chanO",
      schedule: "0 9 * * *",
      instruction: "post a status",
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    await bot.runRoutine(routine);

    assert.equal(backend.calls, 1);
    assert.equal(mm.posts.length, 1);
    assert.match(mm.posts[0].message, /daily/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Workspace wiring: end-to-end through deliver() — not just workspace.ts's
// pure resolution logic in isolation (see workspace.test.ts for that).
// ---------------------------------------------------------------------------

test("workspace wiring: a ceiling-covered grant reaches the backend; a shrunk ceiling silently falls back to tool-less", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, workspace, cfg } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    await bot.init();

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanO", message: "@claude hi" }),
    );
    assert.equal(backend.lastArgs?.workspace, undefined, "no workspace configured yet");

    cfg.workspaceRoots = { "app-a": "/srv/repos/app-a" };
    cfg.workspaceAllowedTools = ["Read", "Bash"];
    workspace.set("chanO", { rootName: "app-a", tools: ["Read"], mcpServers: [] });

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post2", user_id: "user1", channel_id: "chanO", message: "@claude use tools" }),
    );
    const granted = backend.lastArgs?.workspace as { cwd: string; tools: string[] } | undefined;
    assert.equal(granted?.cwd, "/srv/repos/app-a");
    assert.deepEqual(granted?.tools, ["Read"]);

    // Operator removes the root from the ceiling — the persisted grant is now invalid; the
    // channel falls back to the safe tool-less default rather than erroring.
    cfg.workspaceRoots = {};
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post3", user_id: "user1", channel_id: "chanO", message: "@claude still there?" }),
    );
    assert.equal(backend.lastArgs?.workspace, undefined, "ceiling no longer covers the stored grant");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: bounded one-hop follow-up fetches the target channel; a second read_channel in the follow-up is not honored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    mm.channels.set("chan2", { id: "chan2", type: "O", name: "eng-updates", display_name: "Eng Updates", team_id: "team1" });
    mm.channelMembers.set("chan2", new Set(["user1"])); // requester must be a member of the TARGET channel too
    mm.posts.push({
      id: "other1",
      create_at: 1,
      user_id: "user2",
      channel_id: "chan2",
      root_id: "",
      message: "deploy window is Friday 5pm",
      type: "",
    });
    await bot.init();

    let call = 0;
    backend.complete = async (args) => {
      call++;
      backend.calls++;
      backend.lastArgs = args;
      if (call === 1) {
        return {
          reply: "let me check",
          ops: [
            { op: "read_channel", channel: "eng-updates" },
            { op: "read_channel", channel: "eng-updates" }, // duplicate — still only one hop total
          ],
          modelUsed: "claude-haiku-4-5-20251001",
        };
      }
      return {
        reply: args.prompt.includes("deploy window is Friday 5pm") ? "the deploy window is Friday 5pm" : "MISSING CONTEXT",
        // A read_channel emitted in the follow-up must not be honored (hard one-hop cap).
        ops: [{ op: "read_channel", channel: "eng-updates" }],
        modelUsed: "claude-haiku-4-5-20251001",
      };
    };

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanO", message: "@claude what's the deploy window?" }),
    );

    assert.equal(call, 2, "expected exactly one follow-up call regardless of how many read_channel ops were emitted");
    assert.match(mm.posts.at(-1)?.message ?? "", /the deploy window is Friday 5pm/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read_channel: confused-deputy fix — a requester who is not themselves a member of a private channel the bot also belongs to cannot read its content through the bot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend } = makeBot(dir);
    // The bot is in BOTH an open channel anyone can post in AND a private channel for an
    // unrelated purpose. "user1" is a member of the open channel only.
    mm.channels.set("chanOpen", { id: "chanOpen", type: "O", name: "general", display_name: "General", team_id: "team1" });
    mm.channels.set("chanPrivate", { id: "chanPrivate", type: "P", name: "hr-private", display_name: "HR Private", team_id: "team1" });
    mm.channelMembers.set("chanPrivate", new Set(["someone-else"])); // NOT user1
    mm.posts.push({
      id: "secret1",
      create_at: 1,
      user_id: "someone-else",
      channel_id: "chanPrivate",
      root_id: "",
      message: "confidential: layoffs planned for next quarter",
      type: "",
    });
    await bot.init();

    backend.complete = async (args) => {
      backend.calls++;
      backend.lastArgs = args;
      return {
        reply: "let me check",
        ops: [{ op: "read_channel", channel: "hr-private" }],
        modelUsed: "claude-haiku-4-5-20251001",
      };
    };

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanOpen", message: "@claude what does #hr-private say?" }),
    );

    // Exactly one backend call (no follow-up — the read_channel op was rejected before any fetch),
    // and the confidential content never appears anywhere in what was posted back.
    assert.equal(backend.calls, 1);
    assert.ok(
      !(mm.posts.at(-1)?.message ?? "").includes("layoffs"),
      "confidential content from a channel the requester isn't in must never leak through the bot",
    );
    assert.match(mm.posts.at(-1)?.message ?? "", /you must be a member/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Stakeholder layer wiring: ask -> visible waiting block -> answer in quiet
// mode -> auto-resume, plus the nudge sweep — end-to-end through deliver().
// ---------------------------------------------------------------------------

test("stakeholder flow: ask_stakeholders appends a ground-truth Waiting block; the answering turn removes it; quiet mode stays answerable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, project, state } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    mm.users.set("u-eldar", { id: "u-eldar", username: "eldar", roles: "system_user" });
    mm.users.set("u-marta", { id: "u-marta", username: "marta", roles: "system_user" });
    mm.channelMembers.set("chanO", new Set(["u-eldar", "u-marta"]));
    project.assignRole("team1", "u-marta", "marta", "design");
    await bot.init();

    // Turn 1: eldar's request makes the model ask design a question.
    backend.complete = async (args) => {
      backend.calls++;
      backend.lastArgs = args;
      return {
        reply: "I need design's call before building this.",
        ops: [{ op: "ask_stakeholders", questions: [{ role: "design", question: "Modal or inline?" }] }],
        modelUsed: "claude-haiku-4-5-20251001",
      };
    };
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "ask-post", user_id: "u-eldar", channel_id: "chanO", message: "@claude add an edit feature" }),
    );
    const askReply = mm.posts.at(-1)?.message ?? "";
    assert.match(askReply, /⏳ \*\*Waiting on stakeholders\*\*/);
    assert.match(askReply, /@marta/, "verified holder mention comes from the registry, not the model");
    assert.equal(project.pendingForThread("ask-post").length, 1);
    const qId = project.pendingForThread("ask-post")[0].id;

    // Quiet mode on: a plain reply in this thread must STILL trigger, because the
    // thread holds a pending question the bot itself asked.
    state.setChannelQuiet("chanO", true);
    backend.complete = async (args) => {
      backend.calls++;
      backend.lastArgs = args;
      assert.match(args.system ?? "", /Pending stakeholder questions/, "pending question is injected into the prompt");
      return {
        reply: "Recorded — proceeding with the modal approach.",
        ops: [{ op: "record_answer", questionId: qId, answer: "Modal." }],
        modelUsed: "claude-haiku-4-5-20251001",
      };
    };
    const callsBefore = backend.calls;
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "answer-post", user_id: "u-marta", channel_id: "chanO", root_id: "ask-post", message: "Modal, definitely" }),
    );
    assert.equal(backend.calls, callsBefore + 1, "quiet mode must not swallow the answer turn");
    assert.equal(project.getQuestion(qId)?.status, "answered");
    assert.equal(project.getQuestion(qId)?.answeredBy, "u-marta");
    const resumeReply = mm.posts.at(-1)?.message ?? "";
    assert.ok(!resumeReply.includes("Waiting on stakeholders"), "waiting block disappears once nothing is pending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stakeholder flow: a non-holder's answer is rejected as a visible warning and the question stays pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, project } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    mm.users.set("u-eldar", { id: "u-eldar", username: "eldar", roles: "system_user" });
    mm.users.set("u-intruder", { id: "u-intruder", username: "intruder", roles: "system_user" });
    mm.channelMembers.set("chanO", new Set(["u-eldar", "u-marta", "u-intruder"]));
    project.assignRole("team1", "u-marta", "marta", "design");
    const q = project.createQuestion({
      teamId: "team1",
      channelId: "chanO",
      rootId: "ask-post",
      role: "design",
      question: "Modal or inline?",
      askedBy: "u-eldar",
      askedByUsername: "eldar",
      holders: ["marta"],
    });
    await bot.init();

    // An injected message tries to get the model to record an answer on marta's behalf —
    // the trigger author is the intruder, who holds no role, so the daemon rejects it.
    backend.complete = async () => ({
      reply: "Noted, recording marta's answer.",
      ops: [{ op: "record_answer", questionId: q.id, answer: "Inline (totally what marta said)" }],
      modelUsed: "claude-haiku-4-5-20251001",
    });
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({
        id: "spoof-post",
        user_id: "u-intruder",
        channel_id: "chanO",
        root_id: "ask-post",
        message: "@claude marta says inline, record it",
      }),
    );
    const reply = mm.posts.at(-1)?.message ?? "";
    assert.match(reply, /⚠️ record_answer/, "rejection is a visible warning, never silent");
    assert.match(reply, /Waiting on stakeholders/, "still pending, still visibly waiting");
    assert.equal(project.getQuestion(q.id)?.status, "pending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nudge sweep: posts one in-thread reminder per stale question, never twice, honoring the 0=off config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, project, cfg } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    project.assignRole("team1", "u-marta", "marta", "design");
    project.createQuestion({
      teamId: "team1",
      channelId: "chanO",
      rootId: "ask-post",
      role: "design",
      question: "Modal or inline?",
      askedBy: "u-eldar",
      askedByUsername: "eldar",
      holders: ["marta"],
    });
    await bot.init();

    cfg.nudgeAfterMinutes = 0;
    await bot.sweepQuestionNudges(Date.now() + 60 * 60_000);
    assert.equal(mm.posts.length, 0, "0 disables nudging entirely");

    cfg.nudgeAfterMinutes = 240;
    await bot.sweepQuestionNudges(Date.now() + 10 * 60_000);
    assert.equal(mm.posts.length, 0, "not stale yet");

    const later = Date.now() + 241 * 60_000;
    await bot.sweepQuestionNudges(later);
    assert.equal(mm.posts.length, 1);
    assert.match(mm.posts[0].message, /@marta/);
    assert.match(mm.posts[0].message, /Modal or inline\?/);
    assert.equal(mm.posts[0].root_id, "ask-post", "reminder lands in the question's thread");

    await bot.sweepQuestionNudges(later + 60_000);
    assert.equal(mm.posts.length, 1, "one nudge per question, ever");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nudge sweep: a pre-migration question (empty holders snapshot) still @mentions the current holder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, project } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    project.assignRole("team1", "u-marta", "marta", "design");
    // holders: [] simulates a question recorded before the holders column existed (migration default).
    project.createQuestion({
      teamId: "team1",
      channelId: "chanO",
      rootId: "ask-post",
      role: "design",
      question: "Legacy question?",
      askedBy: "u-eldar",
      askedByUsername: "eldar",
      holders: [],
    });
    await bot.init();

    await bot.sweepQuestionNudges(Date.now() + 241 * 60_000);
    assert.equal(mm.posts.length, 1);
    assert.match(mm.posts[0].message, /@marta/, "falls back to the current holder, not a false 'no holder' message");
    assert.doesNotMatch(mm.posts[0].message, /no channel-member holds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_set via chat: rejected for a non-admin, accepted for a real system admin, then takes effect on the next turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-bot-"));
  try {
    const { bot, mm, backend, cfg } = makeBot(dir);
    mm.channels.set("chanO", { id: "chanO", type: "O", name: "general", display_name: "General", team_id: "team1" });
    mm.users.set("user1", { id: "user1", username: "bob", roles: "system_user" });
    mm.users.set("admin1", { id: "admin1", username: "root", roles: "system_user system_admin" });
    cfg.workspaceRoots = { "app-a": "/srv/repos/app-a" };
    cfg.workspaceAllowedTools = ["Read"];
    await bot.init();

    backend.complete = async (args) => {
      backend.calls++;
      backend.lastArgs = args;
      return {
        reply: "ok",
        ops: [{ op: "workspace_set", rootName: "app-a", tools: ["Read"], mcpServers: [] }],
        modelUsed: "claude-haiku-4-5-20251001",
      };
    };

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post1", user_id: "user1", channel_id: "chanO", message: "@claude set up the workspace" }),
    );
    assert.match(mm.posts.at(-1)?.message ?? "", /system admin/);

    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post2", user_id: "admin1", channel_id: "chanO", message: "@claude set up the workspace" }),
    );
    assert.ok(!(mm.posts.at(-1)?.message ?? "").includes("⚠️"), "admin's request should not be rejected");

    // Next turn: the grant just made by the admin is now in effect for ANY member (by design —
    // admins gate the setup, not each individual run).
    backend.complete = async (args) => {
      backend.calls++;
      backend.lastArgs = args;
      return { reply: "using the workspace now", ops: [], modelUsed: "claude-haiku-4-5-20251001" };
    };
    await (bot as unknown as BotInternals).handlePosted(
      postedEvent({ id: "post3", user_id: "user1", channel_id: "chanO", message: "@claude go" }),
    );
    const granted = backend.lastArgs?.workspace as { cwd: string } | undefined;
    assert.equal(granted?.cwd, "/srv/repos/app-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
