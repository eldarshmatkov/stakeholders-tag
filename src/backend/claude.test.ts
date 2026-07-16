import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeBackend,
  buildClaudeArgv,
  workspaceAllowedTools,
  parseClaudeEnvelope,
  buildWorkspaceSettingsJson,
  isSessionShapedCliError,
} from "./claude.ts";
import type { WorkspaceInvocation } from "./types.ts";
import { Logger } from "../log.ts";

/** Read the value that follows `flag` in an argv, or undefined if the flag is absent. */
function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

test("buildClaudeArgv: no workspace -> tool-less path, no permission-mode / allowedTools / mcp-config", () => {
  const argv = buildClaudeArgv({ model: "claude-opus-4-8", system: "sys" });
  assert.equal(valueAfter(argv, "--tools"), ""); // --tools "" — nothing granted
  assert.equal(argv.includes("--permission-mode"), false);
  assert.equal(argv.includes("--allowedTools"), false);
  assert.equal(argv.includes("--mcp-config"), false);
  assert.equal(argv.includes("--setting-sources"), false);
  assert.equal(valueAfter(argv, "--model"), "claude-opus-4-8");
});

test("buildClaudeArgv: tools-only grant -> allowedTools has the tools, dontAsk set", () => {
  const ws: WorkspaceInvocation = { cwd: "/srv/app", tools: ["Read", "Bash(git *)"], mcpServerNames: [] };
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: ws });
  // --tools gets the bare name (scoped suffix stripped); --allowedTools keeps the scoped pattern.
  assert.equal(valueAfter(argv, "--tools"), "Read,Bash");
  assert.equal(valueAfter(argv, "--allowedTools"), "Read,Bash(git *)");
  assert.equal(valueAfter(argv, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(argv, "--setting-sources"), "project");
});

test("buildClaudeArgv: MCP-ONLY grant still gets dontAsk and an mcp__ allow pattern (regression)", () => {
  // The bug: dontAsk was pushed only when tools.length > 0, so an MCP-only grant ran in the CLI's
  // default permission mode (hang/deny) with the MCP tools never allow-listed.
  const ws: WorkspaceInvocation = {
    cwd: "/srv/app",
    tools: [],
    mcpServerNames: ["jira"],
    mcpConfigJson: JSON.stringify({ mcpServers: { jira: { type: "stdio", command: "jira-mcp" } } }),
  };
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: ws });
  assert.equal(valueAfter(argv, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(argv, "--allowedTools"), "mcp__jira");
  assert.equal(argv.includes("--mcp-config"), true);
});

test("buildClaudeArgv: tools + MCP grant -> allowedTools carries both tools and mcp__ prefixes", () => {
  const ws: WorkspaceInvocation = {
    cwd: "/srv/app",
    tools: ["Read"],
    mcpServerNames: ["github"],
    mcpConfigJson: JSON.stringify({ mcpServers: { github: { type: "stdio", command: "gh-mcp" } } }),
  };
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: ws });
  assert.equal(valueAfter(argv, "--allowedTools"), "Read,mcp__github");
  assert.equal(valueAfter(argv, "--permission-mode"), "dontAsk");
});

test("workspaceAllowedTools: undefined workspace -> empty; combines tools and mcp prefixes", () => {
  assert.deepEqual(workspaceAllowedTools(undefined), []);
  assert.deepEqual(
    workspaceAllowedTools({ cwd: "/x", tools: ["Read"], mcpServerNames: ["a", "b"] }),
    ["Read", "mcp__a", "mcp__b"],
  );
});

test("buildWorkspaceSettingsJson: always disables bundled skills; allowlist turns off catalog-minus-grant", () => {
  const catalog = ["analytics", "ship-feature", "deploy"];

  // No allowlist (skills undefined) -> only bundled skills removed, no skillOverrides key.
  const noList = buildWorkspaceSettingsJson({ cwd: "/x", tools: ["Skill"], mcpServerNames: [] }, catalog);
  assert.deepEqual(JSON.parse(noList), { disableBundledSkills: true });

  // Allowlist [analytics] -> everything else in the catalog off.
  const allow = buildWorkspaceSettingsJson({ cwd: "/x", tools: ["Skill"], mcpServerNames: [], skills: ["analytics"] }, catalog);
  assert.deepEqual(JSON.parse(allow), {
    disableBundledSkills: true,
    skillOverrides: { "ship-feature": "off", deploy: "off" },
  });

  // Empty allowlist -> ALL catalog skills off.
  const none = buildWorkspaceSettingsJson({ cwd: "/x", tools: ["Skill"], mcpServerNames: [], skills: [] }, catalog);
  assert.deepEqual(JSON.parse(none), {
    disableBundledSkills: true,
    skillOverrides: { analytics: "off", "ship-feature": "off", deploy: "off" },
  });
});

