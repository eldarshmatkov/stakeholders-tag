import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceStore,
  loadMcpCatalog,
  validateWorkspaceRequest,
  buildMcpConfigJson,
  resolveWorkspace,
  listWorkspaceSkills,
  computeSkillOverrides,
} from "./workspace.ts";
import type { WorkspaceCeiling } from "./workspace.ts";

const CEILING: WorkspaceCeiling = {
  roots: { "app-a": "/srv/repos/app-a", "app-b": "/srv/repos/app-b" },
  allowedTools: ["Read", "Bash", "Skill"],
  mcpCatalog: { github: { type: "stdio", command: "gh-mcp" } },
  allowedSkills: ["analytics", "ship-feature"],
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
    { roots: {}, allowedTools: [], mcpCatalog: {}, allowedSkills: [] },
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
    // Grant omits skills -> defaults to the operator ceiling (authoritative), not "all repo skills".
    skills: ["analytics", "ship-feature"],
  });

  // Operator later removes "app-a" from the ceiling — same stored grant now resolves to
  // undefined (safe tool-less fallback), never a thrown error.
  const shrunkCeiling: WorkspaceCeiling = { roots: {}, allowedTools: [], mcpCatalog: {}, allowedSkills: [] };
  assert.equal(resolveWorkspace(stored, shrunkCeiling), undefined);
});

