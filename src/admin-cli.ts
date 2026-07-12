// Admin CLI: node src/admin-cli.ts <command> [args]  (or `npm run admin -- <command> [args]`)
//
// The ONLY way to change DATA_DIR/admin.json — the operator-only, fully
// trusted channel-allowlist + system-prompt-instructions layer. Nothing
// here is reachable from chat; see admin.ts and docs/DESIGN.md for the
// trust-boundary rationale (this is deliberately not an LLM-emittable op).

import { pathToFileURL } from "node:url";
import { loadDotEnv, loadConfig, ConfigError } from "./config.ts";
import type { Config } from "./config.ts";
import { AdminStore, resolveChannelAllowed } from "./admin.ts";
import type { AdminConfig, ChannelPolicy } from "./admin.ts";
import { MattermostClient } from "./mattermost.ts";
import type { MmChannel, MmTeam } from "./mattermost.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore } from "./routines.ts";
import { WorkspaceStore, ceilingFromConfig, validateWorkspaceRequest } from "./workspace.ts";
import type { WorkspaceCeiling } from "./workspace.ts";
import {
  ProjectStore,
  normalizeRole,
  collapseStakeholderText,
  defangGroupMentions,
  isTaskStatus,
  TASK_STATUSES,
  MAX_ROLE_DESCRIPTION_CHARS,
} from "./project.ts";
import { errMessage } from "./log.ts";

const USAGE = `Usage: node src/admin-cli.ts <command> [args]   (or: npm run admin -- <command> [args])

Commands:
  show                                            pretty-print current admin.json
  set-policy <open|allowlist>                     set the channel policy
  allow-channel <channelId>                        add a channel to the allowlist
  deny-channel <channelId>                         remove a channel from the allowlist
  allow-team <teamId>                              add a team to the allowlist
  deny-team <teamId>                               remove a team from the allowlist
  set-global-instructions "<text>"                  set org-wide system-prompt instructions
  clear-global-instructions                        clear org-wide instructions
  set-channel-instructions <channelId> "<text>"     set per-channel system-prompt instructions
  clear-channel-instructions <channelId>            clear per-channel instructions
  list-channels                                     list every channel the bot is in + allow-state
  audit                                             list-channels, plus full memory + routines dump
  list-workspace-roots                              show the operator ceiling (WORKSPACE_ROOTS/WORKSPACE_ALLOWED_TOOLS/mcp catalog)
  list-workspaces                                    list every channel with a workspace configured
  set-channel-workspace <channelId> <rootName> [tools] [mcpServers] [skills]
                                                     bind a channel to an operator-approved workspace root (tools/mcpServers/skills are comma lists;
                                                     omit skills to default to the operator's WORKSPACE_ALLOWED_SKILLS ceiling — all root skills only
                                                     when that ceiling is "*"; pass a subset to restrict further — needs "Skill" in tools)
  clear-channel-workspace <channelId>                unbind a channel's workspace
  set-role <team> <username> <role> [description]    assign a stakeholder role on a team (team = id, name, or display name);
                                                     description = the role's zone of responsibility, REQUIRED for a role
                                                     that has none on file yet (shown in prompts, routes ask_stakeholders)
  remove-role <team> <username> <role>               remove a stakeholder role assignment
  list-roles <team>                                  list a team's stakeholder role assignments (with descriptions)
  list-tasks <team>                                  list a team's project tasks + pending stakeholder questions
  set-task-status <team> <taskId> <status>           operator override: set a task's status (${TASK_STATUSES.join("/")}) —
                                                     the ONLY close path that bypasses chat's owner-confirmation (e.g. the owner left)`;

function fail(message: string): never {
  console.error(`❌ ${message}`);
  process.exit(1);
}

/** Free-text CLI args (instructions text) — reject empty/whitespace-only input, accept anything else. */
export function nonEmpty(value: string | undefined, label: string): string {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") fail(`${label} must be a non-empty string`);
  return trimmed;
}

/**
 * Mattermost channelId/teamId args: real ids are a fixed 26-char alphanumeric
 * shape, but test/fixture ids in this codebase are shorter — so this stays
 * lenient on exact length/format while still rejecting the genuinely
 * unbounded/control-character case nonEmpty() alone would let through
 * (these values get echoed straight into console.log confirmation messages).
 */
