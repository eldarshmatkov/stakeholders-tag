// Named model presets: admin-bound name -> {model?, call params?} bundles that anyone can
// reference as a leading `@<name>` for a SAME-TURN, one-message-only override (bot.ts's
// findPresetReference — a deterministic daemon parse, never a model-emitted op), e.g.
// `@grok-hard` = grok + high reasoning. Binding is admin-gated (ops.ts preset_set, live
// system_admin re-check) or operator CLI (admin-cli.ts set-preset); the store is presets.json.
//
// CallParams is the ONE call-parameter bundle: `variant` rides the opencode argv (`--variant`),
// the rest become agent-level passthrough keys in the per-call OPENCODE_CONFIG (opencode merges
// agent config over per-model provider options — verified against opencode docs 2026-07-16).
// The claude backend supports none of these (Backend.supportsCallParams = false): preset_set
// rejects params there, and ClaudeBackend.complete() throws as a backstop for a hand-edited store.
//
// Trust posture: values are validated on WRITE (op/CLI) and RE-validated on USE
// (resolvePresetForUse) because presets.json is hand-editable — and the backend argv/config
// builders validate a third time (an unvalidated variant like "-f" would be yargs-parsed as a
// flag; Infinity JSON-serializes to null). Enum-only string values keep every layer trivially safe.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonOr } from "./state.ts";

/** Reasoning-effort values accepted for `variant`/`reasoningEffort` — the union of opencode's
 * built-in variant names (OpenAI none…xhigh; Anthropic high/max). The two keys FAIL DIFFERENTLY
 * on a level the model doesn't support (verified live, opencode 1.17.18 + gpt-5.4-mini):
 * `reasoningEffort` passes through to the provider API, which rejects it EXPLICITLY (400 → the
 * daemon's ❌ reply); `--variant` with a name the model's variant catalog doesn't define is
 * SILENTLY IGNORED (exit 0, default effort — the footer still shows the requested variant).
 * Operators who need loud failure should bind `reasoningEffort`, not `variant`. */
export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const VERBOSITY_LEVELS = ["low", "medium", "high"] as const;

/** Every preset renders into every system prompt (prompt.ts's Model presets section) — keep small. */
export const MAX_PRESETS = 20;
export const MAX_PRESET_DESCRIPTION_CHARS = 500;

/** The built-in preset: `@chat` = the daemon's default model with no extra params (also the
 * opencode agent name every call runs as — OPENCODE_AGENT). */
export const BUILTIN_PRESET_NAME = "chat";

/** Names a preset may never take: "chat" is the built-in; opencode deep-merges a config agent
 * with a same-name BUILT-IN agent (build/plan/general/explore + hidden system agents) — semantics
 * we have not verified live, so reserve them all rather than find out in production; and
 * Mattermost's GROUP MENTIONS (channel/all/here) — a preset named "channel" would hijack every
 * "@channel …" announcement into a preset turn AND put a raw, un-defanged @channel into
 * daemon-authored posts (footer, ❌ declines), mass-pinging the channel (adversarial review). */
export const RESERVED_PRESET_NAMES = [
  BUILTIN_PRESET_NAME,
  "build",
  "plan",
  "general",
  "explore",
  "compaction",
  "title",
  "summary",
  "channel",
  "all",
  "here",
];

/**
 * Model call parameters a preset can carry. `variant` selects an opencode per-model variant via
 * `--variant` (argv); the other four are agent-level provider-passthrough config keys. All
 * optional — a preset may pin only a model, only params, or both.
 */
export interface CallParams {
  variant?: string;
  reasoningEffort?: string;
  textVerbosity?: string;
  temperature?: number;
  top_p?: number;
}

/** A stored preset row (presets.json, keyed by normalized name). */
export interface StoredPreset {
  /** A RESOLVED allowed-model id (preset_set/CLI store the resolveModel output, never the raw
   * alias) — re-checked against the live allowlist on every use. */
  model?: string;
  params?: CallParams;
  /** Neutralized on write (collapse/cap/defang — the role-description treatment); rendered into
   * every system prompt and CLI listing. */
  description?: string;
}

