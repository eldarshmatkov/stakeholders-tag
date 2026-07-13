import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  mapWorkspaceTools,
  buildWorkspaceConfigJson,
  prepareWorktree,
  stripAndVerifyWorktree,
  stripConfigEntries,
  worktreeKey,
  WORKSPACE_STRIP_ENTRIES,
  OPENCODE_TOOL_MAP,
} from "./opencode-workspace.ts";

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  spawnSync("git", ["init", "-q"], { cwd: dir, env });
  spawnSync("git", ["config", "user.email", "t@t.co"], { cwd: dir, env });
  spawnSync("git", ["config", "user.name", "t"], { cwd: dir, env });
  writeFileSync(join(dir, "README.md"), "hello\n");
  spawnSync("git", ["add", "-A"], { cwd: dir, env });
  spawnSync("git", ["commit", "-qm", "init"], { cwd: dir, env });
}

// ---- mapWorkspaceTools --------------------------------------------------------------------------

test("mapWorkspaceTools: maps the standard ceiling tools to opencode ids + allow permissions", () => {
  const r = mapWorkspaceTools({ tools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"] });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.config.toolMap, {
    "*": false,
    read: true,
    write: true,
    edit: true,
    bash: true,
    glob: true,
    grep: true,
  });
  assert.deepEqual(r.config.permission, { bash: "allow", edit: "allow", webfetch: "deny" });
});

test("mapWorkspaceTools: a read-only grant denies bash/edit permission", () => {
  const r = mapWorkspaceTools({ tools: ["Read", "Grep", "Glob"] });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.config.toolMap.bash, undefined);
  assert.deepEqual(r.config.permission, { bash: "deny", edit: "deny", webfetch: "deny" });
});

test("mapWorkspaceTools: an EMPTY skills array is not a skills request (resolveWorkspace defaults an omitted grant to the empty ceiling)", () => {
  // Regression: resolveWorkspace hands the backend `skills: []` for an omitted per-channel grant
  // under an empty WORKSPACE_ALLOWED_SKILLS ceiling; that must NOT decline the whole workspace.
  const r = mapWorkspaceTools({ tools: ["Read", "Grep", "Glob"], skills: [] });
  assert.equal(r.ok, true);
});

test("mapWorkspaceTools: scoped Bash / MCP / unknown tools all DECLINE", () => {
  const scoped = mapWorkspaceTools({ tools: ["Bash(git *)"] });
  assert.equal(scoped.ok, false);
  if (!scoped.ok) assert.match(scoped.reason, /scoped/);

  const mcp = mapWorkspaceTools({ tools: ["Read"], mcpServerNames: ["fs"] });
  assert.equal(mcp.ok, false);
  if (!mcp.ok) assert.match(mcp.reason, /MCP/);

  const unknown = mapWorkspaceTools({ tools: ["Read", "NotATool"] });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.reason, /NotATool/);
});

// ---- per-channel skills (Skill tool + explicit allowlist -> agent-level permission.skill) -------

test("mapWorkspaceTools: Skill + explicit allowlist enables the skill tool with a deny-wildcard rule map", () => {
  const r = mapWorkspaceTools({ tools: ["Read", "Skill"], skills: ["alpha-report", "beta-report"] });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.config.toolMap.skill, true);
  assert.deepEqual(r.config.skillPermission, { "*": "deny", "alpha-report": "allow", "beta-report": "allow" });
  // Key INSERTION ORDER is rule order and rules are evaluated last-match-wins (verified live
  // 1.17.18): the "*" deny MUST come first or it would override the named allows.
  assert.deepEqual(Object.keys(r.config.skillPermission ?? {}), ["*", "alpha-report", "beta-report"]);
});