export function mattermostId(value: string | undefined, label: string): string {
  const trimmed = nonEmpty(value, label);
  if (trimmed.length > 64 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    fail(`${label} must look like a Mattermost id (alphanumeric, "_"/"-", max 64 chars), got "${trimmed}"`);
  }
  return trimmed;
}

/**
 * Mattermost username args: usernames may contain "." (which mattermostId rejects),
 * plus letters/digits/"_"/"-"; a leading "@" is accepted and stripped. Lowercased,
 * matching Mattermost's own normalization.
 */
export function mmUsername(value: string | undefined, label: string): string {
  const trimmed = nonEmpty(value, label).replace(/^@/, "").toLowerCase();
  if (trimmed.length > 64 || !/^[a-z0-9._-]+$/.test(trimmed)) {
    fail(`${label} must look like a Mattermost username (letters/digits/"."/"_"/"-", max 64 chars), got "${trimmed}"`);
  }
  return trimmed;
}

/**
 * `audit` prints memory/routine text that ultimately comes from channel
 * content (via the LLM-emittable memory_add/routine_create ops, validated in
 * ops.ts only as "non-empty string" — no character filtering). Unlike `show`,
 * which JSON.stringifies the whole config (escaping control chars), `audit`
 * writes these fields to the operator's TTY with plain template strings.
 * Replace ASCII control chars (other than tab/newline) with a visible \xHH
 * escape so channel content can never inject terminal escape sequences.
 */
export function sanitizeForTerminal(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Comma list -> trimmed, non-empty entries; used for tools/mcpServers CLI args. */
function csvList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** The operator ceiling — the shared ceilingFromConfig (workspace.ts), so the CLI validates workspace
 * grants against exactly the same ceiling the daemon enforces (no drift when a field is added). */
function workspaceCeiling(cfg: Config): WorkspaceCeiling {
  return ceilingFromConfig(cfg);
}

function loadCfg(opts: { requireBotToken?: boolean } = {}): Config {
  loadDotEnv();
  try {
    return loadConfig(process.env, opts);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
}

/** Commands that only touch admin.json — no live Mattermost API needed, so BOT_TOKEN is not required. */
function localAdmin(): AdminStore {
  const cfg = loadCfg({ requireBotToken: false });
  return new AdminStore(cfg.dataDir, cfg.adminBootstrap);
}

interface ChannelRow {
  teamName: string;
  channel: MmChannel;
  allowed: boolean;
  memoryCount: number;
  routineCount: number;
}

/** Every O/P (team-scoped) channel the bot is a member of, across all its teams.
 *  DMs/group-messages are excluded — they carry no team_id and are always
 *  exempt from channelPolicy, so an allow-state column would be meaningless.
 *  Per-team fetch failures are isolated (like bot.ts's handleReconnect): one
 *  team's API error is reported and skipped rather than aborting the whole
 *  command and losing every other team's rows. */
export async function collectChannelRows(
  mm: MattermostClient,
  admin: AdminConfig,
  memory: MemoryStore,
  routines: RoutineStore,
): Promise<ChannelRow[]> {
  const teams = await mm.getMyTeams();
  const results = await Promise.allSettled(
    teams.map(async (team): Promise<ChannelRow[]> => {
      const channels = await mm.getMyChannelsForTeam(team.id);
      const teamRows: ChannelRow[] = [];
      for (const channel of channels) {
        if (channel.type !== "O" && channel.type !== "P") continue;
        const allowed = resolveChannelAllowed({
          policy: admin.channelPolicy,
          isDm: false,
          channelId: channel.id,
          teamId: channel.team_id,
          allowedChannels: admin.allowedChannels,
          allowedTeams: admin.allowedTeams,
        });
        teamRows.push({
          teamName: team.display_name,
          channel,
          allowed,
          memoryCount: memory.list(channel.id).length,
          routineCount: routines.list(channel.id).length,
        });
      }
      return teamRows;
    }),
  );
  const rows: ChannelRow[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      rows.push(...result.value);
    } else {
      console.error(`⚠️  failed to list channels for team "${teams[i].display_name}": ${errMessage(result.reason)}`);
    }
  });
  return rows;
}