test("buildClaudeArgv: workspace call with settingsJson passes --settings after --setting-sources project", () => {
  const ws: WorkspaceInvocation = { cwd: "/x", tools: ["Read", "Skill"], mcpServerNames: [], skills: ["analytics"] };
  const settingsJson = buildWorkspaceSettingsJson(ws, ["analytics", "ship-feature"]);
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: ws, settingsJson });
  const ss = argv.indexOf("--setting-sources");
  const settings = argv.indexOf("--settings");
  assert.ok(ss > -1 && settings > ss, "--settings present and after --setting-sources");
  assert.equal(argv[settings + 1], settingsJson);
  assert.match(argv[settings + 1], /ship-feature":"off"/);

  // Tool-less path never gets --settings.
  const plain = buildClaudeArgv({ model: "m", system: "s" });
  assert.equal(plain.includes("--settings"), false);
});

test("parseClaudeEnvelope: prefers structured_output, then result-as-JSON, then plain text", () => {
  const structured = parseClaudeEnvelope(JSON.stringify({ structured_output: { reply: "hi", ops: [] } }));
  assert.deepEqual(structured, { reply: "hi", ops: [] });

  const asJson = parseClaudeEnvelope(JSON.stringify({ result: JSON.stringify({ reply: "yo", ops: [] }) }));
  assert.deepEqual(asJson, { reply: "yo", ops: [] });

  const plain = parseClaudeEnvelope(JSON.stringify({ result: "just text" }));
  assert.deepEqual(plain, { reply: "just text", ops: [] });
});

// ---------------------------------------------------------------------------
// Sessions + attachments (verified live against claude CLI 2.1.207 — see
// docs/DESIGN.md): --session-id/--resume are mutually exclusive with
// --no-session-persistence; the attachments Read grant needs the "//" prefix.
// ---------------------------------------------------------------------------

test("buildClaudeArgv: no session -> --no-session-persistence exactly as before (byte-identical default path)", () => {
  const argv = buildClaudeArgv({ model: "m", system: "s" });
  assert.ok(argv.includes("--no-session-persistence"));
  assert.equal(argv.includes("--session-id"), false);
  assert.equal(argv.includes("--resume"), false);
});

test("buildClaudeArgv: session create/resume replace --no-session-persistence", () => {
  const created = buildClaudeArgv({ model: "m", system: "s", session: { createId: "uuid-1" } });
  assert.equal(valueAfter(created, "--session-id"), "uuid-1");
  assert.equal(created.includes("--no-session-persistence"), false);
  assert.equal(created.includes("--resume"), false);

  const resumed = buildClaudeArgv({ model: "m", system: "s", session: { resumeId: "uuid-2" } });
  assert.equal(valueAfter(resumed, "--resume"), "uuid-2");
  assert.equal(resumed.includes("--no-session-persistence"), false);
  assert.equal(resumed.includes("--session-id"), false);
});

test("buildClaudeArgv: attachmentsDir grants Read scoped with the // absolute-path prefix + dontAsk", () => {
  const argv = buildClaudeArgv({ model: "m", system: "s", attachmentsDir: "/data/attachments/root1" });
  assert.equal(valueAfter(argv, "--tools"), "Read");
  // Permission rules treat "/x" as project-relative; an absolute path needs "//" (verified live:
  // a single slash silently denies every read).
  assert.equal(valueAfter(argv, "--allowedTools"), "Read(//data/attachments/root1/**)");
  assert.equal(valueAfter(argv, "--permission-mode"), "dontAsk");
  // EVERY tool-granting call excludes the host's personal ~/.claude/settings.json: without
  // --setting-sources project, a host-level permissions.allow:["Read"] would pre-approve every
  // path under dontAsk on a call that carries a real Read tool (allow rules union, never narrow).
  // The attachment-only cwd is the empty DATA_DIR/claude-cwd, so "project" resolves to no settings.
  assert.equal(valueAfter(argv, "--setting-sources"), "project");
  // Still not a workspace call: no --settings (skill overrides are workspace-only).
  assert.equal(argv.includes("--settings"), false);
});

