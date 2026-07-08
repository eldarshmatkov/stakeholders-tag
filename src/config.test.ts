import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseWorkspaceRoots, ConfigError } from "./config.ts";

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
