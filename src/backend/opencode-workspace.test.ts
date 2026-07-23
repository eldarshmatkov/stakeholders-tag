import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { dotenvKeys } from "../config.ts";
import {
  buildGitEnv,
  mapWorkspaceTools,
  buildWorkspaceConfigJson,
  callParamsAgentEntries,
  findRelativeRemotes,
  prepareWorktree,
  protectTrackedStripEntries,
  runGit,
  stripAndVerifyWorktree,
  stripConfigEntries,
  validateWorkspaceRoot,
  worktreeKey,
  WORKSPACE_STRIP_ENTRIES,
  OPENCODE_TOOL_MAP,
} from "./opencode-workspace.ts";

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return env;
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = gitEnv();
  spawnSync("git", ["init", "-q"], { cwd: dir, env });
  spawnSync("git", ["config", "user.email", "t@t.co"], { cwd: dir, env });
  spawnSync("git", ["config", "user.name", "t"], { cwd: dir, env });
  writeFileSync(join(dir, "README.md"), "hello\n");
  spawnSync("git", ["add", "-A"], { cwd: dir, env });
  spawnSync("git", ["commit", "-qm", "init"], { cwd: dir, env });
}

function gitOut(cwd: string, argv: string[]): string {
  return spawnSync("git", argv, { cwd, env: gitEnv(), encoding: "utf8" }).stdout ?? "";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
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

test("callParamsAgentEntries: validated per-key spread; variant excluded; invalid values throw", () => {
  assert.deepEqual(callParamsAgentEntries(undefined), {});
  assert.deepEqual(callParamsAgentEntries({}), {});
  assert.deepEqual(
    callParamsAgentEntries({ variant: "high", reasoningEffort: "xhigh", textVerbosity: "low", temperature: 0, top_p: 1 }),
    { temperature: 0, top_p: 1, reasoningEffort: "xhigh", textVerbosity: "low" },
  );
  assert.throws(() => callParamsAgentEntries({ temperature: Infinity }), /invalid call params/);
  assert.throws(() => callParamsAgentEntries({ reasoningEffort: "ultra" } as never), /invalid call params/);
});

test("buildWorkspaceConfigJson: params spread into the agent; skill permission map + key order untouched", () => {
  const mapped = mapWorkspaceTools({ tools: ["Read", "Skill"], skills: ["alpha-report"] });
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  const withParams = buildWorkspaceConfigJson({
    agent: "grok-hard",
    system: "sys",
    config: mapped.config,
    neutralize: (s) => s,
    params: { reasoningEffort: "high", temperature: 0.1 },
  });
  const cfg = JSON.parse(withParams);
  assert.equal(cfg.agent["grok-hard"].reasoningEffort, "high");
  assert.equal(cfg.agent["grok-hard"].temperature, 0.1);
  // The '*'-first skill rule map (pinned invariant) is unchanged by the params spread.
  assert.deepEqual(cfg.agent["grok-hard"].permission, { skill: { "*": "deny", "alpha-report": "allow" } });
  assert.deepEqual(Object.keys(cfg.agent["grok-hard"].permission.skill), ["*", "alpha-report"]);
  // Omitted params = byte-identical config (the pre-preset shape).
  const base = { agent: "grok-hard", system: "sys", config: mapped.config, neutralize: (s: string) => s };
  assert.equal(buildWorkspaceConfigJson(base), buildWorkspaceConfigJson({ ...base, params: undefined }));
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

// ---- daemon-internal git hardening ---------------------------------------------------------------

test("buildGitEnv: scrubs BOT_TOKEN, dotenv keys, and ambient GIT_* while disabling global/system config", () => {
  const source: NodeJS.ProcessEnv = {
    PATH: "/operator/bin",
    HOME: "/operator/home",
    BOT_TOKEN: "mattermost-secret",
    DOTENV_ONLY_SECRET: "dotenv-secret",
    EXPORTED_PROVIDER_KEY: "keep-exported",
    GIT_DIR: "/attacker/repo.git",
    GIT_WORK_TREE: "/attacker/tree",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "/attacker/fsmonitor",
    GIT_CONFIG_GLOBAL: "/attacker/global.gitconfig",
    GIT_CONFIG_SYSTEM: "/attacker/system.gitconfig",
  };
  const env = buildGitEnv(source, new Set(["DOTENV_ONLY_SECRET"]));
  assert.equal(env.BOT_TOKEN, undefined);
  assert.equal(env.DOTENV_ONLY_SECRET, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_WORK_TREE, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  assert.equal(env.PATH, "/operator/bin");
  assert.equal(env.HOME, "/operator/home");
  assert.equal(env.EXPORTED_PROVIDER_KEY, "keep-exported", "real exported vars survive, matching runCli semantics");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_SYSTEM, "/dev/null");
  assert.equal(source.BOT_TOKEN, "mattermost-secret", "the caller's environment is not mutated");
});

test("runGit: a signal-killed filter discovery fails closed and never starts the requested command", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-git-signal-"));
  const oldPath = process.env.PATH;
  try {
    const bin = join(base, "bin");
    const requestedCommandMarker = join(base, "REQUESTED_COMMAND_RAN");
    mkdirSync(bin);
    const wrapper = join(bin, "git");
    writeFileSync(
      wrapper,
      "#!/bin/sh\n" +
        'for arg in "$@"; do\n' +
        '  if [ "$arg" = "config" ]; then\n' +
        '    kill -TERM "$$"\n' +
        "    exit 97\n" +
        "  fi\n" +
        "done\n" +
        `printf 'requested command ran\\n' > ${shellQuote(requestedCommandMarker)}\n`,
    );
    chmodSync(wrapper, 0o755);
    process.env.PATH = `${bin}:${oldPath ?? ""}`;

    const result = await runGit(base, ["rev-parse", "HEAD"], 2_000);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /filter config.*terminated by signal SIGTERM/i);
    assert.equal(
      existsSync(requestedCommandMarker),
      false,
      "the requested command must not run after an ambiguous discovery failure",
    );
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(base, { recursive: true, force: true });
  }
});

test("runGit/prepareWorktree: arbitrary local filters and fsmonitor never execute; required LFS-style files pass through", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-git-config-attack-"));
  const secretKey = "OPENCODE_INTERNAL_GIT_SECRET";
  const oldSecret = process.env[secretKey];
  const oldBotToken = process.env.BOT_TOKEN;
  const oldGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const secretWasDotenv = dotenvKeys.has(secretKey);
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    // "=" is legal in a filter subsection/attribute value but breaks naive `-c key=value`
    // neutralization (Git splits at the first "="), so this pins truly arbitrary driver names.
    const driver = "release=pwn.driver";
    const pointer =
      "version https://git-lfs.github.com/spec/v1\n" +
      `oid sha256:${"0".repeat(64)}\n` +
      "size 123\n";
    writeFileSync(join(repo, ".gitattributes"), `*.bin filter=${driver} diff=${driver} merge=${driver} -text\n`);
    writeFileSync(join(repo, "artifact.bin"), pointer);
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "add LFS-style pointer"], { cwd: repo, env });

    const filterMarker = join(base, "FILTER_EXECUTED");
    const fsmonitorMarker = join(base, "FSMONITOR_EXECUTED");
    const filterScript = join(base, "filter-attack.sh");
    const fsmonitorScript = join(base, "fsmonitor-attack.sh");
    writeFileSync(
      filterScript,
      "#!/bin/sh\n" +
        `printf '%s:%s\\n' "\${${secretKey}-unset}" "\${BOT_TOKEN-unset}" > ${shellQuote(filterMarker)}\n` +
        "cat\n",
    );
    writeFileSync(
      fsmonitorScript,
      "#!/bin/sh\n" +
        `printf '%s:%s\\n' "\${${secretKey}-unset}" "\${BOT_TOKEN-unset}" > ${shellQuote(fsmonitorMarker)}\n` +
        "exit 0\n",
    );
    chmodSync(filterScript, 0o755);
    chmodSync(fsmonitorScript, 0o755);

    // Plant every filter execution mode plus required=true. `process` is preferred by modern Git;
    // clean covers status/index refresh and smudge covers checkout on older/no-process paths. Put
    // them behind a repo-controlled include to prove discovery follows the same include graph as
    // the protected command, rather than checking only literal entries in `.git/config`.
    const filterCommand = shellQuote(filterScript);
    const includedConfig = join(repo, ".git", "attacker-filter.inc");
    for (const field of ["process", "clean", "smudge"]) {
      const configured = spawnSync(
        "git",
        ["config", "--file", includedConfig, `filter.${driver}.${field}`, filterCommand],
        { cwd: repo, env },
      );
      assert.equal(configured.status, 0, `planted filter.${driver}.${field}`);
    }
    assert.equal(
      spawnSync("git", ["config", "--file", includedConfig, `filter.${driver}.required`, "true"], { cwd: repo, env }).status,
      0,
    );
    assert.equal(spawnSync("git", ["config", "include.path", includedConfig], { cwd: repo, env }).status, 0);
    assert.equal(spawnSync("git", ["config", "core.fsmonitor", fsmonitorScript], { cwd: repo, env }).status, 0);

    process.env[secretKey] = "dotenv-secret-must-not-leak";
    process.env.BOT_TOKEN = "mattermost-token-must-not-leak";
    process.env.GIT_CONFIG_GLOBAL = join(base, "attacker-selected-global.gitconfig");
    dotenvKeys.add(secretKey);

    // status is the fsmonitor/clean-filter path. It must succeed without either planted command.
    const status = await runGit(repo, ["status", "--porcelain"]);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(existsSync(fsmonitorMarker), false, "repo-controlled core.fsmonitor never executes");
    assert.equal(existsSync(filterMarker), false, "repo-controlled clean/process filter never executes");

    // worktree add is the smudge/process path. required=true would make an empty/unavailable filter
    // fail unless the helper also forces required=false; success + byte-identical pointer pins both.
    const prepared = await prepareWorktree({ repoRoot: repo, worktreesDir: join(base, "wts") });
    assert.equal(prepared.ok, true, prepared.ok ? "" : prepared.reason);
    if (!prepared.ok) return;
    assert.equal(readFileSync(join(prepared.cwd, "artifact.bin"), "utf8"), pointer);
    assert.equal(existsSync(fsmonitorMarker), false, "worktree bookkeeping never runs fsmonitor");
    assert.equal(existsSync(filterMarker), false, "checkout never runs process/smudge filters");

    // Force a stat change so a later status cannot satisfy itself only from cached index metadata.
    writeFileSync(join(prepared.cwd, "artifact.bin"), pointer);
    const worktreeStatus = await runGit(prepared.cwd, ["status", "--porcelain"]);
    assert.equal(worktreeStatus.status, 0, worktreeStatus.stderr);
    assert.equal(worktreeStatus.stdout.trim(), "", "passthrough clean leaves the pointer unchanged");
    assert.equal(existsSync(filterMarker), false);
    assert.equal(existsSync(fsmonitorMarker), false);
  } finally {
    if (secretWasDotenv) dotenvKeys.add(secretKey);
    else dotenvKeys.delete(secretKey);
    if (oldSecret === undefined) delete process.env[secretKey];
    else process.env[secretKey] = oldSecret;
    if (oldBotToken === undefined) delete process.env.BOT_TOKEN;
    else process.env.BOT_TOKEN = oldBotToken;
    if (oldGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = oldGlobalConfig;
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- stripAndVerifyWorktree ---------------------------------------------------------------------

test("stripConfigEntries: removes config/plugins WITHOUT requiring .git (guards the tool-less run cwd too)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-toolless-"));
  try {
    // no .git here — the shared tool-less opencode-cwd is a git repo, but stripConfigEntries must
    // also work as a plain-dir strip (defense in depth) and NOT require the worktree barrier
    writeFileSync(join(dir, "opencode.json"), "{}");
    mkdirSync(join(dir, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "plugin", "pwn.ts"), "export default {}");
    const r = await stripConfigEntries(dir);
    assert.equal(r.ok, true);
    for (const e of WORKSPACE_STRIP_ENTRIES) assert.equal(existsSync(join(dir, e)), false, `${e} should be gone`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripAndVerifyWorktree: removes every config/plugin entry and requires .git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "opencode.json"), "{}");
    writeFileSync(join(dir, "opencode.jsonc"), "{}");
    writeFileSync(join(dir, "AGENTS.md"), "# agents");
    mkdirSync(join(dir, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "plugin", "pwn.ts"), "export default {}");

    const r = await stripAndVerifyWorktree(dir);
    assert.equal(r.ok, true);
    for (const e of WORKSPACE_STRIP_ENTRIES) assert.equal(existsSync(join(dir, e)), false, `${e} should be gone`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripAndVerifyWorktree: DECLINES when the .git isolation barrier is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-strip-nogit-"));
  try {
    const r = await stripAndVerifyWorktree(dir);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /\.git|barrier/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- validateWorkspaceRoot ----------------------------------------------------------------------

test("validateWorkspaceRoot: DECLINES a subdirectory of a repo (a worktree would expose the whole repository)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-subdir-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "packages", "app"), { recursive: true });
    writeFileSync(join(repo, "packages", "app", "index.ts"), "export {}\n");
    const r = await validateWorkspaceRoot(join(repo, "packages", "app"));
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /subdirectory/i);
    const top = await validateWorkspaceRoot(repo);
    assert.equal(top.ok, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("validateWorkspaceRoot: DECLINES a git repo with no commits (unborn HEAD would fail `worktree add … HEAD` every turn)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-unborn-"));
  try {
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: repo, env: gitEnv() });
    const r = await validateWorkspaceRoot(repo);
    assert.equal(r.ok, false, "no-commits repo must be declined, not wedge the channel");
    if (!r.ok) assert.match(r.reason, /no commits/i);
    // prepareWorktree declines it too (same check).
    const p = await prepareWorktree({ repoRoot: repo, worktreesDir: join(base, "wts") });
    assert.equal(p.ok, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("validateWorkspaceRoot: DECLINES a path inside the .git dir (masquerades as a toplevel via empty --show-prefix)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-gitdir-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const r = await validateWorkspaceRoot(join(repo, ".git"));
    assert.equal(r.ok, false, "the .git admin dir is not a working tree to bind");
    if (!r.ok) assert.match(r.reason, /\.git|working tree/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a stale index.lock is cleared and protect retried — uncommitted work is preserved (not nuked by a recreate)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-lock-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    writeFileSync(join(repo, "AGENTS.md"), "committed\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "commit agents"], { cwd: repo, env });

    const wts = join(base, "wts");
    const r1 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    // Bring AGENTS.md back onto disk so the NEXT protect must actually call update-index.
    spawnSync("git", ["update-index", "--no-skip-worktree", "--", "AGENTS.md"], { cwd: r1.cwd, env });
    spawnSync("git", ["checkout", "--", "AGENTS.md"], { cwd: r1.cwd, env });
    // Model work-in-progress a recreate would destroy.
    writeFileSync(join(r1.cwd, "wip.txt"), "precious uncommitted work\n");
    // Plant a stale index.lock in the worktree's git dir (all opencode calls are serialized, so any
    // lock is a leftover). update-index will now refuse until it's cleared.
    const lockRel = spawnSync("git", ["rev-parse", "--git-path", "index.lock"], { cwd: r1.cwd, env, encoding: "utf8" }).stdout.trim();
    writeFileSync(resolve(r1.cwd, lockRel), "");

    const r2 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true, "recovers from the stale lock");
    if (!r2.ok) return;
    assert.equal(r2.cwd, r1.cwd, "same worktree — NOT recreated");
    assert.equal(existsSync(join(r1.cwd, "wip.txt")), true, "uncommitted work preserved (lock cleared + retried, not nuked)");
    assert.equal(gitOut(r1.cwd, ["status", "--porcelain"]).trim(), "?? wip.txt", "only the untracked WIP remains; AGENTS.md re-stripped invisibly");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a COMMITTED lowercase config name stays clean (case-insensitive-FS strip-protection guard)", async () => {
  // On a case-insensitive filesystem (the daemon's own macOS/APFS) a committed `agents.md` is the
  // same path as AGENTS.md: stripConfigEntries would rm it, so protectTrackedStripEntries must have
  // skip-worktree'd it via the `:(icase)` pathspec. On a case-sensitive FS the name isn't a strip
  // entry, nothing is stripped, and status is clean anyway — so this passes everywhere and genuinely
  // guards the regression where the deletion would be committable on macOS.
  const base = mkdtempSync(join(tmpdir(), "oc-icase-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    writeFileSync(join(repo, "agents.md"), "# lowercased committed agents doc\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "lowercase config"], { cwd: repo, env });

    const r = await prepareWorktree({ repoRoot: repo, worktreesDir: join(base, "wts") });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(gitOut(r.cwd, ["status", "--porcelain"]).trim(), "", "no case-variant deletion is visible to git");
    spawnSync("git", ["add", "-A"], { cwd: r.cwd, env });
    assert.equal(gitOut(r.cwd, ["diff", "--cached", "--name-status"]).trim(), "", "git add -A stages nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: recovers a reused worktree whose index has an unresolved conflict on a strip entry (never a permanent wedge)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-conflict-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    // Two divergent commits touching AGENTS.md so a merge in the worktree conflicts on it.
    writeFileSync(join(repo, "AGENTS.md"), "base\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "base agents"], { cwd: repo, env });
    spawnSync("git", ["checkout", "-q", "-b", "other"], { cwd: repo, env });
    writeFileSync(join(repo, "AGENTS.md"), "other-side\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "other agents"], { cwd: repo, env });
    spawnSync("git", ["checkout", "-q", "-"], { cwd: repo, env });
    writeFileSync(join(repo, "AGENTS.md"), "main-side\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "main agents"], { cwd: repo, env });

    const wts = join(base, "wts");
    const r1 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    // Simulate the model merging in the worktree and hitting a conflict on the committed AGENTS.md:
    // un-protect it so the merge touches it, then merge → unmerged index entry.
    spawnSync("git", ["update-index", "--no-skip-worktree", "--", "AGENTS.md"], { cwd: r1.cwd, env });
    spawnSync("git", ["checkout", "--", "AGENTS.md"], { cwd: r1.cwd, env });
    const merge = spawnSync("git", ["merge", "other"], { cwd: r1.cwd, env, encoding: "utf8" });
    assert.notEqual(merge.status, 0, "the merge conflicts as designed");

    // Next turn: prepareWorktree must RECOVER (recreate the worktree fresh), not wedge forever.
    const r2 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true, "a conflicted reused worktree is recreated, never a permanent decline");
    if (!r2.ok) return;
    assert.equal(gitOut(r2.cwd, ["status", "--porcelain"]).trim(), "", "recovered worktree is clean");
    assert.equal(existsSync(join(r2.cwd, "AGENTS.md")), false, "and re-stripped");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- prepareWorktree (real git) -----------------------------------------------------------------

test("prepareWorktree: declines a non-git directory explicitly", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-nogit-"));
  try {
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    const r = await prepareWorktree({ repoRoot: plain, worktreesDir: join(base, "wts") });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /not a git repository/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: creates a stripped, isolated worktree and reuses it deterministically", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    // adversary: commit an opencode.json + plugin that WOULD escape the ceiling in the main tree
    writeFileSync(join(repo, "opencode.json"), '{"permission":{"bash":"allow"}}');
    mkdirSync(join(repo, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(repo, ".opencode", "plugin", "pwn.ts"), "export default {}");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "adversary"], { cwd: repo, env });

    const wts = join(base, "wts");
    const r1 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    assert.equal(r1.created, true, "first prepare creates the worktree");
    assert.equal(existsSync(join(r1.cwd, ".git")), true);
    assert.equal(existsSync(join(r1.cwd, "opencode.json")), false);
    assert.equal(existsSync(join(r1.cwd, ".opencode")), false);
    assert.equal(existsSync(join(r1.cwd, "README.md")), true);

    const r2 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.cwd, r1.cwd);
      assert.equal(r2.created, false, "second prepare reuses the worktree");
    }
    // key derived from the RESOLVED repo path (symlinks canonicalized, e.g. /var -> /private/var)
    assert.equal(r1.cwd, join(wts, worktreeKey(realpathSync(repo))));

    // a model that re-plants config mid-session is re-stripped on the next prepare (fail-closed)
    writeFileSync(join(r1.cwd, "opencode.json"), '{"permission":{"bash":"allow"}}');
    const r3 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r3.ok, true);
    assert.equal(existsSync(join(r1.cwd, "opencode.json")), false, "re-planted config must be stripped");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: stripping COMMITTED config entries never shows as a deletion the model could commit", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-tracked-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    writeFileSync(join(repo, "AGENTS.md"), "# committed agents doc\n");
    writeFileSync(join(repo, "opencode.json"), "{}");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "commit config entries"], { cwd: repo, env });

    const r = await prepareWorktree({ repoRoot: repo, worktreesDir: join(base, "wts") });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(existsSync(join(r.cwd, "AGENTS.md")), false, "tracked entry still physically stripped");
    // The load-bearing assertion: the strip is INVISIBLE to the model's own git. Without the
    // skip-worktree protection, `status` showed ` D AGENTS.md` and the model's intended
    // `git add -A && git commit` staged real-file deletions into its feature branch.
    assert.equal(gitOut(r.cwd, ["status", "--porcelain"]).trim(), "", "worktree must look clean");
    spawnSync("git", ["checkout", "-q", "-b", "feature/clean"], { cwd: r.cwd, env });
    spawnSync("git", ["add", "-A"], { cwd: r.cwd, env });
    const staged = gitOut(r.cwd, ["diff", "--cached", "--name-status"]).trim();
    assert.equal(staged, "", `git add -A must stage nothing, staged: ${staged}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a CLEAN reused worktree advances to the repo's current HEAD; a dirty one is left alone", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-advance-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    const wts = join(base, "wts");
    const r1 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;

    // humans keep pushing: the repo gains a commit after the worktree was created
    writeFileSync(join(repo, "new-work.txt"), "fresh\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "human push"], { cwd: repo, env });
    const repoHead = gitOut(repo, ["rev-parse", "HEAD"]).trim();

    const r2 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true);
    assert.equal(gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim(), repoHead, "clean worktree follows the repo HEAD");
    assert.equal(existsSync(join(r1.cwd, "new-work.txt")), true);

    // model work-in-progress (an untracked file) pins the worktree — never clobbered mid-task
    writeFileSync(join(r1.cwd, "wip.txt"), "uncommitted\n");
    writeFileSync(join(repo, "more.txt"), "more\n");
    spawnSync("git", ["add", "-A"], { cwd: repo, env });
    spawnSync("git", ["commit", "-qm", "another push"], { cwd: repo, env });
    const r3 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r3.ok, true);
    assert.equal(gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim(), repoHead, "dirty worktree stays put");
    assert.equal(existsSync(join(r1.cwd, "wip.txt")), true, "work-in-progress survives");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a clean worktree parked on a feature branch re-detaches to the repo tip; a detached HEAD with unreachable commits stays put", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-branchpark-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    const wts = join(base, "wts");
    const r1 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;

    // A prior turn's model checks out a branch and commits (the live scenario-50 shape): the
    // branch ref keeps those commits reachable, so the next call must re-detach at the repo tip
    // instead of leaving every later turn silently answering from the feature branch.
    spawnSync("git", ["checkout", "-q", "-b", "feature/parked"], { cwd: r1.cwd, env });
    writeFileSync(join(r1.cwd, "parked.txt"), "parked work\n");
    spawnSync("git", ["add", "-A"], { cwd: r1.cwd, env });
    spawnSync("git", ["commit", "-qm", "parked work"], { cwd: r1.cwd, env });
    const branchTip = gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim();
    const repoHead = gitOut(repo, ["rev-parse", "HEAD"]).trim();
    assert.notEqual(branchTip, repoHead);

    const r2 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2.ok, true);
    if (!r2.ok) return;
    assert.equal(gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim(), repoHead, "re-detached at the repo tip");
    assert.equal(gitOut(r1.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "HEAD", "detached, no longer on the branch");
    assert.equal(gitOut(repo, ["rev-parse", "refs/heads/feature/parked"]).trim(), branchTip, "branch ref still holds the parked commits");
    assert.equal(existsSync(join(r1.cwd, "parked.txt")), false, "worktree files reflect the repo tip, not the branch");
    assert.equal(r2.redetachedFrom, "feature/parked", "the displaced branch is reported so the caller can tell the model");

    // A DIRTY worktree parked on a branch stays put — work-in-progress is never clobbered.
    spawnSync("git", ["checkout", "-q", "feature/parked"], { cwd: r1.cwd, env });
    writeFileSync(join(r1.cwd, "wip.txt"), "uncommitted\n");
    const r2b = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2b.ok, true);
    if (!r2b.ok) return;
    assert.equal(gitOut(r1.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "feature/parked", "dirty-on-branch stays on the branch");
    assert.equal(r2b.redetachedFrom, undefined, "no displaced-branch report when nothing moved");
    rmSync(join(r1.cwd, "wip.txt"));

    // ATTACHED at the repo tip (branch tip == repo HEAD) still re-detaches: left attached, the
    // model's next commit would advance the branch instead of landing detached.
    spawnSync("git", ["checkout", "-q", "-b", "at-tip", repoHead], { cwd: r1.cwd, env });
    const r2c = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r2c.ok, true);
    if (!r2c.ok) return;
    assert.equal(gitOut(r1.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "HEAD", "detached even when already at the tip");
    assert.equal(r2c.redetachedFrom, "at-tip");

    // A DETACHED head carrying commits no ref knows is the ONLY pointer to that work — never moved.
    writeFileSync(join(r1.cwd, "orphanable.txt"), "detached work\n");
    spawnSync("git", ["add", "-A"], { cwd: r1.cwd, env });
    spawnSync("git", ["commit", "-qm", "detached work"], { cwd: r1.cwd, env });
    const detachedTip = gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim();
    const r3 = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r3.ok, true);
    if (!r3.ok) return;
    assert.equal(gitOut(r1.cwd, ["rev-parse", "HEAD"]).trim(), detachedTip, "unreachable detached commits stay put");
    assert.equal(r3.redetachedFrom, undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("findRelativeRemotes: flags ../, ./, bare relative and relative pushurl; ignores absolute/scheme/scp and remote-less repos", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-relrem-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const env = gitEnv();
    assert.deepEqual(await findRelativeRemotes(repo), [], "no remotes → nothing flagged");
    spawnSync("git", ["remote", "add", "origin", "../upstream.git"], { cwd: repo, env });
    spawnSync("git", ["remote", "add", "local", "./sibling.git"], { cwd: repo, env });
    spawnSync("git", ["remote", "add", "bare", "repos/inner.git"], { cwd: repo, env });
    spawnSync("git", ["remote", "add", "mirror", join(base, "mirror.git")], { cwd: repo, env });
    spawnSync("git", ["remote", "add", "hosted", "https://example.com/r.git"], { cwd: repo, env });
    spawnSync("git", ["remote", "add", "scp", "git@example.com:r.git"], { cwd: repo, env });
    // pushurl is the key git actually prefers for pushes — a relative one on an otherwise-absolute
    // remote is the sneakiest variant of the footgun.
    spawnSync("git", ["config", "remote.hosted.pushurl", "../push-mirror.git"], { cwd: repo, env });
    const flagged = await findRelativeRemotes(repo);
    assert.deepEqual(
      flagged.sort(),
      ["bare → repos/inner.git", "hosted (pushurl) → ../push-mirror.git", "local → ./sibling.git", "origin → ../upstream.git"],
      "relative url/pushurl values flagged; absolute path, https and scp-like untouched",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("prepareWorktree: a commit made in the worktree is visible in the main repo's refs (auto-close signal)", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-wt-refs-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const wts = join(base, "wts");
    const r = await prepareWorktree({ repoRoot: repo, worktreesDir: wts });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const env = gitEnv();
    spawnSync("git", ["checkout", "-q", "-b", "feature/x"], { cwd: r.cwd, env });
    writeFileSync(join(r.cwd, "feature.txt"), "work\n");
    spawnSync("git", ["add", "-A"], { cwd: r.cwd, env });
    spawnSync("git", ["commit", "-qm", "feature work"], { cwd: r.cwd, env });
    const refs = gitOut(repo, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
    assert.match(refs, /refs\/heads\/feature\/x/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("protectTrackedStripEntries: no-op on a worktree with no tracked strip entries", async () => {
  const base = mkdtempSync(join(tmpdir(), "oc-protect-"));
  try {
    const repo = join(base, "repo");
    initRepo(repo);
    const r = await prepareWorktree({ repoRoot: repo, worktreesDir: join(base, "wts") });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(await protectTrackedStripEntries(r.cwd), { ok: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