test("buildClaudeArgv: an attachments dir containing ',' or parens is an explicit error, never a silently split allow rule", () => {
  // ',' is the live-verified multi-rule delimiter inside the single --allowedTools value, and
  // parens delimit the scope pattern — either would corrupt Read(//dir/**) into rules that deny
  // every read while the transcript promises the files are readable.
  for (const dir of ["/Users/x/proj,v2/data/att/r1", "/data/att(1)/r1"]) {
    assert.throws(() => buildClaudeArgv({ model: "m", system: "s", attachmentsDir: dir }), /cannot express/);
  }
});

test("buildClaudeArgv: attachments + workspace merge — Read deduped in --tools, both allow rules present", () => {
  const ws: WorkspaceInvocation = { cwd: "/srv/app", tools: ["Read", "Bash(git *)"], mcpServerNames: [] };
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: ws, attachmentsDir: "/data/att/r1" });
  assert.equal(valueAfter(argv, "--tools"), "Read,Bash");
  assert.equal(valueAfter(argv, "--allowedTools"), "Read,Bash(git *),Read(//data/att/r1/**)");
  assert.equal(valueAfter(argv, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(argv, "--setting-sources"), "project");
});

test("isSessionShapedCliError: matches both verified stderr shapes, rejects everything else", () => {
  assert.equal(isSessionShapedCliError("No conversation found with session ID: 123e4567-e89b-42d3-a456-426614174000"), true);
  assert.equal(isSessionShapedCliError("Error: Session ID 123e4567-e89b-42d3-a456-426614174000 is already in use."), true);
  assert.equal(isSessionShapedCliError("claude exited with code 1: model overloaded"), false);
  assert.equal(isSessionShapedCliError("timeout after 300s"), false);
});

test("envelope-path session errors: an is_error envelope (exit 0) carrying the lost-session text is classifiable", () => {
  // A lost session can surface as an is_error JSON envelope rather than stderr+exit 1. complete()
  // re-classifies the parse failure with the same isSessionShapedCliError; this pins the two
  // pieces composing: the envelope error preserves the session-shaped text in its message.
  const stdout = JSON.stringify({ type: "result", is_error: true, result: "No conversation found with session ID: abc-123" });
  try {
    parseClaudeEnvelope(stdout);
    assert.fail("expected parseClaudeEnvelope to throw");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.equal(isSessionShapedCliError(err.message), true, "classification must see the session-shaped text");
  }
});

test("buildClaudeArgv: a workspace WITHOUT bare Read drops the attachments grant (ceiling fail-closed); with Read it stays", () => {
  const noRead: WorkspaceInvocation = { cwd: "/srv/app", tools: ["Bash(git *)"], mcpServerNames: [] };
  const argv = buildClaudeArgv({ model: "m", system: "s", workspace: noRead, attachmentsDir: "/data/att/r1" });
  assert.equal(valueAfter(argv, "--tools"), "Bash", "Read must not be smuggled past the operator ceiling");
  assert.ok(!(valueAfter(argv, "--allowedTools") ?? "").includes("Read("), "no scoped Read rule either");

  // Scoped Read in the grant counts as bare Read being operator-approved.
  const scopedRead: WorkspaceInvocation = { cwd: "/srv/app", tools: ["Read(src/**)"], mcpServerNames: [] };
  const argv2 = buildClaudeArgv({ model: "m", system: "s", workspace: scopedRead, attachmentsDir: "/data/att/r1" });
  assert.ok((valueAfter(argv2, "--allowedTools") ?? "").includes("Read(//data/att/r1/**)"));
});

test("complete(): non-empty callParams throw BEFORE any spawn (backstop for a hand-edited presets.json)", async () => {
  // bin points at nothing runnable — the throw must happen before the CLI is ever invoked.
  const backend = new ClaudeBackend({ bin: "/nonexistent/claude", dataDir: mkdtempSync(join(tmpdir(), "ctm-claude-")), log: new Logger("error") });
  await assert.rejects(
    backend.complete({ system: "s", prompt: "p", model: "m", timeoutSec: 5, callParams: { variant: "high" } }),
    /not supported on the claude backend/,
  );
  // Empty params object = nothing requested; must NOT trip the backstop (it fails later on the
  // missing bin instead, proving the guard is about substance, not presence).
  await assert.rejects(
    backend.complete({ system: "s", prompt: "p", model: "m", timeoutSec: 5, callParams: {} }),
    (err: Error) => !/not supported on the claude backend/.test(err.message),
  );
});
