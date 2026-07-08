import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeArgv, workspaceAllowedTools, parseClaudeEnvelope } from "./claude.ts";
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

test("parseClaudeEnvelope: prefers structured_output, then result-as-JSON, then plain text", () => {
  const structured = parseClaudeEnvelope(JSON.stringify({ structured_output: { reply: "hi", ops: [] } }));
  assert.deepEqual(structured, { reply: "hi", ops: [] });

  const asJson = parseClaudeEnvelope(JSON.stringify({ result: JSON.stringify({ reply: "yo", ops: [] }) }));
  assert.deepEqual(asJson, { reply: "yo", ops: [] });

  const plain = parseClaudeEnvelope(JSON.stringify({ result: "just text" }));
  assert.deepEqual(plain, { reply: "just text", ops: [] });
});