const PARAM_KEYS = ["variant", "reasoningEffort", "textVerbosity", "temperature", "top_p"] as const;

/**
 * Normalize a preset name for storage/lookup: trimmed, lowercased, and shape-checked. The shape
 * must survive three contexts unescaped — an opencode config agent key, a `--agent`/`--variant`-
 * adjacent argv value, and a chat `@word` token — so it is deliberately strict: no `*` (opencode
 * permission keys are patterns), no `(`/`)` (claude argv scoping), no leading `-` (yargs flag),
 * no spaces/`@`. Returns null when the name can't be normalized to that shape.
 */
export function normalizePresetName(name: string): string | null {
  const trimmed = name.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(trimmed) ? trimmed : null;
}

/**
 * Validate an unknown value as CallParams. Unknown keys REJECT (a typo like "temprature" must be
 * a loud error, not a silently-ignored knob); enum strings and finite [0,1] numbers only.
 * Returns a FRESH object holding exactly the known keys, so a validated result never carries
 * prototype surprises from a hand-edited store.
 */
export function validateCallParams(value: unknown): { ok: true; params: CallParams } | { ok: false; reason: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "params must be an object" };
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(PARAM_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: `unknown param "${key}" (supported: ${PARAM_KEYS.join(", ")})` };
    }
  }
  const params: CallParams = {};
  const enumCheck = (key: "variant" | "reasoningEffort" | "textVerbosity", allowed: readonly string[]): string | null => {
    const v = raw[key];
    if (v === undefined) return null;
    if (typeof v !== "string" || !allowed.includes(v)) {
      return `${key} must be one of: ${allowed.join(", ")}`;
    }
    params[key] = v;
    return null;
  };
  const numCheck = (key: "temperature" | "top_p"): string | null => {
    const v = raw[key];
    if (v === undefined) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      return `${key} must be a number between 0 and 1`;
    }
    params[key] = v;
    return null;
  };
  const problem =
    enumCheck("variant", EFFORT_LEVELS) ??
    enumCheck("reasoningEffort", EFFORT_LEVELS) ??
    enumCheck("textVerbosity", VERBOSITY_LEVELS) ??
    numCheck("temperature") ??
    numCheck("top_p");
  if (problem !== null) return { ok: false, reason: problem };
  return { ok: true, params };
}

/** True when at least one call param is actually set. */
export function hasAnyParam(params: CallParams | undefined): boolean {
  if (params === undefined) return false;
  return PARAM_KEYS.some((k) => params[k] !== undefined);
}

/** Human-readable one-liner for footers, confirmations, and CLI listings ("variant=high, temperature=0.2"). */
export function describeCallParams(params: CallParams | undefined): string {
  if (params === undefined) return "";
  return PARAM_KEYS.filter((k) => params[k] !== undefined)
    .map((k) => `${k}=${String(params[k])}`)
    .join(", ");
}

/** Shape-check one stored row (presets.json is hand-editable — malformed rows are dropped at
 * read, never a per-turn TypeError; sessions.ts posture). */
function isValidStoredPreset(key: string, value: unknown): value is StoredPreset {
  if (normalizePresetName(key) !== key || RESERVED_PRESET_NAMES.includes(key)) return false;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as StoredPreset;
  if (row.model !== undefined && (typeof row.model !== "string" || row.model.trim() === "")) return false;
  if (row.params !== undefined && !validateCallParams(row.params).ok) return false;
  if (row.description !== undefined && typeof row.description !== "string") return false;
  // A row with neither model nor params does nothing — same substance rule preset_set enforces.
  return row.model !== undefined || hasAnyParam(row.params);
}

