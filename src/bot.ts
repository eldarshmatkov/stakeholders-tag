// Orchestrator: wires WebSocket events to the respond pipeline.
//   posted      -> respond policy (DM / mention / joined thread, quiet mode)
//                  -> typing + placeholder -> deliver(): context -> backend ->
//                     enact ops -> patch placeholder (errors explicit)
//   user_added  -> first-join intro grounded in recent channel history
//   post_edited -> explicitly ignored
// All work is serialized per thread (KeyedQueue), tracked for graceful drain
// on shutdown, and caught up after WebSocket reconnects.

import type { Config } from "./config.ts";
import { errMessage } from "./log.ts";
import type { Logger } from "./log.ts";
import type { MattermostClient, MmChannel, MmPost, MmUser } from "./mattermost.ts";
import { byCreateAtAsc } from "./mattermost.ts";
import type { StateStore, ThreadState } from "./state.ts";
import type { MemoryStore } from "./memory.ts";
import type { RoutineStore, Routine } from "./routines.ts";
import type { AdminStore, AdminConfig } from "./admin.ts";
import { resolveChannelAllowed } from "./admin.ts";
import type { Backend, BackendResult, SessionSpec, WorkspaceInvocation } from "./backend/types.ts";
import { SessionResumeError } from "./backend/types.ts";
import {
  buildSystemPrompt,
  buildUserPrompt,
  buildSessionDeltaPrompt,
  formatTranscript,
  appendExternalChannelContext,
} from "./prompt.ts";
import { enactOps, opWarnings, resolveModel } from "./ops.ts";
import type { OpContext, OpOutcome } from "./ops.ts";
import { BUILTIN_PRESET_NAME, resolvePresetForUse } from "./presets.ts";
import type { CallParams, PresetStore, ResolvedPreset } from "./presets.ts";
import type { WorkspaceStore, WorkspaceCeiling, WorkspaceConfig } from "./workspace.ts";
import { resolveWorkspace, ceilingFromConfig, listWorkspaceSkills, workspaceGrantsTool } from "./workspace.ts";
import type { ProjectStore, Question, Task } from "./project.ts";
import { defangGroupMentions, isTerminalStatus } from "./project.ts";
import type { SessionRecord, SessionStore, SessionWatermark } from "./sessions.ts";
import { mergeWatermarks, newSessionId, postsAfterWatermark, watermarkOf } from "./sessions.ts";
import { fetchAttachments, existingAttachmentsDir } from "./attachments.ts";
import type { AttachmentsResult } from "./attachments.ts";
import { readRepoTips, diffRepoTips, readGitCommonDir } from "./git.ts";
import type { RepoTips } from "./git.ts";
import { KeyedQueue } from "./queue.ts";

const PLACEHOLDER = "🤔 _Thinking…_";
const CATCHUP_THREADS = 20;

/** Fixed tokens a task owner replies to confirm/dismiss an auto-close proposal (whole-message match,
 * trimmed + lowercased). Distinctive on purpose so a conversational word never false-fires a close;
 * the daemon echoes the exact phrase in the proposal post so the owner never has to guess it. */
const CLOSE_CONFIRM_TOKEN = "confirm-close";
const CLOSE_DISMISS_TOKEN = "keep-open";
/** An armed close-confirmation the owner never answers is disarmed after this long (the sweep clears
 * close_pending_at — it never auto-closes) so a stale proposal can't keep a quiet thread wake-y forever. */
const CLOSE_CONFIRM_DISARM_MS = 48 * 60 * 60 * 1000;

/**
 * Channel types exempt from channelPolicy: DMs ("D") and group messages ("G")
 * both carry no team_id and can never be meaningfully allow-listed (see
 * MmChannel.team_id and admin-cli's collectChannelRows, which excludes both
 * from list-channels/audit for the same reason) — so both are always allowed
 * regardless of policy, exactly like DMs. Pure and exported for testing.
 */
export function isPolicyExemptChannel(channel: Pick<MmChannel, "type">): boolean {
  return channel.type === "D" || channel.type === "G";
}

/**
 * Case-insensitive word-boundary @mention check (pure, exported for tests).
 * `@claude!` and trailing sentence punctuation (`@claude.`) count; longer
 * usernames (`@claudette`, `@claude_bot`) and email-like `me@claude` do not.
 */
export function hasMention(message: string, username: string): boolean {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // After the name: no letter/digit, and no username separator (._-) that is
  // itself followed by a letter/digit (i.e. we are mid-username).
  const re = new RegExp(`(?<![A-Za-z0-9])@${escaped}(?![A-Za-z0-9]|[._-][A-Za-z0-9])`, "i");
  return re.test(message);
}

/** One whitespace-delimited `@name` token (trailing sentence punctuation tolerated, like
 * hasMention); loose enough to also match a bot username carrying dots. Lowercased name or
 * undefined. The name capture is LAZY: "." is in both the name class (dotted bot usernames) and
 * the punctuation tail, and a greedy capture would absorb a trailing period into the name —
 * "@grok-hard." captured "grok-hard.", silently missing the registry (adversarial review). Lazy +
 * the $ anchor keeps interior dots ("@john.doe" → "john.doe") while trailing ones strip. */
function leadingAtToken(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  const m = /^@([A-Za-z0-9][A-Za-z0-9._-]*?)[.,:;!?]*$/.exec(token);
  return m === null ? undefined : m[1].toLowerCase();
}

/**
 * Detect a `@<preset>` reference in a triggering message (pure, exported for tests). Position is
 * the authorization: only the START of the message — optionally after ONE leading mention of the
 * bot itself ("@bot @grok-hard …") — counts. A mid-sentence "as @grok-hard suggested…" must never
 * hijack the turn's model: transcripts quote people, and a reference anywhere would let any
 * quoted text flip models. Case-insensitive; candidates are the live registry ∪ the built-in
 * @chat, minus the bot's own username (a leading @bot alone keeps meaning "address the bot").
 * Returns the (registry-cased, already-normalized) name or undefined.
 */
export function findPresetReference(message: string, presetNames: string[], botUsername: string): string | undefined {
  const bot = botUsername.toLowerCase();
  const candidates = new Set([BUILTIN_PRESET_NAME, ...presetNames.map((n) => n.toLowerCase())]);
  candidates.delete(bot);
  const tokens = message.trim().split(/\s+/);
  let name = leadingAtToken(tokens[0]);
  if (name === bot) name = leadingAtToken(tokens[1]);
  return name !== undefined && candidates.has(name) ? name : undefined;
}

export interface BotDeps {
  cfg: Config;
  mm: MattermostClient;
  state: StateStore;
  memory: MemoryStore;
  routines: RoutineStore;
  admin: AdminStore;
  workspace: WorkspaceStore;
  project: ProjectStore;
  sessions: SessionStore;
  presets: PresetStore;
  backend: Backend;
  log: Logger;
}

/** How build() should shape the user prompt: the full transcript (new/rebuilt session or
 * stateless), or only the posts past the session watermark (resumed session). */
type BuildMode = "full" | "delta";

/**
 * ONE consistent view of the channel's workspace for a whole turn: deliver() resolves it once and
 * hands it to the backend call AND every context build, so the system prompt's workspace section,
 * the attachment transcript labels, and the argv can never disagree mid-turn (a concurrent
 * workspace_set/clear — another thread's op or an admin CLI write — races the awaited I/O inside
 * build; re-resolving from disk there splits the view).
 */
interface WorkspaceSnapshot {
  ceiling: WorkspaceCeiling;
  stored?: WorkspaceConfig;
  resolved?: WorkspaceInvocation;
}

/** What build() hands deliver(): the prompts plus the session/attachment side-channels. */
interface BuiltContext {
  system: string;
  prompt: string;
  /** Set when this turn downloaded readable attachments — the backend scopes a Read grant to it. */
  attachmentsDir?: string;
  /** Newest post actually included in the prompt; persisted after a successful session call. */
  watermark?: SessionWatermark;
}

export class Bot {
  private cfg: Config;
  private mm: MattermostClient;
  private state: StateStore;
  private memory: MemoryStore;
  private routines: RoutineStore;
  private admin: AdminStore;
  private workspace: WorkspaceStore;
  private project: ProjectStore;
  private sessions: SessionStore;
  private presets: PresetStore;
  private backend: Backend;
  private log: Logger;
  private me: MmUser | null;
  /** Per-thread serialization (F2): key = rootId, intros use channelId. */
  private queue: KeyedQueue;
  /** In-flight work awaited by drain() on shutdown (F6), labeled for logging. */
  private inflight: Map<Promise<void>, string>;
  /** ms epoch of the newest posted event seen; reconnect catch-up baseline (F7). */
  private lastEventAt: number;
  /** Workspace-wide turn serialization for commit detection, keyed by the repo TOPLEVEL (not the
   * bound root path — two roots can point into one repo and share its ref store). Per-thread
   * serialization is not enough when several Mattermost threads share one repo: without this
   * lock, thread B's commit can land between thread A's pre/post snapshots and falsely arm A's
   * task. */
  private workspaceLocks: KeyedQueue;
  /** Injectable read-only git activity reader (auto-close commit detection: branch tips + every
   * worktree's HEAD, so a detached-HEAD commit in the opencode isolation worktree still counts).
   * Defaults to the real peek; overridable in tests so the propose path can be driven without a
   * live repo. */
  private gitRepoTips: (cwd: string, timeoutMs?: number) => Promise<RepoTips | undefined> = readRepoTips;

