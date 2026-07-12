import { test } from "node:test";
import assert from "node:assert/strict";
import { boolOr, loadConfig, parseWorkspaceRoots, ConfigError } from "./config.ts";

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { DATA_DIR: "./data-test", ...overrides };
}

test("loadConfig: throws ConfigError when BOT_TOKEN is unset by default", () => {
  assert.throws(() => loadConfig(baseEnv()), ConfigError);
});

test("loadConfig: requireBotToken:false allows an empty BOT_TOKEN (admin-cli local commands)", () => {
  const cfg = loadConfig(baseEnv(), { requireBotToken: false });
  assert.equal(cfg.botToken, "");
  assert.equal(cfg.dataDir, "./data-test");
  // Everything else still parses normally.
  assert.deepEqual(cfg.adminBootstrap, {
    channelPolicy: "open",
    allowedChannels: [],
    allowedTeams: [],
    globalInstructions: "",
  });
});

test("loadConfig: requireBotToken:false still validates a set BOT_TOKEN normally", () => {
  const cfg = loadConfig(baseEnv({ BOT_TOKEN: " abc123 " }), { requireBotToken: false });
  assert.equal(cfg.botToken, "abc123");
});

test("loadConfig: workspace ceiling defaults to fully off (empty roots/tools, no catalog file)", () => {
  const cfg = loadConfig(baseEnv(), { requireBotToken: false });
  assert.deepEqual(cfg.workspaceRoots, {});
  assert.deepEqual(cfg.workspaceAllowedTools, []);
  assert.equal(cfg.workspaceMcpCatalogFile, undefined);
  assert.equal(cfg.workspaceTimeoutSec, cfg.botTimeoutSec, "falls back to BOT_TIMEOUT_SEC by default");
});

test("loadConfig: WORKSPACE_TIMEOUT_SEC overrides the BOT_TIMEOUT_SEC fallback independently", () => {
  const cfg = loadConfig(baseEnv({ BOT_TIMEOUT_SEC: "60", WORKSPACE_TIMEOUT_SEC: "600" }), { requireBotToken: false });
  assert.equal(cfg.botTimeoutSec, 60);
  assert.equal(cfg.workspaceTimeoutSec, 600);
});

test("parseWorkspaceRoots: parses name:/abs/path pairs; empty input is an empty ceiling (feature off)", () => {
  assert.deepEqual(parseWorkspaceRoots(undefined), {});
  assert.deepEqual(parseWorkspaceRoots(""), {});
  assert.deepEqual(parseWorkspaceRoots("app-a:/srv/repos/app-a,app-b:/srv/repos/app-b"), {
    "app-a": "/srv/repos/app-a",
    "app-b": "/srv/repos/app-b",
  });
});

test("parseWorkspaceRoots: fails loud (ConfigError) on malformed entries — an operator mistake, not silently dropped", () => {
  assert.throws(() => parseWorkspaceRoots("no-colon-here"), ConfigError);
  assert.throws(() => parseWorkspaceRoots("app-a:"), ConfigError); // missing path
  assert.throws(() => parseWorkspaceRoots(":/srv/repos/app-a"), ConfigError); // missing name
  assert.throws(() => parseWorkspaceRoots("app a:/srv/repos/app-a"), ConfigError); // space in name
  assert.throws(() => parseWorkspaceRoots("app-a:relative/path"), ConfigError); // not absolute
});

test("boolOr: truthy/falsy spellings, fallback on garbage/absent", () => {
  assert.equal(boolOr(undefined, true), true);
  assert.equal(boolOr(undefined, false), false);
  for (const v of ["true", "TRUE", "1", "yes", "on"]) assert.equal(boolOr(v, false), true, v);
  for (const v of ["false", "False", "0", "no", "off"]) assert.equal(boolOr(v, true), false, v);
  assert.equal(boolOr("banana", true), true);
  assert.equal(boolOr("banana", false), false);
});

test("loadConfig: session/attachment settings default on with sane caps, and parse overrides", () => {
  const base = { BOT_TOKEN: "t" };
  const cfg = loadConfig({ ...base } as NodeJS.ProcessEnv);
  assert.equal(cfg.sessionsEnabled, true);
  assert.equal(cfg.attachmentsEnabled, true);
  assert.equal(cfg.attachmentMaxBytes, 10 * 1024 * 1024);
  assert.equal(cfg.attachmentMaxFiles, 8);

  const overridden = loadConfig({
    ...base,
    SESSIONS_ENABLED: "false",
    ATTACHMENTS_ENABLED: "off",
    ATTACHMENT_MAX_MB: "2",
    ATTACHMENT_MAX_FILES: "3",
  } as NodeJS.ProcessEnv);
  assert.equal(overridden.sessionsEnabled, false);
  assert.equal(overridden.attachmentsEnabled, false);
  assert.equal(overridden.attachmentMaxBytes, 2 * 1024 * 1024);
  assert.equal(overridden.attachmentMaxFiles, 3);
});

test("loadConfig: malformed int env vars fail LOUD — a tightened cap must never silently relax to a looser default", () => {
  const base = { BOT_TOKEN: "t" };
  // The regression: ATTACHMENT_MAX_MB=0.5 parsed to 0 (< min) and silently became the 10MB
  // default — 20x LOOSER than what the operator asked for. Same for MAX_FILES=0 -> 8.
  assert.throws(() => loadConfig({ ...base, ATTACHMENT_MAX_MB: "0.5" } as NodeJS.ProcessEnv), ConfigError);
  assert.throws(() => loadConfig({ ...base, ATTACHMENT_MAX_FILES: "0" } as NodeJS.ProcessEnv), ConfigError);
  assert.throws(() => loadConfig({ ...base, BOT_TIMEOUT_SEC: "banana" } as NodeJS.ProcessEnv), ConfigError);
  assert.throws(() => loadConfig({ ...base, THREAD_WINDOW: "-5" } as NodeJS.ProcessEnv), ConfigError);
  // The error names the offending variable so the operator knows what to fix.
  assert.throws(() => loadConfig({ ...base, ATTACHMENT_MAX_MB: "0.5" } as NodeJS.ProcessEnv), /ATTACHMENT_MAX_MB/);

  // Absent/empty still fall back (unset is not a mistake), and 0 stays valid where 0 = off.
  assert.equal(loadConfig({ ...base, ATTACHMENT_MAX_MB: " " } as NodeJS.ProcessEnv).attachmentMaxBytes, 10 * 1024 * 1024);
  assert.equal(loadConfig({ ...base, NUDGE_AFTER_MINUTES: "0" } as NodeJS.ProcessEnv).nudgeAfterMinutes, 0);
});