function formatRow(row: ChannelRow): string {
  const state = row.allowed ? "allowed" : "blocked";
  return (
    `[${state}] ${row.teamName} / #${row.channel.name} (${row.channel.id}) — ` +
    `memory=${row.memoryCount} routines=${row.routineCount}`
  );
}

async function liveDeps(): Promise<{
  mm: MattermostClient;
  admin: AdminStore;
  memory: MemoryStore;
  routines: RoutineStore;
  project: ProjectStore;
}> {
  const cfg = loadCfg();
  return {
    mm: new MattermostClient(cfg.mattermostUrl, cfg.botToken),
    admin: new AdminStore(cfg.dataDir, cfg.adminBootstrap),
    memory: new MemoryStore(cfg.dataDir),
    routines: new RoutineStore(cfg.dataDir),
    project: new ProjectStore(cfg.dataDir),
  };
}

/** Resolve a human-typed team reference (id, name, or display name) against the bot's own teams. */
async function resolveTeam(mm: MattermostClient, ref: string): Promise<MmTeam> {
  const teams = await mm.getMyTeams();
  const needle = ref.trim().toLowerCase();
  const team = teams.find(
    (t) => t.id === ref || t.name.toLowerCase() === needle || t.display_name.toLowerCase() === needle,
  );
  if (team === undefined) {
    fail(`the bot is not on any team matching "${ref}" (its teams: ${teams.map((t) => t.name).join(", ") || "none"})`);
  }
  return team;
}

async function cmdListChannels(): Promise<void> {
  const { mm, admin, memory, routines } = await liveDeps();
  const cfg = admin.get();
  const rows = await collectChannelRows(mm, cfg, memory, routines);
  console.log(`channelPolicy: ${cfg.channelPolicy}`);
  if (rows.length === 0) {
    console.log("(bot is not a member of any team channel)");
    return;
  }
  for (const row of rows) console.log(formatRow(row));
}

async function cmdAudit(): Promise<void> {
  const { mm, admin, memory, routines } = await liveDeps();
  const cfg = admin.get();
  const rows = await collectChannelRows(mm, cfg, memory, routines);
  console.log(`channelPolicy: ${cfg.channelPolicy}`);
  if (rows.length === 0) {
    console.log("(bot is not a member of any team channel)");
    return;
  }
  for (const row of rows) {
    console.log("\n" + formatRow(row));

    console.log("  memory:");
    const entries = memory.list(row.channel.id);
    if (entries.length === 0) console.log("    (none)");
    for (const e of entries) console.log(`    [${e.id}] ${sanitizeForTerminal(e.text)}`);

    console.log("  routines:");
    const routineList = routines.list(row.channel.id);
    if (routineList.length === 0) console.log("    (none)");
    for (const r of routineList) {
      const name = sanitizeForTerminal(r.name);
      const instruction = sanitizeForTerminal(r.instruction);
      console.log(`    "${name}" — \`${r.schedule}\` — ${r.enabled ? "enabled" : "disabled"}: ${instruction}`);
    }
  }
}

/** One positional arg: a label (for error messages) + the validator to run it through. */
interface ArgSpec {
  label: string;
  validate: (value: string | undefined, label: string) => string;
}

/**
 * Commands that share the exact shape "validate N positional args, call one
 * AdminStore method, print one confirmation line" — collapsed into a table
 * instead of eight near-identical switch cases.
 */
interface SimpleCommand {
  args: ArgSpec[];
  run: (store: AdminStore, values: string[]) => string;
}

