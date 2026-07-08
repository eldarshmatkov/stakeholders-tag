// Operator-only admin/system-prompt store: DATA_DIR/admin.json.
//
// This is a categorically different, fully-trusted layer from memory.ts's
// semi-trusted, chat-settable "curated notes". Nothing in this file is ever
// settable by the LLM: there is deliberately no admin_* op in ops.ts /
// prompt.ts, and no code path lets channel content reach this store. The
// only way to change it is the admin CLI (admin-cli.ts) or hand-editing the
// JSON file directly.
//
// Read fresh from disk on every `get()` call — same precedent as memory.ts —
// so admin-cli edits apply live without restarting the bot.
//
// CHANNEL_POLICY / ALLOWED_CHANNELS / ALLOWED_TEAMS / GLOBAL_INSTRUCTIONS env
// vars (see config.ts) are a FIRST-RUN-ONLY convenience: they seed admin.json
// if it does not exist yet. Once the file exists it is the sole source of
// truth; those env vars are ignored on every subsequent boot.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonOr } from "./state.ts";

export type ChannelPolicy = "open" | "allowlist";

export interface AdminConfig {
  channelPolicy: ChannelPolicy;
  allowedChannels: string[];
  allowedTeams: string[];
  globalInstructions: string;
  channelInstructions: Record<string, string>;
}

/** First-run-only seed values, sourced from env vars by config.ts (raw/unvalidated). */
export interface AdminBootstrap {
  channelPolicy: string;
  allowedChannels: string[];
  allowedTeams: string[];
  globalInstructions: string;
}

const DEFAULT_ADMIN: AdminConfig = {
  channelPolicy: "open",
  allowedChannels: [],
  allowedTeams: [],
  globalInstructions: "",
  channelInstructions: {},
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Coerce an arbitrary parsed channelPolicy value into a valid ChannelPolicy.
 * Fails CLOSED, not open: only the exact strings "open" and "allowlist" pass
 * through unchanged. Anything else (a typo, wrong case, or a missing/corrupt
 * field in an otherwise-parseable admin.json) is treated as "allowlist" — an
 * unrecognized policy must never be silently interpreted as fully permissive.
 */
function sanitizeChannelPolicy(value: unknown): ChannelPolicy {
  if (value === "open") return "open";
  return "allowlist";
}

/** Coerce arbitrary parsed JSON (or a bootstrap seed) into a well-formed AdminConfig. */
function sanitize(parsed: Partial<AdminConfig>): AdminConfig {
  const raw = parsed.channelInstructions;
  const channelInstructions: Record<string, string> = {};
  if (raw !== null && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") channelInstructions[k] = v;
    }
  }
  return {
    channelPolicy: sanitizeChannelPolicy(parsed.channelPolicy),
    allowedChannels: stringArray(parsed.allowedChannels),
    allowedTeams: stringArray(parsed.allowedTeams),
    globalInstructions: typeof parsed.globalInstructions === "string" ? parsed.globalInstructions : "",
    channelInstructions,
  };
}

// ---------------------------------------------------------------------------
// Effective-allowed resolution — pure, unit-testable without bot.ts wiring.
// ---------------------------------------------------------------------------

export interface ChannelAllowedArgs {
  policy: ChannelPolicy;
  /** True for DMs AND group messages ("D"/"G") — both are always exempt from channelPolicy regardless of policy. */
  isDm: boolean;
  channelId: string;
  /** "" for DMs/group messages; a real team_id for O/P channels. */
  teamId: string;
  allowedChannels: string[];
  allowedTeams: string[];
}

/** True when the bot may operate in this channel under the current admin policy. */
export function resolveChannelAllowed(args: ChannelAllowedArgs): boolean {
  if (args.isDm) return true;
  if (args.policy === "open") return true;
  return args.allowedChannels.includes(args.channelId) || args.allowedTeams.includes(args.teamId);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class AdminStore {
  private file: string;

  constructor(dataDir: string, bootstrap?: AdminBootstrap) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "admin.json");
    // First-run seed only: never overwrites an existing admin.json.
    if (!existsSync(this.file) && bootstrap !== undefined) {
      // Fail CLOSED on a malformed CHANNEL_POLICY, exactly as sanitizeChannelPolicy does for
      // admin.json: only the literal "open" opens the bot up; a typo like "allow_list" resolves to
      // "allowlist", never silently to fully-permissive "open". (Unset seeds "open" — see config.ts.)
      const seeded = sanitize({
        channelPolicy: sanitizeChannelPolicy(bootstrap.channelPolicy.trim().toLowerCase()),
        allowedChannels: bootstrap.allowedChannels,
        allowedTeams: bootstrap.allowedTeams,
        globalInstructions: bootstrap.globalInstructions,
      });
      atomicWriteJson(this.file, seeded);
    }
  }

  /** Read fresh every call (memory.ts precedent) so admin-cli edits apply live, no restart needed. */
  get(): AdminConfig {
    return sanitize(readJsonOr<Partial<AdminConfig>>(this.file, DEFAULT_ADMIN));
  }

  private persist(cfg: AdminConfig): void {
    atomicWriteJson(this.file, cfg);
  }

  setPolicy(policy: ChannelPolicy): void {
    const cfg = this.get();
    cfg.channelPolicy = policy;
    this.persist(cfg);
  }

  allowChannel(channelId: string): void {
    const cfg = this.get();
    if (!cfg.allowedChannels.includes(channelId)) cfg.allowedChannels.push(channelId);
    this.persist(cfg);
  }

  denyChannel(channelId: string): void {
    const cfg = this.get();
    cfg.allowedChannels = cfg.allowedChannels.filter((c) => c !== channelId);
    this.persist(cfg);
  }

  allowTeam(teamId: string): void {
    const cfg = this.get();
    if (!cfg.allowedTeams.includes(teamId)) cfg.allowedTeams.push(teamId);
    this.persist(cfg);
  }

  denyTeam(teamId: string): void {
    const cfg = this.get();
    cfg.allowedTeams = cfg.allowedTeams.filter((t) => t !== teamId);
    this.persist(cfg);
  }

  setGlobalInstructions(text: string): void {
    const cfg = this.get();
    cfg.globalInstructions = text;
    this.persist(cfg);
  }

  clearGlobalInstructions(): void {
    this.setGlobalInstructions("");
  }

  setChannelInstructions(channelId: string, text: string): void {
    const cfg = this.get();
    cfg.channelInstructions[channelId] = text;
    this.persist(cfg);
  }

  clearChannelInstructions(channelId: string): void {
    const cfg = this.get();
    delete cfg.channelInstructions[channelId];
    this.persist(cfg);
  }
}
