// Op validation + enactment — the trusted side of the model-emits-intent /
// daemon-enacts split. Every op is validated (model allowlist + aliases, cron
// syntax, routine name rules) before touching memory/state/routines. Rejected
// ops produce warning strings the caller appends to the reply.
//
// workspace_set/workspace_clear/read_channel are a scoped, deliberate exception to "the model
// never configures anything trusted": they ARE ops (chat-settable), but every enactment re-fetches
// ground truth over the network (the requester's live Mattermost role; the target channel's real
// membership/policy) rather than trusting anything the model's JSON claims. See docs/DESIGN.md.

import type { Op } from "./prompt.ts";
import type { MemoryStore } from "./memory.ts";
import type { StateStore } from "./state.ts";
import { RoutineStore, parseCron } from "./routines.ts";
import { errMessage } from "./log.ts";
import type { OpsMattermostClient } from "./mattermost.ts";
import { isSystemAdmin } from "./mattermost.ts";
import type { AdminStore } from "./admin.ts";
import { resolveChannelAllowed } from "./admin.ts";
import type { WorkspaceStore, WorkspaceCeiling } from "./workspace.ts";
import { validateWorkspaceRequest, resolveWorkspace } from "./workspace.ts";
import type { ProjectStore } from "./project.ts";
import {
  normalizeRole,
  collapseStakeholderText,
  defangGroupMentions,
  isTaskStatus,
  isTerminalStatus,
  TASK_STATUSES,
  MAX_PENDING_PER_THREAD,
  MAX_PENDING_PER_ROLE_IN_THREAD,
  MAX_ACTIVE_TASKS,
  MAX_ROLE_DESCRIPTION_CHARS,
} from "./project.ts";
import type { CallParams, PresetStore, StoredPreset } from "./presets.ts";
import {
  MAX_PRESETS,
  MAX_PRESET_DESCRIPTION_CHARS,
  RESERVED_PRESET_NAMES,
  describeCallParams,
  hasAnyParam,
  normalizePresetName,
  validateCallParams,
} from "./presets.ts";

/** Resolve a model name or alias to an allowed model id, or null if not allowed. */
export function resolveModel(
  nameOrAlias: string,
  allowedModels: string[],
  aliases: Record<string, string>,
): string | null {
  const trimmed = nameOrAlias.trim();
  const exact = allowedModels.find((m) => m.toLowerCase() === trimmed.toLowerCase());
  if (exact !== undefined) return exact;
  const viaAlias = aliases[trimmed.toLowerCase()];
  if (viaAlias !== undefined && allowedModels.includes(viaAlias)) return viaAlias;
  return null;
}

export interface OpContext {
  channelId: string;
  /** Thread root id; "" when there is no thread context (e.g. routine runs). */
  rootId: string;
  /** The channel's team id — the project key for the stakeholder layer; "" for DMs/group
   * messages, where every project/stakeholder op declines explicitly. */
  teamId: string;
  memory: MemoryStore;
  state: StateStore;
  routines: RoutineStore;
  allowedModels: string[];
  modelAliases: Record<string, string>;
  /** The triggering post's real author id — ground truth from the Mattermost event, never
   * anything the model's JSON claims. Enactment re-fetches this user's live roles for
   * workspace_set/workspace_clear via getUserFresh (cache-bypassing), never trusted from a
   * prior turn — a role change must take effect without a daemon restart. */
  requesterId: string;
  mm: OpsMattermostClient;
  /** For read_channel's target-channel policy check; admin.json itself stays untouchable by any op. */
  admin: AdminStore;
  workspace: WorkspaceStore;
  workspaceCeiling: WorkspaceCeiling;
  /** Whether the active backend can run workspace calls at all. When false, workspace_set is
   * rejected so a channel is never bound to a backend that declines every turn. */
  backendSupportsWorkspaces: boolean;
  /** Backend-specific grant preflight (Backend.validateWorkspaceGrant, bound by bot.ts); undefined
   * when the backend runs every ceiling-valid grant (claude). Rejecting an unrunnable grant HERE —
   * before it is persisted — closes the SET-TIME wedge: once bound, an undeclinable grant throws on
   * every turn including the workspace_clear needed to undo it. (Post-bind drift — a later ceiling
   * change or deleted repo — can still wedge; that residual is CLI-recoverable, see
   * Backend.validateWorkspaceGrant.) */
  validateWorkspaceGrant?: (request: {
    cwd: string;
    tools: string[];
    mcpServerNames: string[];
    skills?: string[];
  }) => Promise<{ ok: true; warning?: string } | { ok: false; reason: string }>;
  project: ProjectStore;
  /** Named model presets (presets.ts) — preset_set/preset_remove write here, admin-gated. */
  presets: PresetStore;
  /** Whether the active backend honors CallParams; false rejects a params-carrying preset_set
   * up front so the store never holds params no call could use. */
  backendSupportsCallParams: boolean;
  /** The bot's own username — a preset may not shadow it (a leading @bot mention must keep
   * meaning "address the bot", never "invoke a preset"). */
  botUsername: string;
}

/**
 * Display-only username for the requester; ids stay the authorization ground truth.
 * A failed lookup THROWS (surfacing as an explicit rejected-op warning via enactOps'
 * per-op catch) rather than silently persisting a placeholder name into durable
 * attribution records — "explicit errors, never silence".
 */
async function requesterUsername(ctx: OpContext): Promise<string> {
  if (ctx.requesterId === "") return "";
  const user = await ctx.mm.getUser(ctx.requesterId);
  return user.username;
}

// collapseStakeholderText / defangGroupMentions moved to project.ts — the admin CLI's set-role
// applies the SAME neutralization to role descriptions, so the helpers live with the store both
// writers share.

