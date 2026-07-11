import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeArgv, workspaceAllowedTools, parseClaudeEnvelope, buildWorkspaceSettingsJson } from "./claude.ts";
import type { WorkspaceInvocation } from "./types.ts";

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