test("listWorkspaceSkills: lists only dirs containing SKILL.md, sorted; missing/empty dir -> []", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-skills-"));
  try {
    // No .claude/skills yet.
    assert.deepEqual(listWorkspaceSkills(dir), []);

    const skills = join(dir, ".claude", "skills");
    mkdirSync(join(skills, "analytics"), { recursive: true });
    writeFileSync(join(skills, "analytics", "SKILL.md"), "---\nname: analytics\n---\n");
    mkdirSync(join(skills, "ship-feature"), { recursive: true });
    writeFileSync(join(skills, "ship-feature", "SKILL.md"), "---\nname: ship-feature\n---\n");
    // A dir WITHOUT SKILL.md must be ignored (not a real skill).
    mkdirSync(join(skills, "not-a-skill"), { recursive: true });
    // A stray file at the skills root must be ignored.
    writeFileSync(join(skills, "README.md"), "notes");

    assert.deepEqual(listWorkspaceSkills(dir), ["analytics", "ship-feature"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listWorkspaceSkills: never throws on a nonexistent cwd", () => {
  assert.deepEqual(listWorkspaceSkills("/no/such/path/for/ctm/skills"), []);
});

test("computeSkillOverrides: allowlist turns off catalog-minus-grant; undefined = no overrides", () => {
  const catalog = ["analytics", "ship-feature", "deploy"];
  // undefined grant -> no allowlist -> {} (all project skills stay on)
  assert.deepEqual(computeSkillOverrides(catalog, undefined), {});
  // allowlist [analytics] -> everything else off
  assert.deepEqual(computeSkillOverrides(catalog, ["analytics"]), { "ship-feature": "off", deploy: "off" });
  // empty allowlist -> ALL catalog skills off (explicit "no skills")
  assert.deepEqual(computeSkillOverrides(catalog, []), { analytics: "off", "ship-feature": "off", deploy: "off" });
  // a granted name not in the catalog is simply not an override key
  assert.deepEqual(computeSkillOverrides(catalog, ["analytics", "ghost"]), { "ship-feature": "off", deploy: "off" });
});

test("validateWorkspaceRequest: skill outside the ceiling rejects; skills without the Skill tool rejects", () => {
  const badSkill = validateWorkspaceRequest(
    { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics", "nope"] },
    CEILING,
  );
  assert.equal(badSkill.ok, false);
  if (!badSkill.ok) assert.match(badSkill.reason, /nope/);

  const noSkillTool = validateWorkspaceRequest(
    { rootName: "app-a", tools: ["Read"], mcpServers: [], skills: ["analytics"] },
    CEILING,
  );
  assert.equal(noSkillTool.ok, false);
  if (!noSkillTool.ok) assert.match(noSkillTool.reason, /requires the "Skill" tool/);

  const ok = validateWorkspaceRequest(
    { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics"] },
    CEILING,
  );
  assert.equal(ok.ok, true);
});

test("resolveWorkspace: carries the skill allowlist; narrowing the ceiling below the grant reverts the WHOLE workspace (safe)", () => {
  const stored = { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["analytics", "ship-feature"] };
  assert.deepEqual(resolveWorkspace(stored, CEILING)?.skills, ["analytics", "ship-feature"]);

  // Operator removes "ship-feature" from allowedSkills — the grant is no longer fully covered, so
  // (like an out-of-ceiling tool/MCP server) the whole workspace reverts to tool-less rather than
  // silently running a narrowed grant.
  const narrowed: WorkspaceCeiling = { ...CEILING, allowedSkills: ["analytics"] };
  assert.equal(resolveWorkspace(stored, narrowed), undefined);
});

test("listWorkspaceSkills: superset — follows symlinked skill dirs, recurses nested, and namespaced commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-skills-"));
  const realShared = mkdtempSync(join(tmpdir(), "ctm-shared-"));
  try {
    const skills = join(dir, ".claude", "skills");
    // Plain skill dir.
    mkdirSync(join(skills, "analytics"), { recursive: true });
    writeFileSync(join(skills, "analytics", "SKILL.md"), "x");
    // Nested skill: skills/group/deep/SKILL.md -> should surface "deep", "group/deep", "group:deep".
    mkdirSync(join(skills, "group", "deep"), { recursive: true });
    writeFileSync(join(skills, "group", "deep", "SKILL.md"), "x");
    // Symlinked skill dir -> a real dir carrying SKILL.md (isDirectory() is false on the symlink).
    mkdirSync(realShared, { recursive: true });
    writeFileSync(join(realShared, "SKILL.md"), "x");
    symlinkSync(realShared, join(skills, "linked"));
    // Namespaced command: commands/ops/deploy.md -> "deploy", "ops/deploy", "ops:deploy".
    const commands = join(dir, ".claude", "commands");
    mkdirSync(join(commands, "ops"), { recursive: true });
    writeFileSync(join(commands, "ops", "deploy.md"), "x");
    writeFileSync(join(commands, "ship.md"), "x");

    const got = listWorkspaceSkills(dir);
    // Every loadable skill's leaf name must appear (so a denylist can turn it off).
    for (const leaf of ["analytics", "deep", "linked", "deploy", "ship"]) {
      assert.ok(got.includes(leaf), `missing leaf ${leaf} in ${got.join(",")}`);
    }
    // Qualified spellings are also emitted (over-inclusion is safe).
    assert.ok(got.includes("group/deep") && got.includes("group:deep"));
    assert.ok(got.includes("ops/deploy") && got.includes("ops:deploy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(realShared, { recursive: true, force: true });
  }
});

test("listWorkspaceSkills: a skills symlink into .claude/commands does not suppress the commands catalog (superset)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-skills-bridge-"));
  try {
    const skills = join(dir, ".claude", "skills");
    const commands = join(dir, ".claude", "commands");
    mkdirSync(join(skills, "analytics"), { recursive: true });
    writeFileSync(join(skills, "analytics", "SKILL.md"), "x");
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, "deploy.md"), "x");
    // A skills-tree symlink whose real path is .claude/commands. The skills walk resolves it first;
    // it must NOT mark the commands root visited in a way that skips the dedicated commands walk.
    symlinkSync(join("..", "commands"), join(skills, "bridge"));

    const got = listWorkspaceSkills(dir);
    assert.ok(got.includes("analytics"), `analytics present: ${got.join(",")}`);
    assert.ok(got.includes("deploy"), `deploy (command) must still be cataloged — superset invariant: ${got.join(",")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listWorkspaceSkills: a self-referential symlink cycle terminates (bounded walk, no hang)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-skills-cycle-"));
  try {
    const skills = join(dir, ".claude", "skills");
    mkdirSync(join(skills, "real"), { recursive: true });
    writeFileSync(join(skills, "real", "SKILL.md"), "x");
    // A directory symlink pointing back at its own ancestor — an unbounded synchronous walk (a
    // chat-triggerable daemon freeze) without the canonical-path visited guard.
    symlinkSync(skills, join(skills, "loop"));
    const got = listWorkspaceSkills(dir); // must return rather than recurse forever
    assert.ok(got.includes("real"), `real skill still cataloged: ${got.join(",")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWorkspace: WORKSPACE_ALLOWED_SKILLS is an authoritative ceiling; '*' is allow-all", () => {
  const base = { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [] };

  // Grant omits skills, ceiling = [analytics] -> effective allowlist is the ceiling, NOT all skills.
  const narrowCeiling: WorkspaceCeiling = { ...CEILING, allowedSkills: ["analytics"] };
  assert.deepEqual(resolveWorkspace({ ...base }, narrowCeiling)?.skills, ["analytics"]);

  // Grant omits skills, ceiling empty -> effective allowlist is empty (no skills), not all.
  const emptyCeiling: WorkspaceCeiling = { ...CEILING, allowedSkills: [] };
  assert.deepEqual(resolveWorkspace({ ...base }, emptyCeiling)?.skills, []);

  // "*" ceiling + grant omits skills -> allow-all, no overrides (skills undefined).
  const starCeiling: WorkspaceCeiling = { ...CEILING, allowedSkills: ["*"] };
  assert.equal(resolveWorkspace({ ...base }, starCeiling)?.skills, undefined);

  // "*" ceiling + an EXPLICIT per-channel allowlist -> the allowlist is HONORED (not widened to all
  // skills). Regression guard: the "*" branch used to discard stored.skills, silently enabling every
  // repo skill despite the admin's restriction.
  assert.deepEqual(resolveWorkspace({ ...base, skills: ["analytics"] }, starCeiling)?.skills, ["analytics"]);

  // Explicit subset still honored and re-intersected under a normal ceiling.
  assert.deepEqual(resolveWorkspace({ ...base, skills: ["analytics"] }, CEILING)?.skills, ["analytics"]);
});

test("validateWorkspaceRequest: '*' ceiling accepts any skill", () => {
  const star: WorkspaceCeiling = { ...CEILING, allowedSkills: ["*"] };
  const ok = validateWorkspaceRequest({ rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [], skills: ["anything"] }, star);
  assert.equal(ok.ok, true);
});