  constructor(deps: BotDeps) {
    this.cfg = deps.cfg;
    this.mm = deps.mm;
    this.state = deps.state;
    this.memory = deps.memory;
    this.routines = deps.routines;
    this.admin = deps.admin;
    this.workspace = deps.workspace;
    this.project = deps.project;
    this.sessions = deps.sessions;
    this.presets = deps.presets;
    this.backend = deps.backend;
    this.log = deps.log;
    this.me = null;
    this.queue = new KeyedQueue();
    this.inflight = new Map();
    this.lastEventAt = 0;
    this.workspaceLocks = new KeyedQueue();
  }

  /** Resolve the bot's own account; must run before events are handled. */
  async init(): Promise<MmUser> {
    this.me = await this.mm.getMe();
    return this.me;
  }

  /** Transparency footer: always the model that ACTUALLY served, plus — on a preset turn — the
   * preset name and any variant, so every parameter-affected reply is observable in-channel. */
  private footer(modelUsed: string, presetName?: string, variant?: string): string {
    const presetNote = presetName !== undefined ? ` · @${presetName}` : "";
    const variantNote = variant !== undefined ? ` · variant:${variant}` : "";
    return `\n\n---\n_🤖 ${modelUsed}${presetNote}${variantNote} · ${this.backend.name}_`;
  }

  /**
   * requesterId is the triggering post's real author id (ground truth from the Mattermost
   * event) — never anything the model's JSON claims. "" for routine/intro deliveries, which have
   * no live human requester: workspace_set/workspace_clear always reject in that context (there is
   * no one to admin-check), which is the correct, safe outcome.
   */
  private opContext(channelId: string, rootId: string, requesterId: string, teamId: string): OpContext {
    return {
      channelId,
      rootId,
      teamId,
      memory: this.memory,
      state: this.state,
      routines: this.routines,
      allowedModels: this.cfg.allowedModels,
      modelAliases: this.cfg.modelAliases,
      requesterId,
      mm: this.mm,
      admin: this.admin,
      workspace: this.workspace,
      workspaceCeiling: this.ceiling(),
      backendSupportsWorkspaces: this.backend.supportsWorkspaces,
      validateWorkspaceGrant: this.backend.validateWorkspaceGrant?.bind(this.backend),
      project: this.project,
      presets: this.presets,
      backendSupportsCallParams: this.backend.supportsCallParams,
      botUsername: this.me?.username ?? "",
    };
  }

  /**
   * Stakeholder/project context for buildSystemPrompt — team channels only (project = team).
   * DMs and group messages (team_id "") get undefined: no sections, and the ops decline anyway.
   */
  private projectPromptContext(
    teamId: string,
    rootId: string,
  ): { project?: NonNullable<Parameters<typeof buildSystemPrompt>[0]["project"]> } {
    if (teamId === "") return {};
    return {
      project: {
        stakeholderRoles: this.project.listRoles(teamId),
        roleDescriptions: this.project.listRoleDescriptions(teamId),
        tasks: this.project.listActiveTasks(teamId),
        pendingQuestions: rootId === "" ? [] : this.project.pendingForThread(rootId),
        pendingElsewhere: this.project.pendingCountElsewhere(teamId, rootId),
        recentDecisions: this.project.recentDecisions(teamId, 15),
      },
    };
  }

  /**
   * Deterministic "Waiting on" block appended after ops are enacted, built ONLY from the durable
   * store + role registry (ground truth) — never from anything the model's reply claims. Empty
   * when the thread has no pending questions, so it also vanishes on the resuming turn.
   */
  private waitingBlock(teamId: string, rootId: string): string {
    if (teamId === "" || rootId === "") return "";
    const pending = this.project.pendingForThread(rootId);
    if (pending.length === 0) return "";
    // The "proceed anyway" right is PER QUESTION (its own original requester —
    // ops.ts verifies exactly that), so attribute it per line, never via one header.
    const lines = pending.map((q) => {
      const reachable = this.reachableHolders(q);
      const mentions =
        reachable.length > 0 ? reachable.map((u) => `@${u}`).join(" ") : "(no channel-member holder — an admin can reassign)";
      return `- **${q.role}** ${mentions}: ${q.question} _[${q.id}]_ (asked for @${q.askedByUsername}, who can say "proceed anyway")`;
    });
    return `\n\n⏳ **Waiting on stakeholders** (reply in this thread to answer):\n${lines.join("\n")}`;
  }

  /**
   * The role-holders a "Waiting on"/nudge post may @mention for a question: the channel-present
   * snapshot captured at ask time (q.holders — never a non-member of this possibly-private channel,
   * which is what ask_stakeholders verified), intersected with who currently holds the role so a
   * since-revoked holder drops out. Empty when the role was reassigned away from everyone present.
   */
  private reachableHolders(q: Question): string[] {
    const current = this.project.holdersOf(q.teamId, q.role).map((h) => h.username);
    // Empty snapshot only ever means a question recorded before the holders column existed (the
    // migration backfills '[]', and ask_stakeholders guarantees ≥1 present holder for new questions).
    // For those transitional rows fall back to the current holders — the pre-fix behavior — rather
    // than silently dropping the @mention and posting a false "no holder" nudge.
    if (q.holders.length === 0) return current;
    const currentSet = new Set(current);
    return q.holders.filter((u) => currentSet.has(u));
  }

  /**
   * Respond-policy predicate, shared by live posts (handlePosted) and reconnect catch-up so the two
   * can never diverge. Quiet mode suppresses joined-thread replies EXCEPT in a thread that holds
   * pending stakeholder questions OR an armed close-confirmation — the bot is waiting on a human
   * there, so their reply must be able to wake it (see docs/DESIGN.md stakeholder layer; the
   * exception is disclosed in the quiet_mode prompt).
   */
  private wouldTrigger(args: {
    isDm: boolean;
    mentioned: boolean;
    joined: boolean;
    quiet: boolean;
    hasPending: boolean;
    hasClosePending: boolean;
  }): boolean {
    return args.isDm || args.mentioned || (args.joined && (!args.quiet || args.hasPending || args.hasClosePending));
  }

  /** Operator ceiling for chat-driven workspace config — the shared ceilingFromConfig (config.ts +
   * the MCP catalog file, read fresh every call like admin.get() so a catalog edit applies live). */
  private ceiling(): WorkspaceCeiling {
    return ceilingFromConfig(this.cfg);
  }

  /**
   * System-prompt context describing what's available/currently bound (see prompt.ts's Workspace
   * section). Built from deliver()'s ONE per-turn WorkspaceSnapshot — never a fresh store read:
   * the argv is built from the same snapshot, and re-resolving here let a concurrent
   * workspace_set/clear make the prompt advertise tools the argv didn't carry (or vice versa).
   */
  private workspacePromptContext(snapshot: WorkspaceSnapshot): {
    workspaceRootNames: string[];
    workspaceAllowedTools: string[];
    workspaceMcpNames: string[];
    workspaceAllowedSkills: string[];
    currentWorkspace?: { rootName: string; tools: string[]; mcpServers: string[] };
    workspaceSkills?: string[];
  } {
    const { ceiling, stored, resolved } = snapshot;
    // Skills actually usable in this channel this turn: the root's catalog, narrowed to the grant's
    // allowlist when one is set (this is exactly what the backend enforces via skillOverrides).
    let workspaceSkills: string[] | undefined;
    if (resolved !== undefined) {
      const catalog = listWorkspaceSkills(resolved.cwd);
      workspaceSkills = resolved.skills === undefined ? catalog : catalog.filter((s) => resolved.skills?.includes(s));
    }
    return {
      workspaceRootNames: Object.keys(ceiling.roots),
      workspaceAllowedTools: ceiling.allowedTools,
      workspaceMcpNames: Object.keys(ceiling.mcpCatalog),
      workspaceAllowedSkills: ceiling.allowedSkills,
      currentWorkspace:
        resolved !== undefined && stored !== undefined
          ? { rootName: stored.rootName, tools: stored.tools, mcpServers: stored.mcpServers }
          : undefined,
      workspaceSkills,
    };
  }

  /**
   * Effective-allowed check for a channel under the CURRENT admin policy
   * (admin.json is read fresh by default, so CLI edits apply live). Never
   * influenced by channel content — this is the trusted-config side of the
   * split, not an LLM-emittable op (see admin.ts / docs/DESIGN.md). Callers
   * that already have a same-tick AdminConfig on hand (no intervening queue
   * hop) may pass it to avoid a redundant disk read; callers separated from
   * their next admin.get() by a per-thread queue (respond/intro builds)
   * should NOT pass one, so that read stays fresh across the gap.
   */
  private isChannelAllowed(channel: MmChannel, admin: AdminConfig = this.admin.get()): boolean {
    return resolveChannelAllowed({
      policy: admin.channelPolicy,
      isDm: isPolicyExemptChannel(channel),
      channelId: channel.id,
      teamId: channel.team_id,
      allowedChannels: admin.allowedChannels,
      allowedTeams: admin.allowedTeams,
    });
  }