const SIMPLE_COMMANDS: Record<string, SimpleCommand> = {
  "allow-channel": {
    args: [{ label: "channelId", validate: mattermostId }],
    run: (store, [channelId]) => {
      store.allowChannel(channelId);
      return `channel ${channelId} allowed`;
    },
  },
  "deny-channel": {
    args: [{ label: "channelId", validate: mattermostId }],
    run: (store, [channelId]) => {
      store.denyChannel(channelId);
      return `channel ${channelId} denied`;
    },
  },
  "allow-team": {
    args: [{ label: "teamId", validate: mattermostId }],
    run: (store, [teamId]) => {
      store.allowTeam(teamId);
      return `team ${teamId} allowed`;
    },
  },
  "deny-team": {
    args: [{ label: "teamId", validate: mattermostId }],
    run: (store, [teamId]) => {
      store.denyTeam(teamId);
      return `team ${teamId} denied`;
    },
  },
  "set-global-instructions": {
    args: [{ label: "instructions text", validate: nonEmpty }],
    run: (store, [text]) => {
      store.setGlobalInstructions(text);
      return "global instructions set";
    },
  },
  "clear-global-instructions": {
    args: [],
    run: (store) => {
      store.clearGlobalInstructions();
      return "global instructions cleared";
    },
  },
  "set-channel-instructions": {
    args: [
      { label: "channelId", validate: mattermostId },
      { label: "instructions text", validate: nonEmpty },
    ],
    run: (store, [channelId, text]) => {
      store.setChannelInstructions(channelId, text);
      return `channel ${channelId} instructions set`;
    },
  },
  "clear-channel-instructions": {
    args: [{ label: "channelId", validate: mattermostId }],
    run: (store, [channelId]) => {
      store.clearChannelInstructions(channelId);
      return `channel ${channelId} instructions cleared`;
    },
  },
};

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;

  switch (command) {
    case "help":
    case "--help":
    case "-h": {
      // Explicit help is success: print usage to stdout and exit 0 (an unknown command still
      // prints usage to stderr and exits 1 via the default case).
      console.log(USAGE);
      return;
    }
    case "show": {
      console.log(JSON.stringify(localAdmin().get(), null, 2));
      return;
    }
    case "set-policy": {
      const raw = (args[0] ?? "").trim().toLowerCase();
      if (raw !== "open" && raw !== "allowlist") {
        fail(`policy must be "open" or "allowlist", got "${args[0] ?? ""}"`);
      }
      localAdmin().setPolicy(raw as ChannelPolicy);
      console.log(`channelPolicy set to "${raw}"`);
      return;
    }
    case "list-channels": {
      await cmdListChannels();
      return;
    }
    case "audit": {
      await cmdAudit();
      return;
    }
    case "list-workspace-roots": {
      const cfg = loadCfg({ requireBotToken: false });
      const ceiling = workspaceCeiling(cfg);
      const rootNames = Object.keys(ceiling.roots);
      console.log(
        rootNames.length === 0
          ? "workspace roots: (none configured — feature off)"
          : `workspace roots: ${rootNames.map((n) => `${n} -> ${ceiling.roots[n]}`).join(", ")}`,
      );
      console.log(`allowed tools: ${ceiling.allowedTools.join(", ") || "(none)"}`);
      console.log(`mcp catalog: ${Object.keys(ceiling.mcpCatalog).join(", ") || "(none)"}`);
      console.log(`allowed skills: ${ceiling.allowedSkills.join(", ") || "(none)"}`);
      return;
    }
    case "list-workspaces": {
      const cfg = loadCfg({ requireBotToken: false });
      const ceiling = workspaceCeiling(cfg);
      const all = new WorkspaceStore(cfg.dataDir).list();
      const ids = Object.keys(all);
      if (ids.length === 0) {
        console.log("(no channels have a workspace configured)");
        return;
      }
      for (const channelId of ids) {
        const entry = all[channelId];
        const validated = validateWorkspaceRequest(entry, ceiling);
        const status = validated.ok ? "valid" : `INVALID under current ceiling (${validated.reason})`;
        // undefined skills = no explicit allowlist (defaults to the operator ceiling); [] = none.
        const skillsNote = entry.skills === undefined ? "(ceiling default)" : `[${entry.skills.join(", ") || "none"}]`;
        console.log(
          `${channelId}: root="${entry.rootName}" tools=[${entry.tools.join(", ")}] mcp=[${entry.mcpServers.join(", ")}] skills=${skillsNote} — ${status}`,
        );
      }
      return;
    }
    case "set-channel-workspace": {
      const channelId = mattermostId(args[0], "channelId");
      const rootName = nonEmpty(args[1], "rootName");
      const tools = csvList(args[2]);
      const mcpServers = csvList(args[3]);
      // 5th arg present (even empty) = explicit skill allowlist; absent = undefined (all root skills).
      const skills = args[4] !== undefined ? csvList(args[4]) : undefined;
      const cfg = loadCfg({ requireBotToken: false });
      const validated = validateWorkspaceRequest({ rootName, tools, mcpServers, skills }, workspaceCeiling(cfg));
      if (!validated.ok) fail(validated.reason);
      new WorkspaceStore(cfg.dataDir).set(channelId, { rootName, tools, mcpServers, skills });
      const skillsNote = skills !== undefined ? `; skills: ${skills.join(", ") || "none"}` : "";
      console.log(
        `channel ${channelId} workspace set to "${rootName}" (tools: ${tools.join(", ") || "none"}; mcp: ${mcpServers.join(", ") || "none"}${skillsNote})`,
      );
      return;
    }
    case "clear-channel-workspace": {
      const channelId = mattermostId(args[0], "channelId");
      const cfg = loadCfg({ requireBotToken: false });
      new WorkspaceStore(cfg.dataDir).clear(channelId);
      console.log(`channel ${channelId} workspace cleared`);
      return;
    }
    case "set-role":
    case "remove-role": {
      const teamRef = nonEmpty(args[0], "team");
      const username = mmUsername(args[1], "username");
      const roleRaw = nonEmpty(args[2], "role");
      const role = normalizeRole(roleRaw);
      if (role === null) fail(`"${roleRaw}" is not a valid role name (1-32 chars: letters/digits/spaces/_/-)`);
      const { mm, project } = await liveDeps();
      const team = await resolveTeam(mm, teamRef);
      const user = await mm.getUserByUsername(username);
      if (user === undefined) fail(`no Mattermost user named "@${username}"`);
      if (command === "set-role") {
        if (user.is_bot === true) fail("bots cannot hold stakeholder roles");
        // Everything after <role> is the description (so it needs no shell quoting to span words).
        // Same neutralization as the chat role_set path (ops.ts): collapse whitespace, cap the
        // length on the pre-defang form, then defang @channel/@all/@here — the description renders
        // into every team prompt and can be echoed back by the model into a trusted bot post.
        const collapsedDesc = collapseStakeholderText(args.slice(3).join(" "));
        if (collapsedDesc.length > MAX_ROLE_DESCRIPTION_CHARS) {
          fail(`role description must be at most ${MAX_ROLE_DESCRIPTION_CHARS} characters`);
        }
        const description = defangGroupMentions(collapsedDesc);
        const existingDescription = project.getRoleDescription(team.id, role);
        // Same rule the chat role_set enforces: a role nobody has described yet must come with its
        // zone of responsibility — it renders into every team prompt and routes ask_stakeholders.
        if (existingDescription === undefined && description === "") {
          fail(
            `the "${role}" role has no description yet — describe its zone of responsibility:\n` +
              `  npm run admin -- set-role ${teamRef} ${username} "${role}" <what decisions this role owns>`,
          );
        }
        // Team-scoped roles must go to a team member (same invariant the chat role_set enforces),
        // else the holder can never be asked and would be @mentioned in a team they can't see.
        // remove-role stays unguarded so a stale grant from someone who left can be cleaned up.
        const onTeam = await mm.isTeamMember(team.id, user.id).catch(() => false);
        if (!onTeam) fail(`@${user.username} is not a member of team "${team.display_name}" — stakeholder roles are team-scoped`);
        // Say what actually happened (created vs already-held, description set vs updated) — an
        // unquoted multi-word role silently splits into role + description, and this echo is how
        // the operator notices "release" was created instead of "release manager" being updated.
        const alreadyHeld = project.userHasRole(team.id, user.id, role);
        project.assignRole(team.id, user.id, user.username, role);
        if (description !== "") project.setRoleDescription(team.id, role, description);
        const holdNote = alreadyHeld ? "already held" : "now holds";
        const newRoleNote = existingDescription === undefined ? " (NEW role)" : "";
        const descNote =
          description !== ""
            ? existingDescription !== undefined
              ? ` — description updated: ${description}`
              : ` — owns: ${description}`
            : "";
        console.log(`@${user.username} ${holdNote} the "${role}" role${newRoleNote} on team "${team.display_name}"${descNote}`);
      } else {
        if (!project.removeRole(team.id, user.id, role)) {
          fail(`@${user.username} does not hold the "${role}" role on team "${team.display_name}"`);
        }
        console.log(`removed the "${role}" role from @${user.username} on team "${team.display_name}"`);
      }
      return;
    }
    case "list-roles": {
      const teamRef = nonEmpty(args[0], "team");
      const { mm, project } = await liveDeps();
      const team = await resolveTeam(mm, teamRef);
      const roles = project.listRoles(team.id);
      console.log(`stakeholder roles on team "${team.display_name}" (${team.id}):`);
      if (roles.length === 0) {
        console.log("  (none assigned)");
        return;
      }
      // Descriptions may be model-relayed text (chat role_set) — sanitize before the TTY, like tasks.
      // hasOwn: role names are semi-trusted keys; a role named "constructor" must resolve to its
      // OWN row or nothing, never to something inherited from Object.prototype.
      const descriptions = project.listRoleDescriptions(team.id);
      for (const r of roles) {
        const desc = Object.hasOwn(descriptions, r.role) ? descriptions[r.role] : undefined;
        const note = desc !== undefined && desc !== "" ? ` — owns: ${sanitizeForTerminal(desc)}` : " — (no description)";
        console.log(`  ${r.role}: @${r.username} (${r.userId})${note}`);
      }
      return;
    }
    case "list-tasks": {
      const teamRef = nonEmpty(args[0], "team");
      const { mm, project } = await liveDeps();
      const team = await resolveTeam(mm, teamRef);
      const tasks = project.listAllTasks(team.id);
      console.log(`project tasks on team "${team.display_name}" (${team.id}):`);
      if (tasks.length === 0) console.log("  (none)");
      // Task titles/details and question text originate from channel content (LLM-emitted,
      // validated only as bounded strings) — sanitize before echoing to the operator's TTY.
      for (const t of tasks) {
        const deps = t.dependsOn.length > 0 ? ` deps=[${t.dependsOn.join(", ")}]` : "";
        const detail = t.detail !== "" ? ` — ${sanitizeForTerminal(t.detail)}` : "";
        console.log(`  ${t.position}. [${t.id}] ${sanitizeForTerminal(t.title)} — ${t.status}${deps}${detail}`);
      }
      const pending = project.pendingForTeam(team.id);
      console.log(`pending stakeholder questions: ${pending.length === 0 ? "(none)" : ""}`);
      for (const q of pending) {
        console.log(
          `  [${q.id}] ${sanitizeForTerminal(q.role)} in channel ${q.channelId}: ` +
            `"${sanitizeForTerminal(q.question)}" (asked for @${sanitizeForTerminal(q.askedByUsername)})`,
        );
      }
      return;
    }
    case "set-task-status": {
      const teamRef = nonEmpty(args[0], "team");
      const taskId = nonEmpty(args[1], "taskId");
      const statusRaw = nonEmpty(args[2], "status").trim().toLowerCase();
      if (!isTaskStatus(statusRaw)) {
        fail(`status must be one of: ${TASK_STATUSES.join(", ")}`);
      }
      const { mm, project } = await liveDeps();
      const team = await resolveTeam(mm, teamRef);
      // Writes straight through the store — deliberately bypassing ops.ts's owner-confirmation guard,
      // which is exactly why this is operator-only (CLI/hand-edit, never a chat op). This is the
      // escape hatch when a task's owner can no longer confirm closure (left the team, etc.).
      const updated = project.updateTask(team.id, taskId, { status: statusRaw });
      if (updated === undefined) {
        fail(`no task with id "${taskId}" on team "${team.display_name}" (${team.id})`);
      }
      console.log(`task [${updated.id}] "${sanitizeForTerminal(updated.title)}" is now ${updated.status}`);
      return;
    }
    default: {
      const simple = command !== undefined ? SIMPLE_COMMANDS[command] : undefined;
      if (simple === undefined) {
        console.error(USAGE);
        process.exit(1);
      }
      const values = simple.args.map((spec, i) => spec.validate(args[i], spec.label));
      console.log(simple.run(localAdmin(), values));
    }
  }
}

// Only run when this file is the executed entry point (`node src/admin-cli.ts ...`),
// not when it's imported by tests — importing must never call process.exit().
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`fatal: ${errMessage(err)}`);
    process.exit(1);
  });
}