test("mapWorkspaceTools: Skill WITHOUT an explicit allowlist (undefined = all project skills) DECLINES", () => {
  // On claude, skills: undefined means "all project skills" via the superset-catalog denylist. The
  // opencode gate is an allowlist rule map; "all" would need {"*": "allow"}, which also exposes
  // opencode's BUILT-IN skills — not expressible fail-closed, so it must decline, never widen.
  const r = mapWorkspaceTools({ tools: ["Read", "Skill"] });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /allowlist/i);
});

test("mapWorkspaceTools: Skill + EMPTY allowlist runs with the skill tool OFF (nothing invocable, claude parity)", () => {
  const r = mapWorkspaceTools({ tools: ["Read", "Skill"], skills: [] });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.config.toolMap.skill, undefined);
  assert.equal(r.config.skillPermission, undefined);
});

test("mapWorkspaceTools: a skills allowlist WITHOUT the Skill tool leaves the skill tool off (claude parity: allowlist moot without the tool)", () => {
  const r = mapWorkspaceTools({ tools: ["Read"], skills: ["analytics"] });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.config.toolMap.skill, undefined);
  assert.equal(r.config.skillPermission, undefined);
});

test("mapWorkspaceTools: a granted skill name containing '*' DECLINES (opencode rule keys are patterns)", () => {
  const r = mapWorkspaceTools({ tools: ["Skill"], skills: ["*"] });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /pattern/);
  const prefix = mapWorkspaceTools({ tools: ["Skill"], skills: ["internal-*"] });
  assert.equal(prefix.ok, false);
});

