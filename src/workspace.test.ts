import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceStore,
  loadMcpCatalog,
  validateWorkspaceRequest,
  buildMcpConfigJson,
  resolveWorkspace,
} from "./workspace.ts";
import type { WorkspaceCeiling } from "./workspace.ts";

const CEILING: WorkspaceCeiling = {
  roots: { "app-a": "/srv/repos/app-a", "app-b": "/srv/repos/app-b" },
  allowedTools: ["Read", "Bash"],
  mcpCatalog: { github: { type: "stdio", command: "gh-mcp" } },
};

test("WorkspaceStore: get/set/clear/list round-trip and persist across instances", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-workspace-"));
  try {
    const store = new WorkspaceStore(dir);
    assert.equal(store.get("chan1"), undefined);
    assert.deepEqual(store.list(), {});

    store.set("chan1", { rootName: "app-a", tools: ["Read"], mcpServers: [] });
    assert.deepEqual(store.get("chan1"), { rootName: "app-a", tools: ["Read"], mcpServers: [] });

    store.set("chan2", { rootName: "app-b", tools: ["Read", "Bash"], mcpServers: ["github"] });
    assert.deepEqual(Object.keys(store.list()).sort(), ["chan1", "chan2"]);

    store.clear("chan1");
    assert.equal(store.get("chan1"), undefined);
    assert.notEqual(store.get("chan2"), undefined);

    // A fresh instance reads the same data back from disk.
    const reopened = new WorkspaceStore(dir);
    assert.deepEqual(reopened.get("chan2"), { rootName: "app-b", tools: ["Read", "Bash"], mcpServers: ["github"] });
    assert.equal(reopened.get("chan1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadMcpCatalog: missing/corrupt/wrong-shaped file fails closed to an empty catalog", () => {
  assert.deepEqual(loadMcpCatalog(undefined), {});
  assert.deepEqual(loadMcpCatalog(""), {});

  const dir = mkdtempSync(join(tmpdir(), "ctm-workspace-"));
  try {
    const missing = join(dir, "nope.json");
    assert.deepEqual(loadMcpCatalog(missing), {});

    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{not json");
    assert.deepEqual(loadMcpCatalog(corrupt), {});

    const wrongShape = join(dir, "array.json");
    writeFileSync(wrongShape, JSON.stringify(["not", "an", "object"]));
    assert.deepEqual(loadMcpCatalog(wrongShape), {});

    // Mixed valid/invalid entries: only object-shaped entries survive.
    const mixed = join(dir, "mixed.json");
    writeFileSync(
      mixed,
      JSON.stringify({
        github: { type: "stdio", command: "gh-mcp" },
        broken: "not an object",
        alsoBroken: ["array", "not", "object"],
      }),
    );
    assert.deepEqual(loadMcpCatalog(mixed), { github: { type: "stdio", command: "gh-mcp" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateWorkspaceRequest: unknown root rejected (message differs when no roots exist at all)", () => {
  const noRoots = validateWorkspaceRequest(
    { rootName: "app-a", tools: [], mcpServers: [] },
    { roots: {}, allowedTools: [], mcpCatalog: {} },
  );
  assert.equal(noRoots.ok, false);
  if (!noRoots.ok) assert.match(noRoots.reason, /not enabled/);

  const wrongRoot = validateWorkspaceRequest({ rootName: "nope", tools: [], mcpServers: [] }, CEILING);
  assert.equal(wrongRoot.ok, false);
  if (!wrongRoot.ok) assert.match(wrongRoot.reason, /not an operator-approved workspace root/);
});

test("validateWorkspaceRequest: never partially grants — one bad tool/server rejects the WHOLE request", () => {
  const badTool = validateWorkspaceRequest({ rootName: "app-a", tools: ["Read", "Write"], mcpServers: [] }, CEILING);
  assert.equal(badTool.ok, false);
  if (!badTool.ok) assert.match(badTool.reason, /Write/);

  const badServer = validateWorkspaceRequest(
    { rootName: "app-a", tools: ["Read"], mcpServers: ["github", "not-real"] },
    CEILING,
  );
  assert.equal(badServer.ok, false);
  if (!badServer.ok) assert.match(badServer.reason, /not-real/);
});

test("validateWorkspaceRequest: fully-covered request succeeds and resolves the real cwd", () => {
  const ok = validateWorkspaceRequest({ rootName: "app-a", tools: ["Read", "Bash"], mcpServers: ["github"] }, CEILING);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.cwd, "/srv/repos/app-a");
});

test("buildMcpConfigJson: empty selection omits the flag; unknown servers are dropped defensively", () => {
  assert.equal(buildMcpConfigJson([], CEILING.mcpCatalog), undefined);
  assert.equal(buildMcpConfigJson(["not-cataloged"], CEILING.mcpCatalog), undefined);

  const json = buildMcpConfigJson(["github"], CEILING.mcpCatalog);
  assert.equal(json, JSON.stringify({ mcpServers: { github: { type: "stdio", command: "gh-mcp" } } }));
});

test("resolveWorkspace: no stored grant -> undefined; ceiling shrink after the grant -> undefined (fail-safe, not an error)", () => {
  assert.equal(resolveWorkspace(undefined, CEILING), undefined);

  const stored = { rootName: "app-a", tools: ["Read"], mcpServers: ["github"] };
  const resolved = resolveWorkspace(stored, CEILING);
  assert.deepEqual(resolved, {
    cwd: "/srv/repos/app-a",
    tools: ["Read"],
    mcpServerNames: ["github"],
    mcpConfigJson: buildMcpConfigJson(["github"], CEILING.mcpCatalog),
  });

  // Operator later removes "app-a" from the ceiling — same stored grant now resolves to
  // undefined (safe tool-less fallback), never a thrown error.
  const shrunkCeiling: WorkspaceCeiling = { roots: {}, allowedTools: [], mcpCatalog: {} };
  assert.equal(resolveWorkspace(stored, shrunkCeiling), undefined);
});