  /**
   * Post the "not enabled in this channel" notice exactly once per channel
   * (tracked via ChannelState.policyNotified), then stay silent on every
   * subsequent disallowed message — no backend call is ever made either way.
   */
  private async notifyDisallowed(channelId: string): Promise<void> {
    if (this.state.getChannel(channelId).policyNotified) return;
    this.state.setChannelPolicyNotified(channelId);
    await this.mm
      .createPost({
        channel_id: channelId,
        message: `❌ I'm not enabled in this channel yet. Ask an admin to run \`yarn admin allow-channel ${channelId}\`.`,
      })
      .catch((err) => this.log.error("failed to post channel-not-allowed notice", err));
  }

  /** Register work for graceful shutdown; rejections stay the caller's job. */
  private track(work: Promise<void>, label: string): Promise<void> {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.set(settled, label);
    void settled.then(() => this.inflight.delete(settled));
    return work;
  }

  /** Wait (bounded) for in-flight responses/routines to finish (F6). */
  async drain(timeoutMs = 20_000): Promise<void> {
    if (this.inflight.size === 0) return;
    this.log.info(
      `draining ${this.inflight.size} in-flight task(s) (max ${timeoutMs}ms): ${[...this.inflight.values()].join(", ")}`,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolveTimeout) => {
      timer = setTimeout(resolveTimeout, timeoutMs);
      timer.unref();
    });
    await Promise.race([Promise.allSettled([...this.inflight.keys()]), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (this.inflight.size > 0) {
      this.log.warn(`giving up on ${this.inflight.size} task(s): ${[...this.inflight.values()].join(", ")}`);
    }
  }

  handleEvent(event: string, data: Record<string, unknown>, broadcast: Record<string, unknown>): void {
    if (event === "posted") {
      this.handlePosted(data).catch((err) => this.log.error("posted handler failed", err));
    } else if (event === "user_added") {
      this.handleUserAdded(data, broadcast).catch((err) => this.log.error("user_added handler failed", err));
    } else if (event === "post_edited") {
      // Edits never trigger a response and never change what was already seen.
      this.log.debug("post_edited ignored");
    }
  }

  /** True for posts authored by a bot other than us (or bot-flagged props). */
  private async isForeignBotPost(post: MmPost): Promise<boolean> {
    const me = this.me;
    if (me === null || post.user_id === me.id) return false;
    const props = post.props ?? {};
    if (props.from_bot === "true" || props.from_bot === true) return true;
    const user = await this.mm.getUser(post.user_id).catch(() => null);
    return user?.is_bot === true;
  }

  /** True for posts we never treat as conversation: system posts + other bots'. */
  private async isIgnorablePost(post: MmPost): Promise<boolean> {
    if (post.type !== undefined && post.type !== "") return true;
    return this.isForeignBotPost(post);
  }

  /** Drop system posts, other bots' posts, and (optionally) specific post ids. */
  private async filterPosts(posts: MmPost[], excludeIds: string[]): Promise<MmPost[]> {
    const candidates = posts.filter((p) => !excludeIds.includes(p.id));
    const ignorable = await Promise.all(candidates.map((p) => this.isIgnorablePost(p)));
    return candidates.filter((_, i) => !ignorable[i]);
  }

  /** Resolve unique author ids to usernames; cold-cache misses run in parallel. */
  private async usernameMap(posts: MmPost[]): Promise<Map<string, string>> {
    const ids = [...new Set(posts.map((p) => p.user_id))];
    const entries = await Promise.all(
      ids.map(async (id): Promise<[string, string]> => {
        const u = await this.mm.getUser(id).catch(() => null);
        return [id, u?.username ?? "unknown-user"];
      }),
    );
    return new Map(entries);
  }

  private async handlePosted(data: Record<string, unknown>): Promise<void> {
    const me = this.me;
    if (me === null) return;
    if (typeof data.post !== "string") return;
    let post: MmPost;
    try {
      post = JSON.parse(data.post) as MmPost;
    } catch {
      return;
    }

    // High-water mark of seen events; catch-up only looks past this (F7).
    if (typeof post.create_at === "number" && post.create_at > this.lastEventAt) {
      this.lastEventAt = post.create_at;
    }

    // Ignore: own posts, other bots, system posts.
    if (post.user_id === me.id) return;
    if (await this.isIgnorablePost(post)) return;

    const mentioned = hasMention(post.message ?? "", me.username);
    const rootId = post.root_id !== undefined && post.root_id !== "" ? post.root_id : post.id;

    try {
      const channel = await this.mm.getChannel(post.channel_id);
      const isDm = channel.type === "D";
      const threadState = this.state.getThread(rootId);
      const channelState = this.state.getChannel(post.channel_id);

      // Respond policy (shared with reconnect catch-up via wouldTrigger so the two never diverge).
      const triggered = this.wouldTrigger({
        isDm,
        mentioned,
        joined: threadState.joined,
        quiet: channelState.quiet,
        hasPending: this.project.hasPendingForThread(rootId),
        hasClosePending: this.project.hasClosePendingForThread(rootId),
      });
      if (!triggered) return;

      // Admin channel policy (F-admin): DMs are always exempt. A disallowed
      // channel never reaches the backend; the notice fires once per channel.
      if (!isDm && !this.isChannelAllowed(channel)) {
        await this.notifyDisallowed(channel.id);
        return;
      }

      // Join on mention; refresh lastActivity on every handled thread reply (F14).
      if (mentioned || threadState.joined) this.state.setThreadJoined(rootId);

      const isFreshRootMention = mentioned && !isDm && (post.root_id === undefined || post.root_id === "");
      // Serialize per thread (F2): thread state is re-read when the task runs.
      await this.track(
        this.queue.run(rootId, () =>
          this.respond(post, rootId, channel, this.state.getThread(rootId), isFreshRootMention),
        ),
        `respond thread=${rootId}`,
      );
    } catch (err) {
      // Pre-placeholder failures: best-effort explicit error into the thread.
      this.log.error("posted handler failed", err);
      if (mentioned || this.state.getThread(rootId).joined) {
        await this.mm
          .createPost({
            channel_id: post.channel_id,
            root_id: rootId,
            message: `❌ I couldn't finish this: ${errMessage(err)}. Try again or switch models.`,
          })
          .catch((postErr) => this.log.error("failed to post error reply", postErr));
      }
    }
  }

  /**
   * The one delivery pipeline (F5): build context, call the backend, enact
   * ops, append warnings + a footer naming the model that actually answered,
   * and hand the message to the sink. Any failure goes through the SAME sink
   * as an explicit ❌ decline. Returns true when the reply was delivered.
   *
   * Sessions (useSession, respond() only): when enabled and the thread has a valid session
   * record, the backend RESUMES that CLI session and build() supplies only the delta since the
   * watermark; otherwise a new session is created from the full transcript. A session-shaped
   * failure (SessionResumeError — the CLI lost/GC'd the jsonl) is retried exactly once as
   * "full rebuild in a fresh session": the Mattermost thread is the source of truth, so lost
   * continuity costs one rebuild, never a failed user turn. All other errors stay explicit.
   */
  private async deliver(args: {
    channelId: string;
    /** Thread root id; "" when there is no thread context (routines, intros). */
    rootId: string;
    /** The triggering post's real author id; "" for routine/intro deliveries (no live requester). */
    requesterId: string;
    /** The channel's team id ("" for DMs/group messages) — the stakeholder layer's project key. */
    teamId: string;
    model: string;
    /** Error lead-in, e.g. `I couldn't finish this`. */
    errorLead: string;
    /** Optional reply prefix, e.g. the routine banner. */
    prefix?: string;
    /** Opt into per-thread CLI session resume (respond() only; intros/routines stay stateless). */
    useSession?: boolean;
    /** Validated call params for a `@preset` turn (see presets.ts) — this turn only. */
    callParams?: CallParams;
    /** Backend agent-name override for a `@preset` turn (opencode runs the call as this agent). */
    agentName?: string;
    /** The resolved preset's name, for the transparency footer. */
    presetName?: string;
    /**
     * `workspace` is deliver()'s OWN per-turn snapshot (ceiling + stored + resolved), handed down
     * so the build and the backend call can never disagree: re-resolving inside build() (which
     * runs during awaited I/O) let a concurrent workspace_set/clear make the transcript promise
     * readable attachments while the argv dropped the Read grant — and the system prompt's
     * workspace section advertise a grant the argv didn't carry (found by the adversarial review).
     */
    build: (mode: BuildMode, since: SessionRecord | undefined, workspace: WorkspaceSnapshot) => Promise<BuiltContext>;
    sink: (message: string) => Promise<unknown>;
  }): Promise<boolean> {
    // True once this turn's backend call succeeded with a session attached — the CLI has recorded
    // an assistant turn. Hoisted out of the try so the catch can see it (delivery-failure rule).
    let sessionAdvancedThisTurn = false;
    let releaseWorkspaceTurn: (() => void) | undefined;
    try {
      // Resolved+ceiling-revalidated fresh every TURN (like admin.get()) — if the operator
      // shrank the ceiling since this channel was configured, it silently falls back to the safe
      // tool-less path rather than erroring (same posture as isChannelAllowed/runRoutine). One
      // snapshot per turn: prompt, transcript labels, and argv all derive from it (see
      // WorkspaceSnapshot).
      const ceiling = this.ceiling();
      const storedWorkspace = this.workspace.get(args.channelId);
      const resolvedWorkspace: WorkspaceInvocation | undefined = resolveWorkspace(storedWorkspace, ceiling);
      const workspaceSnapshot: WorkspaceSnapshot = { ceiling, stored: storedWorkspace, resolved: resolvedWorkspace };
      const timeoutSec = resolvedWorkspace !== undefined ? this.cfg.workspaceTimeoutSec : this.cfg.botTimeoutSec;

      // Sessions are cwd-scoped (verified live) — the effective cwd is part of the record's
      // identity, so a workspace (re)bind invalidates the thread's session up front. For a
      // workspace turn the session actually lives under the backend's run cwd, which may differ
      // from the bound root (opencode uses an isolation worktree derived from DATA_DIR): use
      // workspaceSessionCwd so a DATA_DIR move — which changes that path but not the bound root —
      // invalidates the record instead of hanging on a foreign-cwd resume.
      const callCwd =
        resolvedWorkspace !== undefined
          ? (this.backend.workspaceSessionCwd?.(resolvedWorkspace) ?? resolvedWorkspace.cwd)
          : this.backend.defaultCwd;
      const sessionsOn =
        args.useSession === true &&
        this.cfg.sessionsEnabled &&
        this.backend.supportsSessions &&
        args.rootId !== "" &&
        callCwd !== undefined;
      let record = sessionsOn ? this.sessions.get(args.rootId) : undefined;
      if (record !== undefined && record.cwd !== callCwd) {
        this.log.info(`thread ${args.rootId}: session cwd changed (${record.cwd} -> ${callCwd}); starting a fresh session`);
        this.sessions.delete(args.rootId);
        record = undefined;
      }

      // Auto-close: serialize the WHOLE workspace turn for a shared repo, then snapshot its
      // activity tips before any backend call. Per-thread serialization alone permits two threads
      // on the same repo to overlap, making one thread's commit look like the other's. A failed
      // peek is `undefined`, distinct from a valid empty repository, and therefore disables the
      // proposal for this turn.
      const proposeClosure = resolvedWorkspace !== undefined && args.teamId !== "" && args.rootId !== "";
      // Every tool-enabled turn takes the lock, including routines/intros that cannot themselves
      // propose closure: they can still run Git and must not move a branch inside another turn's
      // observation window. The lock KEY is the repo's COMMON git dir (realpath of `--git-common-dir`),
      // not the bound path: two workspace roots can share ONE repository's ref store — either the
      // same repo under two names, or two LINKED WORKTREES of one repo (distinct toplevels, same
      // common dir). Keying by the shared ref store makes those serialize; a bound-path or toplevel
      // key would let their pre/post windows interleave and cross-arm each other's tasks. A non-repo
      // root has no common dir; fall back to the bound path (the tips peek fails there anyway →
      // proposals stay off, fail closed). Snapshots run in the bound root — `for-each-ref` /
      // `worktree list` are repo-global from any worktree, so they see the opencode isolation
      // worktree's commits too.
      const snapshotCwd = resolvedWorkspace?.cwd;
      if (resolvedWorkspace !== undefined) {
        const lockKey = (await readGitCommonDir(resolvedWorkspace.cwd)) ?? resolvedWorkspace.cwd;
        releaseWorkspaceTurn = await this.workspaceLocks.acquire(lockKey);
      }
      const preTips = proposeClosure && snapshotCwd !== undefined ? await this.gitRepoTips(snapshotCwd) : undefined;

      let built = await args.build(record !== undefined ? "delta" : "full", record, workspaceSnapshot);
      let session: SessionSpec | undefined = sessionsOn
        ? record !== undefined
          ? { resumeId: record.sessionId }
          : { createId: newSessionId() }
        : undefined;
      const callBackend = (): Promise<BackendResult> =>
        this.backend.complete({
          system: built.system,
          prompt: built.prompt,
          model: args.model,
          timeoutSec,
          workspace: resolvedWorkspace,
          session,
          attachmentsDir: built.attachmentsDir,
          callParams: args.callParams,
          agentName: args.agentName,
        });
      let result: BackendResult;
      try {
        result = await callBackend();
      } catch (err) {
        if (!sessionsOn || !(err instanceof SessionResumeError)) throw err;
        this.log.warn(`thread ${args.rootId}: session call failed (${errMessage(err)}); rebuilding full context in a fresh session`);
        this.sessions.delete(args.rootId);
        built = await args.build("full", undefined, workspaceSnapshot);
        session = { createId: newSessionId() };
        result = await callBackend();
      }
      // Persist the watermark IMMEDIATELY after the call succeeds: the delta now lives inside the
      // session jsonl. If anything BELOW fails (op enactment, follow-up, sink), the catch deletes
      // this record — the session then holds an assistant turn the user never received, and the
      // only honest recovery is a full rebuild from the thread (the source of truth). A RESUMED
      // turn merges with the stored watermark (later wins, ties union ids) — this turn may have
      // force-sent an old post (empty delta), and regressing the mark would re-send everything
      // after it on the next turn. Writing a fresh record here also CLEARS a consumed
      // pendingReplay (the delta this turn carried the replayed posts).
      // Prefer the id the backend itself reported (opencode mints its own — result.sessionId is
      // the id that ACTUALLY served); claude never sets it, so the daemon-minted spec id stands.
      const sessionId = result.sessionId ?? session?.resumeId ?? session?.createId;
      if (sessionsOn && sessionId !== undefined && callCwd !== undefined && built.watermark !== undefined) {
        const watermark =
          session?.resumeId !== undefined && record !== undefined
            ? mergeWatermarks(record, built.watermark)
            : built.watermark;
        // Destructure rather than spread: mergeWatermarks may return the stored RECORD itself
        // (stored mark later than this turn's), and spreading it would smuggle a consumed
        // pendingReplay into the fresh record instead of clearing it.
        const { lastSentCreateAt, lastSentIds } = watermark;
        this.sessions.set(args.rootId, { sessionId, cwd: callCwd, lastSentCreateAt, lastSentIds, updatedAt: Date.now() });
        sessionAdvancedThisTurn = true;
      }

      const outcomes = await enactOps(result.ops, this.opContext(args.channelId, args.rootId, args.requesterId, args.teamId));
      for (const o of outcomes) this.log.info(`op ${o.op}: ${o.ok ? "ok" : "rejected"} — ${o.detail}`);

      // Bounded one-hop follow-up for read_channel: the model had no data yet when it emitted the
      // op, so — only on a successful resolution — run exactly one more backend call with the
      // fetched content appended. Never chained: a second read_channel in the follow-up is simply
      // not enacted (filtered out below), so there's no cross-channel traversal loop.
      let finalResult = result;
      let finalOutcomes = outcomes;
      const readChannel = outcomes.find((o) => o.op === "read_channel" && o.ok);
      const target =
        readChannel !== undefined && typeof readChannel.data === "object" && readChannel.data !== null
          ? (readChannel.data as { channelId?: unknown; channelName?: unknown })
          : undefined;
      if (target !== undefined && typeof target.channelId === "string" && typeof target.channelName === "string") {
        const me = this.me;
        // Authorization already succeeded. A fetch failure must abort the turn through deliver()'s
        // explicit error path; treating it as [] would let the model claim the channel is empty.
        const posts = await this.mm.getChannelPosts(target.channelId, this.cfg.channelHistoryLimit);
        const filtered = await this.filterPosts(posts, []);
        const users = await this.usernameMap(filtered);
        const externalTranscript = formatTranscript(filtered, users, me?.id ?? "");
        // The follow-up model call sees pre-enactment context, so (a) tell it which ops already
        // ran, and (b) drop any follow-up op IDENTICAL to one that already succeeded — otherwise
        // a re-emitted ask_stakeholders/memory_add would duplicate durable state this same turn.
        const enactedNotes = outcomes.filter((o) => o.ok).map((o) => `${o.op}: ${o.detail}`);
        const alreadyEnacted = new Set(
          result.ops.filter((_, i) => outcomes[i]?.ok).map((o) => JSON.stringify(o)),
        );
        // The follow-up is ALWAYS a stateless one-off call, even in session mode: resuming the
        // session here would bake the fetched channel's transcript into this thread's DURABLE
        // context, where later turns could surface it to participants who were never membership-
        // checked against that channel (only the original requester was — see ops.ts's
        // read_channel authorization). Since a session turn's prompt was only a delta, rebuild
        // the full transcript so the standalone follow-up has complete context.
        const followUpBase = session !== undefined ? await args.build("full", undefined, workspaceSnapshot) : built;
        const followUpPrompt = appendExternalChannelContext(
          followUpBase.prompt,
          target.channelName,
          externalTranscript,
          enactedNotes,
        );
        // The follow-up is the same turn's REAL answer, so a preset's params/agent apply to it too.
        const followUp = await this.backend.complete({
          system: followUpBase.system,
          prompt: followUpPrompt,
          model: args.model,
          timeoutSec,
          workspace: resolvedWorkspace,
          attachmentsDir: followUpBase.attachmentsDir,
          callParams: args.callParams,
          agentName: args.agentName,
        });
        const followUpOps = followUp.ops.filter(
          (o) => o.op !== "read_channel" && !alreadyEnacted.has(JSON.stringify(o)),
        );
        const followUpOutcomes = await enactOps(followUpOps, this.opContext(args.channelId, args.rootId, args.requesterId, args.teamId));
        for (const o of followUpOutcomes) this.log.info(`op ${o.op}: ${o.ok ? "ok" : "rejected"} — ${o.detail} (follow-up)`);
        finalResult = followUp;
        finalOutcomes = [...outcomes, ...followUpOutcomes];
      }

      // Still inside the per-repo lock: no other bot turn on this repo can move a branch between
      // the pre/post snapshots. Both snapshots must succeed; `undefined` is a failed peek, not an
      // empty repo. External human/git activity can still produce a proposal, which remains harmless
      // because the owner must explicitly confirm closure.
      const postTips =
        proposeClosure && preTips !== undefined && snapshotCwd !== undefined ? await this.gitRepoTips(snapshotCwd) : undefined;
      const commitsDetected = preTips !== undefined && postTips !== undefined && diffRepoTips(preTips, postTips);

      const warnings = opWarnings(finalOutcomes);
      // Read AFTER enactment so a just-asked question appears and a just-answered one is gone.
      const message =
        (args.prefix ?? "") +
        finalResult.reply.trim() +
        (warnings.length > 0 ? "\n\n" + warnings.join("\n") : "") +
        this.waitingBlock(args.teamId, args.rootId) +
        this.footer(finalResult.modelUsed, args.presetName, args.callParams?.variant);
      const delivered = await args.sink(message);
      // A read_channel turn's REAL answer came from the stateless follow-up, so the session's own
      // assistant turn is only the pre-fetch "checking…" reply. Queue the delivered post for
      // force-inclusion in the next delta (SessionRecord.pendingReplay) so the session catches up
      // with what the thread actually saw. Privacy holds: this replays only the bot's own public
      // reply, already visible in the thread — never the fetched channel's transcript.
      //
      // Best-effort by design: the reply IS delivered at this point, so a failed bookkeeping
      // write (ENOSPC on sessions.json) must never fall through to the catch — that would
      // re-patch the delivered answer with ❌ and invalidate a session over a turn that
      // succeeded. Worst case without the mark is the documented one-thread staleness seam.
      if (sessionsOn && finalResult !== result) {
        const deliveredId = (delivered as { id?: unknown } | null | undefined)?.id;
        if (typeof deliveredId === "string" && deliveredId !== "") {
          try {
            this.sessions.markReplay(args.rootId, [deliveredId]);
          } catch (err) {
            this.log.warn(`thread ${args.rootId}: failed to queue read_channel replay — the session will lag the thread`, err);
          }
        }
      }

      // Auto-close proposal — END OF TURN, in its OWN swallowing guard. A throw here must NEVER reach
      // the catch below: the reply is already delivered, and the catch would re-patch it with ❌ and
      // drop a healthy session (same discipline as the replay bookkeeping above). Arms close_pending
      // and posts the owner @mention only when this workspace turn actually produced commits.
      if (proposeClosure && commitsDetected) {
        try {
          await this.maybeProposeClosure({
            channelId: args.channelId,
            rootId: args.rootId,
            teamId: args.teamId,
            outcomes: finalOutcomes,
          });
        } catch (err) {
          this.log.error(`thread ${args.rootId}: close-proposal step failed (ignored)`, err);
        }
      }
      return true;
    } catch (err) {
      // Errors are explicit, never silent.
      this.log.error(`delivery failed (${args.errorLead})`, err);
      // The session recorded this turn's reply as an assistant turn, but the user never received
      // it (op enactment, follow-up, or the sink failed) — and the daemon's ❌ post below is
      // bot-authored, so no future delta would ever tell the model its answer was lost. Drop the
      // record: the next turn rebuilds the full context from the thread, which honestly lacks the
      // reply. One rule covers every IN-PROCESS failure of this shape; an uncatchable death
      // (SIGKILL/OOM/power) in the persist→sink window is the documented residual gap — see
      // DESIGN.md's session-model section.
      if (sessionAdvancedThisTurn) {
        this.log.warn(`thread ${args.rootId}: reply undelivered after the session advanced — invalidating the session`);
        this.sessions.delete(args.rootId);
      }
      await args
        .sink(`❌ ${args.errorLead}: ${errMessage(err)}. Try again or switch models.`)
        .catch((sinkErr) => this.log.error("failed to deliver error message", sinkErr));
      return false;
    } finally {
      releaseWorkspaceTurn?.();
    }
  }

  /**
   * Deterministic close-confirmation handler (auto-close feature). If `post` is the OWNER of a
   * close-pending task in this thread (ground-truth `post.user_id === task.createdBy`, never model-
   * claimed) replying the exact confirm/dismiss token, enact it directly against the store and return
   * true so the caller skips the whole placeholder+backend turn. Any other post — non-owner, wrong
   * text, or no armed task — returns false and falls through to a normal turn. Team-scoped (a DM/GM
   * has no tasks). This is the ONLY chat path that closes a task without going through ops.ts's
   * owner-guard, and it re-checks the same owner identity, so the invariant holds.
   */
  private async handleCloseConfirmation(post: MmPost, rootId: string, channel: MmChannel): Promise<boolean> {
    if (channel.team_id === "") return false;
    const armed = this.project.closePendingTaskForThread(rootId);
    if (armed === undefined || post.user_id !== armed.createdBy) return false;
    const text = (post.message ?? "").trim().toLowerCase();
    const title = defangGroupMentions(armed.title);
    // Store writes key on the TASK's own teamId (its primary key), never the channel's CURRENT
    // team: a channel moved between teams after arming would otherwise miss the row and swallow
    // the owner's confirmation without a trace (explicit-errors rule).
    if (text === CLOSE_CONFIRM_TOKEN) {
      const updated = this.project.updateTask(armed.teamId, armed.id, { status: "done" });
      if (updated === undefined) {
        // Near-unreachable (the armed row was read just above) — but a swallowed confirmation
        // would leave the owner believing the task closed, so say it failed.
        this.log.warn(`task ${armed.id}: owner confirmed close but the task was gone`);
        await this.mm
          .createPost({ channel_id: channel.id, root_id: rootId, message: `⚠️ Couldn't close **${title}** — the task no longer exists. _[${armed.id}]_` })
          .catch((err) => this.log.error(`task ${armed.id}: failed to post close failure`, err));
        return true; // nothing to close; still don't run a backend turn for a bare token
      }
      await this.mm
        .createPost({ channel_id: channel.id, root_id: rootId, message: `✅ Closed **${title}** — marked done. _[${armed.id}]_` })
        .catch((err) => this.log.error(`task ${armed.id}: failed to post close confirmation`, err));
      this.log.info(`task ${armed.id}: closed by owner confirmation`);
      return true;
    }
    if (text === CLOSE_DISMISS_TOKEN) {
      this.project.clearClosePending(armed.teamId, armed.id);
      await this.mm
        .createPost({ channel_id: channel.id, root_id: rootId, message: `👍 Keeping **${title}** open _[${armed.id}]_.` })
        .catch((err) => this.log.error(`task ${armed.id}: failed to post dismiss confirmation`, err));
      this.log.info(`task ${armed.id}: close proposal dismissed by owner`);
      return true;
    }
    return false;
  }

  /**
   * End-of-turn auto-close proposal. After the serialized workspace turn observed a successful
   * branch-tip change, identify one candidate, ARM it atomically, and post a daemon-
   * authored proposal @-mentioning the task OWNER with the exact confirm/dismiss tokens. The close
   * itself never happens here — only the owner's fixed-token reply (handleCloseConfirmation) closes it.
   */
  private async maybeProposeClosure(args: {
    channelId: string;
    rootId: string;
    teamId: string;
    outcomes: OpOutcome[];
  }): Promise<void> {
    // ONE armed proposal per thread: closePendingTaskForThread resolves oldest-first, so a second
    // armed task would let the owner's bare `confirm-close` silently close the WRONG task (or
    // no-op entirely when the two owners differ). Per-thread turns are serialized (KeyedQueue),
    // so this check-then-arm cannot race itself.
    if (this.project.hasClosePendingForThread(args.rootId)) return;
    const candidate = this.selectClosureCandidate(args.teamId, args.rootId, args.outcomes);
    if (candidate === undefined) return; // 0 or >1 candidates → fail closed
    // Atomic: arms only an active, not-already-armed task, so a second commit-producing turn while a
    // proposal is outstanding is a silent no-op (no duplicate post).
    if (!this.project.setClosePending(args.teamId, candidate.id)) return;
    const title = defangGroupMentions(candidate.title);
    const owner = candidate.createdByUsername || candidate.createdBy;
    // "new commits landed", never "I pushed": the detection axis is the shared ref store
    // (readRepoTips), which also fires on local-only and detached-HEAD commits — a push may not
    // have happened, and the daemon must not assert repo state it hasn't verified.
    const message =
      `✅ **${title}** looks done — new commits landed in the workspace repo. ` +
      `@${owner} reply \`${CLOSE_CONFIRM_TOKEN}\` to close it, or \`${CLOSE_DISMISS_TOKEN}\` to keep it open. _[${candidate.id}]_`;
    try {
      await this.mm.createPost({ channel_id: args.channelId, root_id: args.rootId, message });
    } catch (err) {
      // The owner never saw the proposal. Roll the arm back so a later commit-producing turn can
      // propose again instead of leaving an invisible close_pending state until the reminder/TTL.
      this.project.clearClosePending(args.teamId, candidate.id);
      throw err;
    }
    this.log.info(`task ${candidate.id}: proposed close to owner @${owner}`);
  }

  /**
   * Pick the single task a completed workspace turn should propose to close, or undefined (skip).
   * Primary signal: a task the model moved INTO `in_progress` this turn (the outcome's structured
   * `statusSet`) — "I am working on this", the one update shape that ties the turn's commits to a
   * task. A task_create or a detail/position-only task_update is NOT a signal: planning future
   * work, or annotating a task, proves nothing finished (a "fix the typo and ADD a task to
   * refactor" turn must not propose closing the brand-new refactor task). Candidates are also
   * pinned to THIS thread (task.rootId === rootId): the proposal post, the owner's bare token
   * (closePendingTaskForThread), the reminder, and the quiet-mode wake gate all key on the task's
   * ORIGIN thread — arming a task rooted elsewhere would post a proposal whose confirmation the
   * handler could never find, and later remind a thread that never saw it. Fallback: exactly one
   * open task rooted in this thread that was NOT created this turn. Ambiguity (0 or >1) →
   * undefined, fail closed.
   */
  private selectClosureCandidate(teamId: string, rootId: string, outcomes: OpOutcome[]): Task | undefined {
    const seen = new Set<string>();
    const createdThisTurn = new Set<string>();
    const started: Task[] = [];
    // The model emitted an explicit "I'm working on THIS task" signal this turn (any in_progress
    // task_update), even if it didn't qualify as a local candidate below. When true, the model has
    // pointed at a specific task, so the "sole open task in this thread" fallback must NOT fire —
    // arming a DIFFERENT task the model never touched (e.g. because the signalled task is rooted in
    // another thread) would propose closing unrelated work. Fail closed instead.
    let sawInProgressSignal = false;
    for (const o of outcomes) {
      if (!o.ok || o.data === null || typeof o.data !== "object") continue;
      const data = o.data as { taskId?: unknown; statusSet?: unknown };
      if (typeof data.taskId !== "string") continue;
      if (o.op === "task_create") {
        createdThisTurn.add(data.taskId);
        continue;
      }
      if (o.op !== "task_update" || data.statusSet !== "in_progress" || seen.has(data.taskId)) continue;
      seen.add(data.taskId);
      sawInProgressSignal = true;
      const t = this.project.getTask(teamId, data.taskId);
      if (t !== undefined && !isTerminalStatus(t.status) && t.rootId === rootId) started.push(t);
    }
    if (started.length === 1) return started[0];
    if (started.length > 1) return undefined; // model started several — too ambiguous to auto-propose
    // The model named a task but none qualified as an in-thread candidate — don't guess a different one.
    if (sawInProgressSignal) return undefined;
    const byRoot = this.project.openTasksByRoot(teamId, rootId).filter((t) => !createdThisTurn.has(t.id));
    return byRoot.length === 1 ? byRoot[0] : undefined;
  }

  private async respond(
    post: MmPost,
    rootId: string,
    channel: MmChannel,
    threadState: ThreadState,
    isFreshRootMention: boolean,
  ): Promise<void> {
    const me = this.me;
    if (me === null) return;
    const isDm = channel.type === "D";

    // Fast path: a task owner replying the exact close-confirmation token closes (or dismisses) the
    // proposal deterministically — no placeholder, no backend call, model never in the close decision.
    if (await this.handleCloseConfirmation(post, rootId, channel)) return;

    this.mm.typing(me.id, channel.id, rootId).catch((err) => this.log.debug("typing failed", err));

    // Placeholder failures propagate to handlePosted's catch (best-effort error post).
    const placeholder = await this.mm.createPost({
      channel_id: channel.id,
      root_id: rootId,
      message: PLACEHOLDER,
    });

    // Leading `@preset` reference (presets.ts): a deterministic daemon parse of the triggering
    // post — never a model-emitted op — resolved against the live registry BEFORE model
    // resolution. One message only: nothing is written to thread state, so the next turn reverts.
    let preset: ResolvedPreset | undefined;
    const presetRef = findPresetReference(post.message ?? "", this.presets.names(), me.username);
    if (presetRef !== undefined) {
      const resolution = resolvePresetForUse(presetRef, this.presets.get(presetRef), {
        defaultModel: this.cfg.defaultModel,
        resolveModel: (m) => resolveModel(m, this.cfg.allowedModels, this.cfg.modelAliases),
        backendSupportsCallParams: this.backend.supportsCallParams,
      });
      if (!resolution.ok) {
        // The user asked for a SPECIFIC configuration — declining beats silently answering with
        // the default (a hidden substitution, F1). Zero backend calls on this path.
        await this.mm
          .patchPost(placeholder.id, `❌ @${presetRef}: ${resolution.reason}`)
          .catch((err) => this.log.error("failed to patch preset decline", err));
        // Session bookkeeping (adversarial review): the declined REQUEST enters the next delta
        // (it's a user post past the watermark) but the daemon's ❌ patch would not (bot posts are
        // excluded) — a resumed session would see an unanswered request and answer it on the
        // default model, silently overriding the decline. Queue the patched placeholder for
        // replay; no-ops when the thread has no session record. Best-effort like markReplay's
        // other call site — the decline IS delivered at this point.
        try {
          this.sessions.markReplay(rootId, [placeholder.id]);
        } catch (err) {
          this.log.warn(`thread ${rootId}: failed to queue preset-decline replay — the session will lag the thread`, err);
        }
        return;
      }
      preset = resolution.preset;
    }

    // Model: preset one-off -> thread override -> channel default -> global default.
    const model =
      preset?.model ?? threadState.model ?? this.state.getChannel(channel.id).defaultModel ?? this.cfg.defaultModel;

    // ONE fresh-download budget for the whole turn: build() can run up to three times (initial,
    // resume-error rebuild, read_channel follow-up), and a per-call counter would multiply the
    // ATTACHMENT_MAX_FILES cap by that factor (files already on disk stay free either way).
    const attachmentBudget = { fresh: 0 };

    await this.deliver({
      channelId: channel.id,
      rootId,
      requesterId: post.user_id,
      teamId: channel.team_id,
      model,
      errorLead: "I couldn't finish this",
      useSession: true,
      callParams: preset?.params,
      agentName: preset?.name,
      presetName: preset?.name,
      sink: (message) => this.mm.patchPost(placeholder.id, message),
      build: async (mode, since, workspace) => {
        const useDelta = mode === "delta" && since !== undefined;
        // Thread context. Full mode: capped at THREAD_WINDOW from the thread START (like Claude
        // Tag) — the server bounds the fetch (see mm.getThread). Delta mode: the session already
        // holds everything up to the watermark, so fetch the NEWEST window instead and keep only
        // the posts past it. The triggering post is always kept so we never reply blind.
        // Independent fetches run in parallel.
        const [threadRaw, recentRaw] = await Promise.all([
          this.mm.getThread(rootId, this.cfg.threadWindow, useDelta ? "up" : "down"),
          isFreshRootMention && !useDelta
            ? this.mm.getChannelPosts(channel.id, this.cfg.channelHistoryLimit).catch(() => [] as MmPost[])
            : Promise.resolve([] as MmPost[]),
        ]);
        const threadPosts = await this.filterPosts(threadRaw, [placeholder.id]);
        let windowed: MmPost[];
        if (useDelta) {
          // Delta = human posts the session hasn't seen. The bot's own posts are excluded too:
          // its replies are already the session's assistant turns, and its daemon-authored posts
          // (nudges, waiting blocks) restate durable state the system prompt already carries.
          // EXCEPTION: pendingReplay ids — the bot's own delivered read_channel answers, which the
          // session never recorded (the follow-up call is stateless); force-include them once so
          // the session's history matches what the thread actually saw.
          const replayIds = new Set(since.pendingReplay ?? []);
          windowed = postsAfterWatermark(threadPosts, since).filter((p) => p.user_id !== me.id);
          const replays = threadPosts.filter((p) => replayIds.has(p.id) && !windowed.some((w) => w.id === p.id));
          windowed = [...windowed, ...replays];
        } else {
          windowed = threadPosts.slice(0, this.cfg.threadWindow);
        }
        if (!windowed.some((p) => p.id === post.id)) windowed = [...windowed, post];
        // The prompt promises "oldest first", but the force-included trigger and replayed posts
        // were appended out of band — a queued-behind turn could otherwise present an OLDER post
        // as the latest message and answer the wrong one. Always restore chronological order.
        windowed.sort(byCreateAtAsc);

        const users = await this.usernameMap(windowed);
        // Attachments on the prompt-visible posts land in this thread's directory; the backend
        // gets a Read grant scoped to exactly that dir (claude only — see fetchTurnAttachments).
        const attachments = await this.fetchTurnAttachments(workspace.resolved, rootId, windowed, attachmentBudget);
        const hasAttachments = attachments?.anyReadable === true;
        // A delta turn whose new posts carry no files must still keep the grant when EARLIER
        // turns downloaded files — the session transcript references those paths, and a
        // "what's on page 3?" follow-up needs to re-Read them.
        let attachmentsDir = hasAttachments ? attachments?.dir : undefined;
        if (attachmentsDir === undefined && useDelta && this.attachmentsAllowed(workspace.resolved)) {
          attachmentsDir = existingAttachmentsDir(this.cfg.dataDir, rootId);
        }
        const transcript = formatTranscript(windowed, users, me.id, attachments?.notes);

        // Fresh root mentions get recent channel context for grounding.
        let recentChannelContext: string | undefined;
        if (isFreshRootMention && !useDelta) {
          const ctxPosts = await this.filterPosts(recentRaw, [post.id, placeholder.id]);
          if (ctxPosts.length > 0) {
            const ctxUsers = await this.usernameMap(ctxPosts);
            recentChannelContext = formatTranscript(ctxPosts, ctxUsers, me.id);
          }
        }

        const admin = this.admin.get();
        const system = buildSystemPrompt({
          botUsername: me.username,
          channelName: isDm ? null : channel.name,
          memory: this.memory.list(channel.id),
          routines: this.routines.list(channel.id),
          allowedModels: this.cfg.allowedModels,
          modelAliases: this.cfg.modelAliases,
          globalInstructions: admin.globalInstructions,
          channelInstructions: admin.channelInstructions[channel.id],
          presets: {
            bound: this.presets.list(),
            defaultModel: this.cfg.defaultModel,
            backendSupportsCallParams: this.backend.supportsCallParams,
          },
          ...this.workspacePromptContext(workspace),
          ...this.projectPromptContext(channel.team_id, rootId),
        });
        const prompt = useDelta
          ? buildSessionDeltaPrompt({
              deltaTranscript: transcript,
              botUsername: me.username,
              hasAttachments,
              attachmentsHint: this.backend.attachmentsHint,
            })
          : buildUserPrompt({
              transcript,
              botUsername: me.username,
              recentChannelContext,
              hasAttachments,
              attachmentsHint: this.backend.attachmentsHint,
            });
        return {
          system,
          prompt,
          attachmentsDir,
          watermark: watermarkOf(windowed),
        };
      },
    });
  }

  /**
   * True when this turn may carry attachments. The workspace restriction applies only to a
   * backend that delivers them via a scoped Read GRANT (claude — Backend.attachmentsViaReadGrant):
   * there, a workspace-bound channel must already have Read inside the operator-granted tool set,
   * or the attachments feature would add a tool the workspace ceiling never approved (and the
   * bound repo's own project settings, loaded via `--setting-sources project`, could widen its
   * scope beyond the attachments dir). Fail closed: such channels keep filename-only labels;
   * buildClaudeArgv enforces the same rule as defense-in-depth. A backend that PUSHES files into
   * the message instead (opencode `-f`) grants no tool, so its workspace channels keep
   * attachments regardless of the tool set — gating them on Read there silently dropped every
   * upload in e.g. a [Write,Bash] channel.
   *
   * Judged against deliver()'s OWN resolved-workspace snapshot (passed into build), never a fresh
   * disk read: re-resolving here raced concurrent workspace_set/clear writes, letting the
   * transcript promise readable files while the backend argv dropped the Read grant.
   */
  private attachmentsAllowed(workspace: WorkspaceInvocation | undefined): boolean {
    if (!this.cfg.attachmentsEnabled || !this.backend.supportsAttachments) return false;
    if (workspace === undefined) return true;
    return this.backend.attachmentsViaReadGrant === false || workspaceGrantsTool(workspace, "Read");
  }

  /**
   * Download this turn's attachments into DATA_DIR/attachments/<thread>/ (respond() only —
   * intro/routine histories keep filename-only labels). Per-file caps/failures surface as
   * explicit transcript notes (attachments.ts); only an unexpected infrastructure failure is
   * caught here, logged, and degrades the labels to filename-only rather than failing the turn.
   * `budget` is the turn-wide fresh-download counter (see respond()'s attachmentBudget).
   */
  private async fetchTurnAttachments(
    workspace: WorkspaceInvocation | undefined,
    threadKey: string,
    posts: MmPost[],
    budget: { fresh: number },
  ): Promise<AttachmentsResult | undefined> {
    if (!this.attachmentsAllowed(workspace)) return undefined;
    try {
      return await fetchAttachments({
        mm: this.mm,
        dataDir: this.cfg.dataDir,
        threadKey,
        posts,
        maxBytes: this.cfg.attachmentMaxBytes,
        maxFiles: this.cfg.attachmentMaxFiles,
        budget,
      });
    } catch (err) {
      this.log.warn(`attachment fetch failed for thread ${threadKey}`, err);
      return undefined;
    }
  }

  private async handleUserAdded(data: Record<string, unknown>, broadcast: Record<string, unknown>): Promise<void> {
    const me = this.me;
    if (me === null || data.user_id !== me.id) return;
    const channelId = broadcast.channel_id;
    if (typeof channelId !== "string" || channelId === "") return;

    const channel = await this.mm.getChannel(channelId);
    if (channel.type === "D") return; // no intros in DMs

    // Admin channel policy (F-admin): post the SAME notice instead of the
    // normal intro when disallowed, never both.
    if (!this.isChannelAllowed(channel)) {
      await this.notifyDisallowed(channelId);
      return;
    }

    const channelState = this.state.getChannel(channelId);
    // Skip when already introduced or the channel already has memory (re-adds
    // to a known channel stay silent — matches Claude Tag).
    if (channelState.introPosted || this.memory.list(channelId).length > 0) return;

    const model = channelState.defaultModel ?? this.cfg.defaultModel;
    await this.track(
      this.queue.run(channelId, async () => {
        const ok = await this.deliver({
          channelId,
          rootId: "",
          requesterId: "",
          teamId: channel.team_id,
          model,
          errorLead: "I couldn't put together an intro",
          sink: (message) => this.mm.createPost({ channel_id: channelId, message }),
          build: async (_mode, _since, workspace) => {
            const recent = await this.mm
              .getChannelPosts(channelId, this.cfg.channelHistoryLimit)
              .catch(() => [] as MmPost[]);
            const history = await this.filterPosts(recent, []);
            const users = await this.usernameMap(history);
            const transcript = formatTranscript(history, users, me.id);
            const admin = this.admin.get();
            const system = buildSystemPrompt({
              botUsername: me.username,
              channelName: channel.name,
              memory: [],
              routines: this.routines.list(channelId),
              allowedModels: this.cfg.allowedModels,
              modelAliases: this.cfg.modelAliases,
              globalInstructions: admin.globalInstructions,
              channelInstructions: admin.channelInstructions[channelId],
              ...this.workspacePromptContext(workspace),
              ...this.projectPromptContext(channel.team_id, ""),
            });
            const prompt =
              `You were just added to channel #${channel.name}. Recent channel history:\n` +
              (transcript !== "" ? transcript : "(no visible history yet)") +
              `\n\nIntroduce yourself to the channel in a few sentences and suggest 2-3 concrete tasks you could ` +
              `take on for this team, grounded in the history above (be specific, not generic). Return JSON per the schema.`;
            return { system, prompt };
          },
        });
        if (ok) this.state.setChannelIntroPosted(channelId);
      }),
      `intro channel=${channelId}`,
    );
  }

  /** Run a scheduled routine: backend call + post result to the channel with footer. */
  async runRoutine(routine: Routine): Promise<void> {
    const me = this.me;
    if (me === null) return;

    const channel = await this.mm.getChannel(routine.channelId).catch((err) => {
      this.log.warn(`routine "${routine.name}": could not resolve channel ${routine.channelId}, skipping`, err);
      return null;
    });
    if (channel === null) return;

    // Admin channel policy (F-admin): a routine created while its channel was
    // allowed must not keep firing after the operator later denies/tightens
    // access — same defense-in-depth as handleReconnect (line ~528). Skip
    // silently: routines are automated, unlike a live trigger there's no
    // human post to reply to, and repeating the notice every tick would spam.
    // Fetched once and reused below (no queue hop separates the two uses).
    const admin = this.admin.get();
    if (!this.isChannelAllowed(channel, admin)) {
      this.log.info(`routine "${routine.name}": channel ${routine.channelId} no longer allowed, skipping`);
      return;
    }

    const model = this.state.getChannel(routine.channelId).defaultModel ?? this.cfg.defaultModel;
    await this.track(
      this.deliver({
        channelId: routine.channelId,
        rootId: "",
        requesterId: "",
        teamId: channel.team_id,
        model,
        prefix: `⏰ **${routine.name}**\n\n`,
        errorLead: `Routine "${routine.name}" failed`,
        sink: (message) => this.mm.createPost({ channel_id: routine.channelId, message }),
        build: async (_mode, _since, workspace) => {
          const system = buildSystemPrompt({
            botUsername: me.username,
            channelName: channel.type === "D" ? null : channel.name,
            memory: this.memory.list(routine.channelId),
            routines: this.routines.list(routine.channelId),
            allowedModels: this.cfg.allowedModels,
            modelAliases: this.cfg.modelAliases,
            globalInstructions: admin.globalInstructions,
            channelInstructions: admin.channelInstructions[routine.channelId],
            ...this.workspacePromptContext(workspace),
            ...this.projectPromptContext(channel.team_id, ""),
          });
          const prompt =
            `Scheduled routine "${routine.name}" (cron: ${routine.schedule}) just fired in this channel. ` +
            `Its instruction:\n${routine.instruction}\n\nCarry out the instruction now; "reply" is the message ` +
            `posted to the channel. Return JSON per the schema.`;
          return { system, prompt };
        },
      }).then(() => undefined),
      `routine "${routine.name}"`,
    );
  }

  /**
   * Nudge sweep for stale pending stakeholder questions: a deterministic daemon
   * post (no backend call — nothing here is model-generated) in the question's
   * thread, at most ONCE per question, after cfg.nudgeAfterMinutes (0 = off).
   * Ticked from index.ts every minute; failures are logged and the question is
   * still marked nudged — one attempt, never reminder spam.
   */
  async sweepQuestionNudges(now = Date.now()): Promise<void> {
    // Kept name for the index.ts minute tick — now sweeps BOTH stale stakeholder questions and stale
    // task close-confirmations. Each is track()'d so drain() waits for an in-flight sweep on shutdown
    // (otherwise a restart between the atomic claim and the post would silently consume the single
    // lifetime reminder). The close sweep also runs when nudges are OFF — it still disarms expired
    // proposals — so it is never gated on nudgeAfterMinutes here.
    await this.track(this.runNudgeSweep(now), "question nudge sweep");
    await this.track(this.runCloseSweep(now), "close-confirmation sweep");
  }

  private async runNudgeSweep(now: number): Promise<void> {
    if (this.cfg.nudgeAfterMinutes <= 0) return;
    const due = this.project.needingNudge(now - this.cfg.nudgeAfterMinutes * 60_000);
    for (const q of due) {
      // CLAIM before posting: the 60s tick is fire-and-forget, so a slow post could let the next
      // tick's sweep pick up the same still-unclaimed question — the atomic claim (only the first
      // wins) keeps the guarantee of at most one reminder per question, even across two sweeps.
      if (!this.project.claimNudge(q.id)) continue;
      try {
        const channel = await this.mm.getChannel(q.channelId);
        // Same defense-in-depth as runRoutine: policy may have been tightened since the ask.
        if (!isPolicyExemptChannel(channel) && !this.isChannelAllowed(channel)) {
          this.log.info(`nudge for question ${q.id}: channel ${q.channelId} no longer allowed, skipping`);
          continue;
        }
        const reachable = this.reachableHolders(q);
        const message =
          reachable.length === 0
            ? `⏳ Still waiting on a **${q.role}** answer for: "${q.question}" — but no channel-member holds that role anymore. ` +
              `An admin can re-assign it, or @${q.askedByUsername} can say "proceed anyway".`
            : `⏳ ${reachable.map((u) => `@${u}`).join(" ")} — still waiting on your **${q.role}** answer for: ` +
              `"${q.question}" (asked for @${q.askedByUsername}). Reply in this thread, or @${q.askedByUsername} can say "proceed anyway".`;
        await this.mm.createPost({ channel_id: q.channelId, root_id: q.rootId, message });
      } catch (err) {
        this.log.error(`nudge failed for question ${q.id}`, err);
      }
    }
  }

  /**
   * Sweep armed task close-confirmations: DISARM any proposal the owner never answered after the
   * disarm TTL (clears close_pending_at — NEVER auto-closes, so an ignored proposal can't keep a
   * quiet thread wake-y forever), and post ONE reminder to the owner after the nudge window (atomic
   * claim, same discipline as question nudges). Disarm runs regardless of nudgeAfterMinutes; the
   * reminder only when nudges are on. No backend call — everything here is daemon-authored.
   */
  private async runCloseSweep(now: number): Promise<void> {
    const armed = this.project.closePendingTasks();
    if (armed.length === 0) return;
    const nudgesOn = this.cfg.nudgeAfterMinutes > 0;
    const nudgeCutoff = now - this.cfg.nudgeAfterMinutes * 60_000;
    for (const t of armed) {
      const armedAt = t.closePendingAt ?? now;
      if (now - armedAt >= CLOSE_CONFIRM_DISARM_MS) {
        this.project.clearClosePending(t.teamId, t.id);
        this.log.info(`task ${t.id}: close proposal expired unanswered — disarmed`);
        continue;
      }
      if (!nudgesOn || t.closeNudgedAt !== undefined || armedAt > nudgeCutoff) continue;
      // CLAIM before posting (atomic; only the first of two overlapping sweeps wins) — one reminder.
      if (!this.project.claimCloseNudge(t.id)) continue;
      try {
        const channel = await this.mm.getChannel(t.channelId);
        if (!isPolicyExemptChannel(channel) && !this.isChannelAllowed(channel)) {
          this.log.info(`close nudge for task ${t.id}: channel ${t.channelId} no longer allowed, skipping`);
          continue;
        }
        const title = defangGroupMentions(t.title);
        const owner = t.createdByUsername || t.createdBy;
        const message =
          `⏳ @${owner} — **${title}** still looks done. Reply \`${CLOSE_CONFIRM_TOKEN}\` to close it, or ` +
          `\`${CLOSE_DISMISS_TOKEN}\` to keep it open. _[${t.id}]_`;
        await this.mm.createPost({ channel_id: t.channelId, root_id: t.rootId, message });
      } catch (err) {
        this.log.error(`close-confirmation nudge failed for task ${t.id}`, err);
      }
    }
  }

  /**
   * Reconnect catch-up (F7): after a WS drop, check the most recently active
   * joined threads for qualifying human posts newer than the last event we
   * saw, and respond once per such thread (triggered by the newest one).
   * Remaining gap: fresh mentions in threads we had NOT joined before the
   * outage are lost (no event, no thread-state entry to check).
   */
  async handleReconnect(): Promise<void> {
    const me = this.me;
    if (me === null || this.lastEventAt === 0) return;
    const since = this.lastEventAt;
    const rootIds = this.state.recentJoinedThreads(CATCHUP_THREADS);
    if (rootIds.length === 0) return;
    this.log.info(
      `ws reconnected — checking ${rootIds.length} recent thread(s) for posts missed since ${new Date(since).toISOString()}`,
    );
    await Promise.allSettled(
      rootIds.map(async (rootId) => {
        try {
          const newest = await this.mm.getThread(rootId, this.cfg.threadWindow, "up");
          const channelId = newest[0]?.channel_id;
          if (channelId === undefined) return;
          const channel = await this.mm.getChannel(channelId);
          const isDm = channel.type === "D";
          // Defense in depth: policy may have been tightened after this
          // thread was joined; skip silently (no repeat notice — one was
          // already posted, or will be, on the next live trigger).
          if (!isDm && !this.isChannelAllowed(channel)) return;
          const quiet = this.state.getChannel(channelId).quiet;
          // Loop-invariant across the per-post scan (one thread) — hoist the queries out, like quiet.
          const hasPending = this.project.hasPendingForThread(rootId);
          const hasClosePending = this.project.hasClosePendingForThread(rootId);

          let trigger: MmPost | undefined;
          for (const p of newest) {
            if (p.create_at <= since || p.user_id === me.id) continue;
            if (await this.isIgnorablePost(p)) continue;
            // recentJoinedThreads only yields joined threads, so joined = true here.
            const triggers = this.wouldTrigger({
              isDm,
              mentioned: hasMention(p.message ?? "", me.username),
              joined: true,
              quiet,
              hasPending,
              hasClosePending,
            });
            if (triggers) trigger = p; // posts are oldest-first; keep the newest
          }
          if (trigger === undefined) return;

          if (trigger.create_at > this.lastEventAt) this.lastEventAt = trigger.create_at;
          this.state.setThreadJoined(rootId);
          const post = trigger;
          await this.track(
            this.queue.run(rootId, () => this.respond(post, rootId, channel, this.state.getThread(rootId), false)),
            `catch-up thread=${rootId}`,
          );
        } catch (err) {
          this.log.warn(`catch-up failed for thread ${rootId}`, err);
        }
      }),
    );
  }
}