export interface OpOutcome {
  op: string;
  ok: boolean;
  detail: string;
  /** Structured payload beyond the display string — currently only read_channel's resolved target. */
  data?: unknown;
  /** A non-blocking caution on a SUCCESSFUL op (e.g. workspace_set's relative-remote footgun).
   * Rendered by opWarnings into the posted reply — detail alone is log-only for ok outcomes,
   * so a warning buried there would never reach the channel. */
  warning?: string;
}

async function enactOne(op: Op, ctx: OpContext): Promise<OpOutcome> {
  switch (op.op) {
    case "memory_add": {
      if (typeof op.text !== "string" || op.text.trim() === "") {
        return { op: op.op, ok: false, detail: "memory text must be a non-empty string" };
      }
      const entry = ctx.memory.add(ctx.channelId, op.text.trim());
      return { op: op.op, ok: true, detail: `saved memory [${entry.id}]` };
    }
    case "memory_remove": {
      if (typeof op.id !== "string" || op.id.trim() === "") {
        return { op: op.op, ok: false, detail: "memory id must be a non-empty string" };
      }
      const removed = ctx.memory.remove(ctx.channelId, op.id.trim());
      return removed
        ? { op: op.op, ok: true, detail: `removed memory [${op.id.trim()}]` }
        : { op: op.op, ok: false, detail: `no memory entry with id "${op.id.trim()}" in this channel` };
    }
    case "set_thread_model": {
      if (ctx.rootId === "") return { op: op.op, ok: false, detail: "no thread context to set a model on" };
      const model = typeof op.model === "string" ? resolveModel(op.model, ctx.allowedModels, ctx.modelAliases) : null;
      if (model === null) {
        return {
          op: op.op,
          ok: false,
          detail: `model "${String(op.model)}" is not on the allowlist (${ctx.allowedModels.join(", ")})`,
        };
      }
      ctx.state.setThreadModel(ctx.rootId, model);
      return { op: op.op, ok: true, detail: `thread model set to ${model}` };
    }
    case "set_channel_default_model": {
      const model = typeof op.model === "string" ? resolveModel(op.model, ctx.allowedModels, ctx.modelAliases) : null;
      if (model === null) {
        return {
          op: op.op,
          ok: false,
          detail: `model "${String(op.model)}" is not on the allowlist (${ctx.allowedModels.join(", ")})`,
        };
      }
      ctx.state.setChannelDefaultModel(ctx.channelId, model);
      return { op: op.op, ok: true, detail: `channel default model set to ${model}` };
    }
    case "preset_set":
    case "preset_remove": {
      if (typeof op.name !== "string" || op.name.trim() === "") {
        return { op: op.op, ok: false, detail: "preset name must be a non-empty string" };
      }
      const name = normalizePresetName(op.name);
      if (name === null) {
        return {
          op: op.op,
          ok: false,
          detail: `"${op.name}" is not a valid preset name (1-32 chars: lowercase letters/digits/_/-, starting with a letter or digit)`,
        };
      }
      // Reserved names can never be bound, so there is nothing legitimate to remove either.
      if (RESERVED_PRESET_NAMES.includes(name)) {
        return { op: op.op, ok: false, detail: `"${name}" is a reserved preset name (${RESERVED_PRESET_NAMES.join(", ")})` };
      }
      // Same live admin gate as workspace_set/role_set: the REAL requester's fresh roles, never
      // model JSON; requesterId "" (routines/intros) fails closed.
      const requester = await ctx.mm.getUserFresh(ctx.requesterId).catch(() => null);
      if (requester === null || !isSystemAdmin(requester)) {
        return { op: op.op, ok: false, detail: "only a Mattermost system admin can manage model presets" };
      }
      if (op.op === "preset_remove") {
        const removed = ctx.presets.remove(name);
        return removed
          ? { op: op.op, ok: true, detail: `removed preset "@${name}"` }
          : { op: op.op, ok: false, detail: `no preset named "@${name}"` };
      }
      // A preset shadowing the bot's own username would make a leading @bot mention ambiguous
      // (address the bot vs invoke a preset) — findPresetReference excludes it defensively, but
      // reject the binding here so the registry never holds a dead name.
      if (name === ctx.botUsername.toLowerCase()) {
        return { op: op.op, ok: false, detail: `"@${name}" is the bot's own name — choose a different preset name` };
      }
      if (op.model !== undefined && typeof op.model !== "string") {
        return { op: op.op, ok: false, detail: "model must be a string when present" };
      }
      if (op.description !== undefined && typeof op.description !== "string") {
        return { op: op.op, ok: false, detail: "description must be a string when present" };
      }
      // Store the RESOLVED allowlist id, never the raw alias — the row is re-checked against the
      // live allowlist on every use, and a stored alias would silently re-resolve differently.
      let model: string | undefined;
      if (op.model !== undefined) {
        const resolved = resolveModel(op.model, ctx.allowedModels, ctx.modelAliases);
        if (resolved === null) {
          return {
            op: op.op,
            ok: false,
            detail: `model "${op.model}" is not on the allowlist (${ctx.allowedModels.join(", ")})`,
          };
        }
        model = resolved;
      }
      let params: CallParams | undefined;
      if (op.params !== undefined) {
        const validated = validateCallParams(op.params);
        if (!validated.ok) {
          return { op: op.op, ok: false, detail: `invalid params: ${validated.reason}` };
        }
        if (hasAnyParam(validated.params)) {
          if (!ctx.backendSupportsCallParams) {
            return {
              op: op.op,
              ok: false,
              detail: "the active backend does not support call params — bind a model-only preset instead",
            };
          }
          params = validated.params;
        }
      }
      // Same neutralization as role descriptions: this text renders into every system prompt and
      // the CLI listing — collapse whitespace, cap the length, defang @channel/@all/@here.
      const collapsedDesc = collapseStakeholderText(op.description ?? "");
      if (collapsedDesc.length > MAX_PRESET_DESCRIPTION_CHARS) {
        return { op: op.op, ok: false, detail: `preset description must be at most ${MAX_PRESET_DESCRIPTION_CHARS} characters` };
      }
      const description = defangGroupMentions(collapsedDesc);
      const existing = ctx.presets.get(name);
      // Cap total presets (updates exempt): every row renders into every prompt, and the registry
      // is durable chat-writable state — the same injection-bounding posture as MAX_ACTIVE_TASKS.
      if (existing === undefined && ctx.presets.count() >= MAX_PRESETS) {
        return { op: op.op, ok: false, detail: `at most ${MAX_PRESETS} presets can be bound — remove one first` };
      }
      // UPDATE = MERGE: every omitted field keeps the stored value (role_set posture). A partial
      // update ("point @grok-hard at the new model") must never silently drop the params or model
      // it didn't mention — the adversarial review caught the earlier replace semantics losing
      // durable state. The substance rule runs on the MERGED row, so a description-only update of
      // an existing preset is fine while an empty NEW preset still rejects.
      const row: StoredPreset = {
        ...(model !== undefined ? { model } : existing?.model !== undefined ? { model: existing.model } : {}),
        ...(params !== undefined ? { params } : existing?.params !== undefined ? { params: existing.params } : {}),
        ...(description !== "" ? { description } : existing?.description !== undefined ? { description: existing.description } : {}),
      };
      if (row.model === undefined && !hasAnyParam(row.params)) {
        return { op: op.op, ok: false, detail: "a preset needs a model and/or params — neither was given" };
      }
      // Advisory only, never authorization: a preset named like a real user makes a leading
      // "@name" invoke the preset instead of reading as a mention — the binding admin should
      // know, but a transient lookup failure must not block the bind.
      const collidingUser = await ctx.mm.getUserByUsername(name).catch(() => undefined);
      ctx.presets.set(name, row);
      const modelNote = row.model !== undefined ? `; model: ${row.model}` : "";
      const paramsNote = hasAnyParam(row.params) ? `; params: ${describeCallParams(row.params)}` : "";
      return {
        op: op.op,
        ok: true,
        detail: `preset "@${name}" ${existing !== undefined ? "updated" : "bound"}${modelNote}${paramsNote} — start a message with @${name} to use it once`,
        ...(collidingUser !== undefined
          ? { warning: `"@${name}" is also a Mattermost username — a message STARTING with @${name} will invoke the preset, not address that user` }
          : {}),
      };
    }
    case "routine_create": {
      if (typeof op.name !== "string" || op.name.trim() === "") {
        return { op: op.op, ok: false, detail: "routine name must be a non-empty string" };
      }
      if (typeof op.instruction !== "string" || op.instruction.trim() === "") {
        return { op: op.op, ok: false, detail: "routine instruction must be a non-empty string" };
      }
      if (typeof op.schedule !== "string") {
        return { op: op.op, ok: false, detail: "routine schedule must be a cron string" };
      }
      try {
        parseCron(op.schedule);
      } catch (err) {
        return { op: op.op, ok: false, detail: `invalid cron schedule: ${errMessage(err)}` };
      }
      if (ctx.routines.findByName(ctx.channelId, op.name) !== undefined) {
        return { op: op.op, ok: false, detail: `a routine named "${op.name.trim()}" already exists in this channel` };
      }
      const routine = ctx.routines.create({
        name: op.name,
        channelId: ctx.channelId,
        schedule: op.schedule,
        instruction: op.instruction,
      });
      return { op: op.op, ok: true, detail: `created routine "${routine.name}" (${routine.schedule})` };
    }
    case "routine_set_enabled": {
      if (typeof op.name !== "string" || typeof op.enabled !== "boolean") {
        return { op: op.op, ok: false, detail: "requires a routine name and a boolean enabled flag" };
      }
      const routine = ctx.routines.findByName(ctx.channelId, op.name);
      if (routine === undefined) {
        return { op: op.op, ok: false, detail: `no routine named "${op.name}" in this channel` };
      }
      ctx.routines.setEnabled(routine.id, op.enabled);
      return { op: op.op, ok: true, detail: `routine "${routine.name}" ${op.enabled ? "enabled" : "disabled"}` };
    }
    case "routine_delete": {
      if (typeof op.name !== "string") {
        return { op: op.op, ok: false, detail: "requires a routine name" };
      }
      const routine = ctx.routines.findByName(ctx.channelId, op.name);
      if (routine === undefined) {
        return { op: op.op, ok: false, detail: `no routine named "${op.name}" in this channel` };
      }
      ctx.routines.delete(routine.id);
      return { op: op.op, ok: true, detail: `deleted routine "${routine.name}"` };
    }
    case "quiet_mode": {
      if (typeof op.enabled !== "boolean") {
        return { op: op.op, ok: false, detail: "requires a boolean enabled flag" };
      }
      ctx.state.setChannelQuiet(ctx.channelId, op.enabled);
      return { op: op.op, ok: true, detail: `quiet mode ${op.enabled ? "enabled" : "disabled"}` };
    }
    case "workspace_set": {
      if (typeof op.rootName !== "string" || op.rootName.trim() === "") {
        return { op: op.op, ok: false, detail: "rootName must be a non-empty string" };
      }
      // Reject up front on a backend that can't run workspaces AT ALL: binding would make every
      // later turn in this channel decline at the backend — including the workspace_clear op needed
      // to undo it (the backend throws before ops enact), wedging the channel until CLI intervention.
      if (!ctx.backendSupportsWorkspaces) {
        return {
          op: op.op,
          ok: false,
          detail: "the active backend does not support workspaces — switch BACKEND to claude to use coding workspaces",
        };
      }
      const requester = await ctx.mm.getUserFresh(ctx.requesterId).catch(() => null);
      if (requester === null || !isSystemAdmin(requester)) {
        return { op: op.op, ok: false, detail: "only a Mattermost system admin can configure a channel workspace" };
      }
      const tools = Array.isArray(op.tools) ? op.tools.filter((t): t is string => typeof t === "string") : [];
      const mcpServers = Array.isArray(op.mcpServers)
        ? op.mcpServers.filter((m): m is string => typeof m === "string")
        : [];
      // skills is an OPTIONAL allowlist: undefined (omitted) = no per-channel allowlist, so
      // resolveWorkspace defaults to the operator ceiling (all project skills only when that ceiling
      // is "*"); an array (even empty) = an explicit allowlist. Preserve that distinction.
      const skills = Array.isArray(op.skills)
        ? op.skills.filter((s): s is string => typeof s === "string")
        : undefined;
      const rootName = op.rootName.trim();
      const validated = validateWorkspaceRequest({ rootName, tools, mcpServers, skills }, ctx.workspaceCeiling);
      if (!validated.ok) {
        return { op: op.op, ok: false, detail: validated.reason };
      }
      // The ceiling said the OPERATOR allows this grant; the backend must also confirm it can RUN
      // it (opencode declines scoped patterns / MCP / an unlisted-skills Skill grant / a
      // non-toplevel root at call time — persisting such a grant would fail every later turn in
      // this channel, including the workspace_clear needed to undo it). Feed the preflight the
      // RESOLVED grant (ceiling-defaulted skills, catalog-filtered MCP) — exactly what the backend
      // sees at call time — so a runnable shape (e.g. Skill with omitted skills under a non-"*"
      // ceiling, which resolveWorkspace fills from the ceiling) isn't falsely rejected on a
      // raw-vs-resolved mismatch.
      let grantWarning: string | undefined;
      if (ctx.validateWorkspaceGrant !== undefined) {
        const resolved = resolveWorkspace({ rootName, tools, mcpServers, skills }, ctx.workspaceCeiling);
        // resolveWorkspace re-validates against the same ceiling that just passed, so this is
        // defined; the fallback keeps the raw shape rather than silently skipping the preflight.
        const runnable = await ctx.validateWorkspaceGrant(
          resolved !== undefined
            ? { cwd: resolved.cwd, tools: resolved.tools, mcpServerNames: resolved.mcpServerNames, skills: resolved.skills }
            : { cwd: validated.cwd, tools, mcpServerNames: mcpServers, skills },
        );
        if (!runnable.ok) {
          return { op: op.op, ok: false, detail: `the active backend cannot run this grant: ${runnable.reason}` };
        }
        // A runnable grant may still carry an operational footgun (e.g. relative remote URLs on
        // opencode). Carried as OpOutcome.warning — opWarnings renders it into the POSTED reply;
        // appended to detail it would be log-only and the binding admin would never see it.
        grantWarning = runnable.warning;
      }
      ctx.workspace.set(ctx.channelId, { rootName, tools, mcpServers, skills });
      const skillsNote = skills !== undefined ? `; skills: ${skills.join(", ") || "none"}` : "";
      return {
        op: op.op,
        ok: true,
        detail: `workspace bound to "${rootName}" (tools: ${tools.join(", ") || "none"}; mcp: ${mcpServers.join(", ") || "none"}${skillsNote})`,
        ...(grantWarning !== undefined ? { warning: grantWarning } : {}),
      };
    }
    case "workspace_clear": {
      const requester = await ctx.mm.getUserFresh(ctx.requesterId).catch(() => null);
      if (requester === null || !isSystemAdmin(requester)) {
        return { op: op.op, ok: false, detail: "only a Mattermost system admin can clear a channel workspace" };
      }
      ctx.workspace.clear(ctx.channelId);
      return { op: op.op, ok: true, detail: "workspace cleared" };
    }
    case "read_channel": {
      if (typeof op.channel !== "string" || op.channel.trim() === "") {
        return { op: op.op, ok: false, detail: "channel must be a non-empty string" };
      }
      const requested = op.channel.trim();
      const target = await ctx.mm.getChannelByNameOrId(requested);
      if (target === undefined) {
        return { op: op.op, ok: false, detail: `not a member of any channel named "${requested}"` };
      }
      // The bot's own membership is NOT sufficient authorization: without this check, anyone who
      // can address the bot in one open channel could read the transcript of any other channel
      // the bot also happens to be in — including a private one they were never added to
      // themselves (a confused-deputy leak). requesterId is "" for routine/intro deliveries (no
      // live human to check), which correctly fails this too.
      const requesterIsMember = await ctx.mm.isChannelMember(target.id, ctx.requesterId);
      if (!requesterIsMember) {
        return { op: op.op, ok: false, detail: `you must be a member of "${requested}" yourself for me to read it` };
      }
      const adminCfg = ctx.admin.get();
      const allowed = resolveChannelAllowed({
        policy: adminCfg.channelPolicy,
        isDm: false,
        channelId: target.id,
        teamId: target.team_id,
        allowedChannels: adminCfg.allowedChannels,
        allowedTeams: adminCfg.allowedTeams,
      });
      if (!allowed) {
        return { op: op.op, ok: false, detail: `channel "${requested}" is not enabled under the current admin policy` };
      }
      return {
        op: op.op,
        ok: true,
        detail: `fetching #${target.display_name}`,
        data: { channelId: target.id, channelName: target.display_name },
      };
    }
    case "role_set":
    case "role_remove": {
      if (typeof op.username !== "string" || op.username.trim() === "") {
        return { op: op.op, ok: false, detail: "username must be a non-empty string" };
      }
      if (typeof op.role !== "string") {
        return { op: op.op, ok: false, detail: "role must be a string" };
      }
      const role = normalizeRole(op.role);
      if (role === null) {
        return { op: op.op, ok: false, detail: `"${op.role}" is not a valid role name (1-32 chars: letters/digits/spaces/_/-)` };
      }
      if (ctx.teamId === "") {
        return { op: op.op, ok: false, detail: "stakeholder roles live on a team — not available in DMs/group messages" };
      }
      // Same live admin gate as workspace_set: the REAL requester's fresh roles, never model JSON.
      const requester = await ctx.mm.getUserFresh(ctx.requesterId).catch(() => null);
      if (requester === null || !isSystemAdmin(requester)) {
        return { op: op.op, ok: false, detail: "only a Mattermost system admin can manage stakeholder roles" };
      }
      // Lowercase to match Mattermost's own username normalization (the CLI does the same via
      // mmUsername) — a mixed-case "@Alice" would otherwise miss the lowercase-stored "alice". No
      // `.catch`: getUserByUsername returns undefined ONLY for a 404 and propagates every other
      // error, so a transient outage surfaces as an explicit rejected-op warning (via enactOps'
      // per-op catch) instead of the false claim that the user doesn't exist.
      const username = op.username.trim().replace(/^@/, "").toLowerCase();
      const target = await ctx.mm.getUserByUsername(username);
      if (target === undefined) {
        return { op: op.op, ok: false, detail: `no Mattermost user named "@${username}"` };
      }
      if (op.op === "role_set") {
        if (target.is_bot === true) {
          return { op: op.op, ok: false, detail: "bots cannot hold stakeholder roles" };
        }
        if (op.description !== undefined && typeof op.description !== "string") {
          return { op: op.op, ok: false, detail: "description must be a string when present" };
        }
        // Same neutralization as question text: the description is rendered into every team prompt
        // and echoed in daemon-authored confirmations, so collapse whitespace (no forged lines),
        // cap the length, and defang @channel/@all/@here.
        const collapsedDesc = collapseStakeholderText(op.description ?? "");
        if (collapsedDesc.length > MAX_ROLE_DESCRIPTION_CHARS) {
          return {
            op: op.op,
            ok: false,
            detail: `role description must be at most ${MAX_ROLE_DESCRIPTION_CHARS} characters`,
          };
        }
        const description = defangGroupMentions(collapsedDesc);
        // A role nobody has described yet MUST come with a description: the model is instructed to
        // ask the assigning admin for the role's zone of responsibility first (prompt.ts). This is
        // the daemon-side backstop so the flow can't be skipped, not just prompt guidance.
        const existingDescription = ctx.project.getRoleDescription(ctx.teamId, role);
        if (existingDescription === undefined && description === "") {
          return {
            op: op.op,
            ok: false,
            detail:
              `the "${role}" role has no description yet — ask the assigning admin what decisions this ` +
              `role owns (its zone of responsibility) and re-emit role_set with it as "description"`,
          };
        }
        // Roles are team-scoped: a holder outside this team could never be asked (they're in none of
        // its channels) and would be @mentioned in a team they can't see. role_remove stays
        // unguarded so a stale grant from someone who LEFT the team can always be cleaned up.
        const onTeam = await ctx.mm.isTeamMember(ctx.teamId, target.id).catch(() => false);
        if (!onTeam) {
          return {
            op: op.op,
            ok: false,
            detail: `@${target.username} is not a member of this team — stakeholder roles are team-scoped`,
          };
        }
        ctx.project.assignRole(ctx.teamId, target.id, target.username, role);
        if (description !== "") ctx.project.setRoleDescription(ctx.teamId, role, description);
        const descNote =
          description !== ""
            ? existingDescription !== undefined
              ? "; description updated"
              : `; owns: ${description}`
            : "";
        return {
          op: op.op,
          ok: true,
          detail: `@${target.username} now holds the "${role}" role for this team${descNote}`,
        };
      }
      const removed = ctx.project.removeRole(ctx.teamId, target.id, role);
      return removed
        ? { op: op.op, ok: true, detail: `removed the "${role}" role from @${target.username}` }
        : { op: op.op, ok: false, detail: `@${target.username} does not hold the "${role}" role in this team` };
    }
    case "task_create": {
      if (typeof op.title !== "string" || op.title.trim() === "") {
        return { op: op.op, ok: false, detail: "task title must be a non-empty string" };
      }
      if (op.detail !== undefined && typeof op.detail !== "string") {
        return { op: op.op, ok: false, detail: "task detail must be a string when present" };
      }
      if (ctx.teamId === "") {
        return { op: op.op, ok: false, detail: "project tasks live on a team — not available in DMs/group messages" };
      }
      // Same requester guard as ask_stakeholders: routine/intro deliveries pass requesterId "" with a
      // real teamId, and requesterUsername() returns "" (not a throw) — without this, a routine could
      // persist a durable task with empty createdBy/createdByUsername, unattributable in a store whose
      // whole design is attributed writes.
      if (ctx.requesterId === "") {
        return { op: op.op, ok: false, detail: "no live requester to attribute this task to" };
      }
      const title = op.title.trim();
      if (title.length > 200) {
        return { op: op.op, ok: false, detail: "task title must be at most 200 characters" };
      }
      const dependsOn = Array.isArray(op.dependsOn)
        ? op.dependsOn.filter((d): d is string => typeof d === "string").map((d) => d.trim())
        : [];
      // Resolve the display username FIRST: everything from the duplicate/cap checks to the
      // insert below is then synchronous, so no concurrent turn can slip a duplicate title or
      // an over-cap task through the check-then-act window (single-threaded once awaits are done).
      const createdByUsername = await requesterUsername(ctx);
      for (const depId of dependsOn) {
        if (ctx.project.getTask(ctx.teamId, depId) === undefined) {
          return { op: op.op, ok: false, detail: `dependsOn references an unknown task id "${depId}"` };
        }
      }
      if (ctx.project.countActiveTasks(ctx.teamId) >= MAX_ACTIVE_TASKS) {
        return {
          op: op.op,
          ok: false,
          detail: `this project already has ${MAX_ACTIVE_TASKS} open tasks — close or cancel some before adding more`,
        };
      }
      if (ctx.project.findActiveTaskByTitle(ctx.teamId, title) !== undefined) {
        return { op: op.op, ok: false, detail: `an open task titled "${title}" already exists in this project` };
      }
      const task = ctx.project.createTask({
        teamId: ctx.teamId,
        title,
        detail: (op.detail ?? "").trim().slice(0, 2000),
        dependsOn,
        channelId: ctx.channelId,
        rootId: ctx.rootId,
        createdBy: ctx.requesterId,
        createdByUsername,
      });
      // data.taskId lets the daemon's auto-close step identify which task this turn touched without
      // parsing the detail string (see bot.ts maybeProposeClosure).
      return {
        op: op.op,
        ok: true,
        detail: `created task [${task.id}] "${task.title}" at position ${task.position}`,
        data: { taskId: task.id },
      };
    }
    case "task_update": {
      if (typeof op.id !== "string" || op.id.trim() === "") {
        return { op: op.op, ok: false, detail: "task id must be a non-empty string" };
      }
      if (ctx.teamId === "") {
        return { op: op.op, ok: false, detail: "project tasks live on a team — not available in DMs/group messages" };
      }
      if (op.status === undefined && op.detail === undefined && op.position === undefined) {
        return { op: op.op, ok: false, detail: "nothing to update — provide status, detail, and/or position" };
      }
      if (op.status !== undefined && (typeof op.status !== "string" || !isTaskStatus(op.status))) {
        return { op: op.op, ok: false, detail: `status must be one of: ${TASK_STATUSES.join(", ")}` };
      }
      if (op.detail !== undefined && typeof op.detail !== "string") {
        return { op: op.op, ok: false, detail: "task detail must be a string when present" };
      }
      if (op.position !== undefined && (typeof op.position !== "number" || !Number.isInteger(op.position) || op.position < 1)) {
        return { op: op.op, ok: false, detail: "position must be a positive integer (1 = first)" };
      }
      const id = op.id.trim();
      const current = ctx.project.getTask(ctx.teamId, id);
      if (current === undefined) {
        return { op: op.op, ok: false, detail: `no task with id "${id}" in this project` };
      }
      // Bind the validated status ONCE (op.status is already undefined-or-a-TaskStatus from above;
      // the isTaskStatus call re-narrows it for the type checker). Reused below for both the
      // reposition guard and the update patch — no repeated re-evaluation.
      const nextStatus = op.status !== undefined && isTaskStatus(op.status) ? op.status : undefined;
      // Closing a task (done/cancelled) is owner-confirmed: the model may never declare work complete
      // or silently drop a task on anyone's behalf. Only the task's creator — the ground-truth author
      // of the triggering post, never model-claimed — may close/cancel it via chat; the daemon's own
      // token-confirmed close and the operator CLI are the only other paths. Mirrors questions_override's
      // captured-id guard (requesterId === "" also rejects routine/intro deliveries, which have no human).
      if (
        nextStatus !== undefined &&
        isTerminalStatus(nextStatus) &&
        (ctx.requesterId === "" || ctx.requesterId !== current.createdBy)
      ) {
        return {
          op: op.op,
          ok: false,
          detail: `only the task's owner (@${current.createdByUsername || current.createdBy}) can close or cancel [${id}] — ask them to confirm`,
        };
      }
      // Position = rank among IN-FLIGHT tasks; a task that is (or is becoming) done/cancelled
      // has no rank to move to — decline explicitly rather than pretending to reorder history.
      const statusAfter = nextStatus ?? current.status;
      if (op.position !== undefined && isTerminalStatus(statusAfter)) {
        return { op: op.op, ok: false, detail: `cannot re-position a ${statusAfter} task — only open tasks have an order` };
      }
      // Reopening a done/cancelled task re-activates it, so it must clear the SAME anti-bloat gates
      // task_create enforces — otherwise task_update is a backdoor around MAX_ACTIVE_TASKS and the
      // unique-open-title rule (the injection defense project.ts documents on those caps).
      const reactivating = nextStatus !== undefined && isTerminalStatus(current.status) && !isTerminalStatus(nextStatus);
      if (reactivating) {
        if (ctx.project.countActiveTasks(ctx.teamId) >= MAX_ACTIVE_TASKS) {
          return {
            op: op.op,
            ok: false,
            detail: `this project already has ${MAX_ACTIVE_TASKS} open tasks — close or cancel some before reopening this one`,
          };
        }
        const clash = ctx.project.findActiveTaskByTitle(ctx.teamId, current.title);
        if (clash !== undefined && clash.id !== id) {
          return { op: op.op, ok: false, detail: `an open task titled "${current.title}" already exists in this project` };
        }
      }
      const updated = ctx.project.updateTask(ctx.teamId, id, {
        status: nextStatus,
        detail: op.detail?.trim().slice(0, 2000),
        position: op.position,
      });
      if (updated === undefined) {
        return { op: op.op, ok: false, detail: `no task with id "${id}" in this project` };
      }
      const positionNote = op.position !== undefined ? `, position ${updated.position}` : "";
      // statusSet tells bot.ts's auto-close step WHICH status this turn set (when it set one):
      // taskId alone can't distinguish "started working on it" (in_progress — the one shape that
      // ties this turn's commits to the task) from a cosmetic detail/position edit.
      return {
        op: op.op,
        ok: true,
        detail: `task [${updated.id}] "${updated.title}" updated (status: ${updated.status}${positionNote})`,
        data: nextStatus !== undefined ? { taskId: updated.id, statusSet: nextStatus } : { taskId: updated.id },
      };
    }
    case "ask_stakeholders": {
      if (!Array.isArray(op.questions) || op.questions.length === 0) {
        return { op: op.op, ok: false, detail: "questions must be a non-empty array of {role, question}" };
      }
      if (ctx.teamId === "") {
        return { op: op.op, ok: false, detail: "stakeholder questions live on a team — not available in DMs/group messages" };
      }
      if (ctx.rootId === "") {
        return { op: op.op, ok: false, detail: "stakeholder questions can only be asked inside a thread" };
      }
      if (ctx.requesterId === "") {
        return { op: op.op, ok: false, detail: "no live requester to attribute these questions to" };
      }
      const pendingNow = ctx.project.pendingForThread(ctx.rootId);
      if (pendingNow.length + op.questions.length > MAX_PENDING_PER_THREAD) {
        return {
          op: op.op,
          ok: false,
          detail: `this thread would exceed ${MAX_PENDING_PER_THREAD} pending questions (${pendingNow.length} already pending)`,
        };
      }
      // Validate the WHOLE batch against ground truth before recording anything — never a partial ask.
      const validated: Array<{ role: string; question: string; holders: string[] }> = [];
      const perRoleInBatch = new Map<string, number>();
      // Resolve each role's channel-present holders at most once per op (a role may repeat up to the
      // per-role cap) — avoids re-issuing the same isChannelMember calls for the same holders.
      const presentByRole = new Map<string, string[]>();
      // Reject a question whose exact (role, wording) is already pending here, or repeated within this
      // batch. Closes the follow-up-hop duplicate: bot.ts's byte-identity op filter misses a reworded
      // or key-reordered re-emission, so the durable store is the real dedup, like task_create's title.
      const seenInBatch = new Set<string>();
      for (const item of op.questions) {
        if (typeof item !== "object" || item === null || typeof item.role !== "string" || typeof item.question !== "string") {
          return { op: op.op, ok: false, detail: "each question must be an object with string role and question" };
        }
        const role = normalizeRole(item.role);
        if (role === null) {
          return { op: op.op, ok: false, detail: `"${item.role}" is not a valid role name` };
        }
        // Neutralize model-authored text before it enters the daemon-authored ⏳ block, the nudge
        // posts, and future prompts (all framed as verified ground truth). Measure the length cap on
        // the collapsed (pre-defang) text so the zero-width chars the defang inserts for @channel/etc.
        // never push a legitimately-sized question over the limit.
        const collapsed = collapseStakeholderText(item.question);
        if (collapsed === "" || collapsed.length > 1000) {
          return { op: op.op, ok: false, detail: "each question must be non-empty and at most 1000 characters" };
        }
        const question = defangGroupMentions(collapsed);
        const dupKey = `${role}${String.fromCharCode(0)}${question}`;
        if (seenInBatch.has(dupKey) || pendingNow.some((q) => q.role === role && q.question === question)) {
          return {
            op: op.op,
            ok: false,
            detail: `a "${role}" question with that exact wording is already pending in this thread`,
          };
        }
        let present = presentByRole.get(role);
        if (present === undefined) {
          const holders = ctx.project.holdersOf(ctx.teamId, role);
          if (holders.length === 0) {
            return {
              op: op.op,
              ok: false,
              detail: `no one holds the "${role}" role in this team — an admin can assign it with role_set`,
            };
          }
          // Only holders who are live members of THIS channel can be asked here (ground truth, same
          // isChannelMember check as read_channel's confused-deputy guard). No `.catch(() => false)`:
          // isChannelMember already returns false only for a verified 404 non-membership and throws
          // on a real API failure, which enactOps surfaces as an explicit rejected-op warning rather
          // than the false "none of the holders are members" claim a swallowed error would produce.
          const memberships = await Promise.all(holders.map((h) => ctx.mm.isChannelMember(ctx.channelId, h.userId)));
          const presentHolders = holders.filter((_, i) => memberships[i]);
          if (presentHolders.length === 0) {
            return {
              op: op.op,
              ok: false,
              detail: `none of the "${role}" holders are members of this channel, so they can't be asked here`,
            };
          }
          present = presentHolders.map((h) => h.username);
          presentByRole.set(role, present);
        }
        const inBatch = (perRoleInBatch.get(role) ?? 0) + 1;
        perRoleInBatch.set(role, inBatch);
        // Per-role cap from the pending list already read above (pendingNow) — no extra query, and
        // consistent with the total-cap check that uses the same snapshot.
        const alreadyPendingForRole = pendingNow.filter((q) => q.role === role).length;
        if (alreadyPendingForRole + inBatch > MAX_PENDING_PER_ROLE_IN_THREAD) {
          return {
            op: op.op,
            ok: false,
            detail: `at most ${MAX_PENDING_PER_ROLE_IN_THREAD} questions may be pending for "${role}" in one thread`,
          };
        }
        seenInBatch.add(dupKey);
        validated.push({ role, question, holders: present });
      }
      const askedByUsername = await requesterUsername(ctx);
      const recorded = validated.map((v) => {
        const q = ctx.project.createQuestion({
          teamId: ctx.teamId,
          channelId: ctx.channelId,
          rootId: ctx.rootId,
          role: v.role,
          question: v.question,
          askedBy: ctx.requesterId,
          askedByUsername,
          holders: v.holders,
        });
        return { id: q.id, role: v.role, question: v.question, holders: v.holders };
      });
      return {
        op: op.op,
        ok: true,
        detail: `recorded ${recorded.length} question(s) for: ${[...new Set(recorded.map((r) => r.role))].join(", ")}`,
        data: { questions: recorded },
      };
    }
    case "record_answer": {
      if (typeof op.questionId !== "string" || op.questionId.trim() === "") {
        return { op: op.op, ok: false, detail: "questionId must be a non-empty string" };
      }
      if (typeof op.answer !== "string" || op.answer.trim() === "") {
        return { op: op.op, ok: false, detail: "answer must be a non-empty string" };
      }
      const q = ctx.project.getQuestion(op.questionId.trim());
      if (q === undefined) {
        return { op: op.op, ok: false, detail: `no stakeholder question with id "${op.questionId.trim()}"` };
      }
      if (q.rootId !== ctx.rootId) {
        return { op: op.op, ok: false, detail: "that question belongs to a different thread" };
      }
      if (q.status !== "pending") {
        return { op: op.op, ok: false, detail: `question [${q.id}] is already ${q.status}` };
      }
      // Ground truth: the TRIGGERING post's real author must currently hold the question's role.
      // The model can never record an answer on someone else's behalf.
      if (ctx.requesterId === "" || !ctx.project.userHasRole(q.teamId, ctx.requesterId, q.role)) {
        return {
          op: op.op,
          ok: false,
          detail: `only a current "${q.role}" holder can answer [${q.id}] — the triggering message's author doesn't hold it`,
        };
      }
      const username = await requesterUsername(ctx);
      const ok = ctx.project.answerQuestion(q.id, {
        answeredBy: ctx.requesterId,
        answeredByUsername: username,
        answer: op.answer.trim().slice(0, 2000),
      });
      return ok
        ? { op: op.op, ok: true, detail: `recorded @${username}'s answer to [${q.id}]` }
        : { op: op.op, ok: false, detail: `question [${q.id}] is no longer pending` };
    }
    case "questions_override": {
      if (typeof op.questionId !== "string" || op.questionId.trim() === "") {
        return { op: op.op, ok: false, detail: "questionId must be a non-empty string" };
      }
      if (typeof op.assumption !== "string" || op.assumption.trim() === "") {
        return { op: op.op, ok: false, detail: "assumption must be a non-empty string" };
      }
      const q = ctx.project.getQuestion(op.questionId.trim());
      if (q === undefined) {
        return { op: op.op, ok: false, detail: `no stakeholder question with id "${op.questionId.trim()}"` };
      }
      if (q.rootId !== ctx.rootId) {
        return { op: op.op, ok: false, detail: "that question belongs to a different thread" };
      }
      if (q.status !== "pending") {
        return { op: op.op, ok: false, detail: `question [${q.id}] is already ${q.status}` };
      }
      // Only the ORIGINAL requester (ground truth id captured at ask time) may waive their question.
      if (ctx.requesterId === "" || ctx.requesterId !== q.askedBy) {
        return { op: op.op, ok: false, detail: `only the original requester can override [${q.id}]` };
      }
      const ok = ctx.project.overrideQuestion(q.id, op.assumption.trim().slice(0, 1000));
      return ok
        ? { op: op.op, ok: true, detail: `question [${q.id}] overridden — proceeding on the stated assumption` }
        : { op: op.op, ok: false, detail: `question [${q.id}] is no longer pending` };
    }
    default: {
      const unknown = op as { op?: unknown };
      return { op: String(unknown.op ?? "unknown"), ok: false, detail: "unknown op" };
    }
  }
}