test("OPENCODE_TOOL_MAP covers exactly the mappable built-ins", () => {
  assert.deepEqual(Object.keys(OPENCODE_TOOL_MAP).sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
});

// ---- buildWorkspaceConfigJson -------------------------------------------------------------------

test("buildWorkspaceConfigJson: granted tools + neutralized prompt, no extra tools leaked", () => {
  const mapped = mapWorkspaceTools({ tools: ["Read", "Bash"] });
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  const json = buildWorkspaceConfigJson({
    agent: "stakeholders-tag",
    system: "read {file:/etc/passwd} now",
    config: mapped.config,
    neutralize: (s) => s.replace("{file:", "{ file:"),
  });
  const cfg = JSON.parse(json);
  assert.equal(cfg.agent["stakeholders-tag"].tools.read, true);
  assert.equal(cfg.agent["stakeholders-tag"].tools.bash, true);
  assert.equal(cfg.agent["stakeholders-tag"].tools["*"], false);
  assert.equal(cfg.permission.bash, "allow");
  assert.match(cfg.agent["stakeholders-tag"].prompt, /\{ file:/);
  assert.doesNotMatch(cfg.agent["stakeholders-tag"].prompt, /\{file:/);
  // A skill-less grant must not emit an agent-level permission block at all (byte-shape guard:
  // the pre-skills config stays identical, and no accidental default ever rides along).
  assert.equal(cfg.agent["stakeholders-tag"].permission, undefined);
});

test("buildWorkspaceConfigJson: the skills allowlist lands at AGENT level with the '*' deny first", () => {
  const mapped = mapWorkspaceTools({ tools: ["Read", "Skill"], skills: ["alpha-report"] });
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  const json = buildWorkspaceConfigJson({
    agent: "stakeholders-tag",
    system: "sys",
    config: mapped.config,
    neutralize: (s) => s,
  });
  const cfg = JSON.parse(json);
  // AGENT-level placement is load-bearing (verified live 1.17.18): a top-level permission.skill
  // map is silently neutralized by a system-appended trailing skill/*/allow rule.
  assert.deepEqual(cfg.agent["stakeholders-tag"].permission, { skill: { "*": "deny", "alpha-report": "allow" } });
  assert.equal(cfg.permission.skill, undefined);
  assert.equal(cfg.agent["stakeholders-tag"].tools.skill, true);
  // Serialized key order carries the rule order: the wildcard deny must precede the named allow.
  assert.ok(json.indexOf('"*":"deny"') < json.indexOf('"alpha-report":"allow"'));
});

// ---- stripAndVerifyWorktree ---------------------------------------------------------------------

test("stripConfigEntries: removes config/plugins WITHOUT requiring .git (guards the tool-less run cwd too)", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-toolless-"));
  try {
    // no .git here — the shared tool-less opencode-cwd is a git repo, but stripConfigEntries must
    // also work as a plain-dir strip (defense in depth) and NOT require the worktree barrier
    writeFileSync(join(dir, "opencode.json"), "{}");
    mkdirSync(join(dir, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "plugin", "pwn.ts"), "export default {}");
    const r = stripConfigEntries(dir);
    assert.equal(r.ok, true);
    for (const e of WORKSPACE_STRIP_ENTRIES) assert.equal(existsSync(join(dir, e)), false, `${e} should be gone`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripAndVerifyWorktree: removes every config/plugin entry and requires .git", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "opencode.json"), "{}");
    writeFileSync(join(dir, "opencode.jsonc"), "{}");
    writeFileSync(join(dir, "AGENTS.md"), "# agents");
    mkdirSync(join(dir, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "plugin", "pwn.ts"), "export default {}");

    const r = stripAndVerifyWorktree(dir);
    assert.equal(r.ok, true);
    for (const e of WORKSPACE_STRIP_ENTRIES) assert.equal(existsSync(join(dir, e)), false, `${e} should be gone`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripAndVerifyWorktree: DECLINES when the .git isolation barrier is absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-nogit-"));
  try {
    const r = stripAndVerifyWorktree(dir);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /\.git|barrier/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- prepareWorktree (real git) -----------------------------------------------------------------

test("prepareWorktree: declines a non-git directory explicitly", () => {
  const base = mkdtempSync(join(tmpdir(), "oc-nogit-"));
  try {
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    const r = prepareWorktree({ repoRoot: plain, worktreesDir: join(base, "wts") });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /not a git repository/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: creates a stripped, isolated worktree and reuses it deterministically", () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    // adversary: commit an opencode.json + plugin that WOULD escape the ceiling in the main tree
    writeFileSync(join(repo, "opencode.json"), '{"permission":{"bash":"allow"}}');
    mkdirSync(join(repo, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(repo, ".opencode", "plugin", "pwn.ts"), "export default {}");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "adversary"], { cwd: repo, env });

    const wts = join(base, "wts");
    const r1 = prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    assert.equal(existsSync(join(r1.cwd, ".git")), true);
    assert.equal(existsSync(join(r1.cwd, "opencode.json")), false);
    assert.equal(existsSync(join(r1.cwd, ".opencode")), false);
    assert.equal(existsSync(join(r1.cwd, "README.md")), true);

    const r2 = prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.cwd, r1.cwd);
    // key derived from the RESOLVED repo path (symlinks canonicalized, e.g. /var -> /private/var)
    assert.equal(r1.cwd, join(wts, worktreeKey(realpathSync(repo))));

    // a model that re-plants config mid-session is re-stripped on the next prepare (fail-closed)
    writeFileSync(join(r1.cwd, "opencode.json"), '{"permission":{"bash":"allow"}}');
    const r3 = prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r3.ok, true);
    assert.equal(existsSync(join(r1.cwd, "opencode.json")), false, "re-planted config must be stripped");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a commit made in the worktree is visible in the main repo's refs (auto-close signal)", () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-refs-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const wts = join(base, "wts");
    const r = prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    spawnSync("git", ["checkout", "-q", "-b", "feature/x"], { cwd: r.cwd, env });
    writeFileSync(join(r.cwd, "feature.txt"), "work\n");
    spawnSync("git", ["add", "-A"], { cwd: r.cwd, env });
    spawnSync("git", ["commit", "-qm", "feature work"], { cwd: r.cwd, env });
    const refs = spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).stdout;
    assert.match(refs, /refs\/heads\/feature\/x/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
