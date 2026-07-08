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
import { validateWorkspaceRequest } from "./workspace.ts";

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
}

export interface OpOutcome {
  op: string;
  ok: boolean;
  detail: string;
  /** Structured payload beyond the display string — currently only read_channel's resolved target. */
  data?: unknown;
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
      const requester = await ctx.mm.getUserFresh(ctx.requesterId).catch(() => null);
      if (requester === null || !isSystemAdmin(requester)) {
        return { op: op.op, ok: false, detail: "only a Mattermost system admin can configure a channel workspace" };
      }
      const tools = Array.isArray(op.tools) ? op.tools.filter((t): t is string => typeof t === "string") : [];
      const mcpServers = Array.isArray(op.mcpServers)
        ? op.mcpServers.filter((m): m is string => typeof m === "string")
        : [];
      const rootName = op.rootName.trim();
      const validated = validateWorkspaceRequest({ rootName, tools, mcpServers }, ctx.workspaceCeiling);
      if (!validated.ok) {
        return { op: op.op, ok: false, detail: validated.reason };
      }
      ctx.workspace.set(ctx.channelId, { rootName, tools, mcpServers });
      return {
        op: op.op,
        ok: true,
        detail: `workspace bound to "${rootName}" (tools: ${tools.join(", ") || "none"}; mcp: ${mcpServers.join(", ") || "none"})`,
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
      const target = await ctx.mm.getChannelByNameOrId(requested).catch(() => undefined);
      if (target === undefined) {
        return { op: op.op, ok: false, detail: `not a member of any channel named "${requested}"` };
      }
      // The bot's own membership is NOT sufficient authorization: without this check, anyone who
      // can address the bot in one open channel could read the transcript of any other channel
      // the bot also happens to be in — including a private one they were never added to
      // themselves (a confused-deputy leak). requesterId is "" for routine/intro deliveries (no
      // live human to check), which correctly fails this too.
      const requesterIsMember = await ctx.mm.isChannelMember(target.id, ctx.requesterId).catch(() => false);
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
    default: {
      const unknown = op as { op?: unknown };
      return { op: String(unknown.op ?? "unknown"), ok: false, detail: "unknown op" };
    }
  }
}

/** Validate + enact each op (concurrently); returns per-op outcomes in the original order. */
export function enactOps(ops: Op[], ctx: OpContext): Promise<OpOutcome[]> {
  return Promise.all(
    ops.map(async (op) => {
      try {
        return await enactOne(op, ctx);
      } catch (err) {
        return {
          op: typeof op === "object" && op !== null ? String((op as { op?: unknown }).op) : "unknown",
          ok: false,
          detail: errMessage(err),
        };
      }
    }),
  );
}

/** Format rejected outcomes as warning lines for the reply. */
export function opWarnings(outcomes: OpOutcome[]): string[] {
  return outcomes.filter((o) => !o.ok).map((o) => `⚠️ ${o.op}: ${o.detail}`);
}