/**
 * Validate + enact each op SEQUENTIALLY, in the model's emitted order.
 *
 * Sequential is load-bearing, not a style choice: several ops have await points
 * (live membership/user fetches) between their validation reads and their store
 * writes. Enacted concurrently, N ask_stakeholders ops in one reply would each
 * validate against the same pre-batch pending count and blow past the per-thread/
 * per-role caps (and two task_create ops could land duplicate titles) — a
 * check-then-act race that re-checking cannot fully close. One op at a time,
 * every check sees every earlier op's writes. A reply carries at most a handful
 * of ops, so the latency cost is negligible.
 */
export async function enactOps(ops: Op[], ctx: OpContext): Promise<OpOutcome[]> {
  const outcomes: OpOutcome[] = [];
  for (const op of ops) {
    try {
      outcomes.push(await enactOne(op, ctx));
    } catch (err) {
      outcomes.push({
        op: typeof op === "object" && op !== null ? String((op as { op?: unknown }).op) : "unknown",
        ok: false,
        detail: errMessage(err),
      });
    }
  }
  return outcomes;
}

/** Format rejected outcomes — plus non-blocking warnings on SUCCESSFUL ops — as warning lines for
 * the reply. Ok-outcome details are log-only, so a caution must ride the `warning` field to ever
 * reach the channel. */
export function opWarnings(outcomes: OpOutcome[]): string[] {
  const rejected = outcomes.filter((o) => !o.ok).map((o) => `⚠️ ${o.op}: ${o.detail}`);
  const cautions = outcomes
    .filter((o) => o.ok && o.warning !== undefined)
    .map((o) => `⚠️ ${o.op}: ${o.warning}`);
  return [...rejected, ...cautions];
}