/**
 * Durable preset registry (DATA_DIR/presets.json). WorkspaceStore pattern, NOT StateStore: the
 * daemon and the admin CLI both write, so every read is fresh from disk (live edits, no restart)
 * and every mutation is a full atomic rewrite.
 */
export class PresetStore {
  private file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "presets.json");
  }

  private data(): Record<string, StoredPreset> {
    const raw = readJsonOr<Record<string, unknown>>(this.file, {});
    const valid: Record<string, StoredPreset> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (isValidStoredPreset(key, value)) valid[key] = value;
    }
    return valid;
  }

  /** Read fresh every call — CLI or op writes apply live, no restart needed. */
  get(name: string): StoredPreset | undefined {
    return this.data()[name];
  }

  /** `name` must already be normalized (callers run normalizePresetName first). */
  set(name: string, preset: StoredPreset): void {
    const data = this.data();
    data[name] = preset;
    atomicWriteJson(this.file, data);
  }

  remove(name: string): boolean {
    const data = this.data();
    if (data[name] === undefined) return false;
    delete data[name];
    atomicWriteJson(this.file, data);
    return true;
  }

  list(): Record<string, StoredPreset> {
    return this.data();
  }

  /** Bound preset names, sorted — the candidate set for chat `@<name>` references. */
  names(): string[] {
    return Object.keys(this.data()).sort();
  }

  count(): number {
    return Object.keys(this.data()).length;
  }
}

/** A use-ready preset: what bot.ts hands the backend call for one `@<name>` turn. */
export interface ResolvedPreset {
  name: string;
  /** Allowlist-resolved model id when the preset pins one; undefined = keep the turn's model. */
  model?: string;
  params?: CallParams;
}

/**
 * Use-time re-validation of a preset reference (the stored row is external input — hand-editable
 * JSON, and the allowlist/backend may have changed since binding). Every failure is an explicit
 * decline reason for the channel; NEVER a silent fallback to the default model — the user asked
 * for a specific configuration and must know they didn't get it.
 */
export function resolvePresetForUse(
  name: string,
  stored: StoredPreset | undefined,
  opts: {
    defaultModel: string;
    /** Bound to the live allowlist+aliases (ops.ts's resolveModel). */
    resolveModel: (nameOrAlias: string) => string | null;
    backendSupportsCallParams: boolean;
  },
): { ok: true; preset: ResolvedPreset } | { ok: false; reason: string } {
  const normalized = normalizePresetName(name);
  if (normalized === null) return { ok: false, reason: `"${name}" is not a valid preset name` };
  if (normalized === BUILTIN_PRESET_NAME) {
    // Built-in: the daemon's default model, no params — a one-message escape from a thread's
    // model override back to stock behavior.
    return { ok: true, preset: { name: normalized, model: opts.defaultModel } };
  }
  if (stored === undefined) {
    return { ok: false, reason: `no preset named "@${normalized}" — an admin can bind one with preset_set or the admin CLI` };
  }
  const preset: ResolvedPreset = { name: normalized };
  if (stored.model !== undefined) {
    const model = opts.resolveModel(stored.model);
    if (model === null) {
      return {
        ok: false,
        reason: `preset "@${normalized}" points at model "${stored.model}", which is not on the current allowlist — an admin can rebind it`,
      };
    }
    preset.model = model;
  }
  if (stored.params !== undefined) {
    const validated = validateCallParams(stored.params);
    if (!validated.ok) {
      return { ok: false, reason: `preset "@${normalized}" has invalid params (${validated.reason}) — an admin can rebind it` };
    }
    if (hasAnyParam(validated.params)) {
      if (!opts.backendSupportsCallParams) {
        return {
          ok: false,
          reason: `preset "@${normalized}" carries call params, which the active backend does not support`,
        };
      }
      preset.params = validated.params;
    }
  }
  if (preset.model === undefined && preset.params === undefined) {
    return { ok: false, reason: `preset "@${normalized}" sets neither a model nor params — an admin can rebind or remove it` };
  }
  return { ok: true, preset };
}
