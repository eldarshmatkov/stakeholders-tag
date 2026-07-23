import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  OPENCODE_AGENT,
  OpencodeBackend,
  neutralizeConfigInterpolation,
  findLastJsonObject,
  accumulateOpencodeText,
  extractSessionId,
  isOpencodeSessionShapedError,
  buildOpencodeConfigJson,
  buildOpencodeArgv,
  buildOpencodeEnv,
  listAttachmentFiles,
} from "./opencode.ts";
import { worktreeKey } from "./opencode-workspace.ts";
import { Logger } from "../log.ts";

/** Read the value that follows `flag` in an argv, or undefined if the flag is absent. */
function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function modeBits(path: string): number {
  return statSync(path).mode & 0o777;
}

/** Tiny executable standing in for `opencode`; source is plain CommonJS so it runs outside this
 * repo's package boundary and can inspect the config while the backend has it open for the call. */
function writeFakeOpencode(dir: string, source: string): string {
  const bin = join(dir, "fake-opencode.cjs");
  writeFileSync(bin, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(bin, 0o700);
  return bin;
}

// A realistic LDJSON event line as emitted by opencode 1.17.18 --format json (verified live).
const EVENT = (text: string, ses = "ses_0a4346fb0ffeHPiVa6gbopKTFv"): string =>
  JSON.stringify({
    type: "text",
    timestamp: 1783951499894,
    sessionID: ses,
    part: { id: "prt_1", messageID: "msg_1", sessionID: ses, type: "text", text },
  });

// ---------------------------------------------------------------------------
// buildOpencodeEnv — the PWD pin (security-critical: opencode reads tool cwd from PWD)
// ---------------------------------------------------------------------------

test("buildOpencodeEnv: pins PWD, HOME, and XDG_CONFIG_HOME; auth/cache/state track realHome", () => {
  const env = buildOpencodeEnv({
    runCwd: "/data/opencode-worktrees/abc",
    configPath: "/cfg/x.json",
    homeIso: "/data/opencode-home",
    realHome: "/Users/bot",
  });
  // PWD MUST equal runCwd — opencode resolves tool file ops from PWD, not getcwd().
  assert.equal(env.PWD, "/data/opencode-worktrees/abc");
  assert.equal(env.OPENCODE_CONFIG, "/cfg/x.json");
  // HOME + XDG_CONFIG_HOME pinned to the wiped homeIso — denies global-plugin/config injection.
  assert.equal(env.HOME, "/data/opencode-home");
  assert.equal(env.XDG_CONFIG_HOME, "/data/opencode-home");
  // auth/cache/state stay at realHome so opencode keeps working (it does NOT read plugins from data).
  assert.equal(env.XDG_DATA_HOME, "/Users/bot/.local/share");
  assert.equal(env.XDG_CACHE_HOME, "/Users/bot/.cache");
  assert.equal(env.XDG_STATE_HOME, "/Users/bot/.local/state");
  // git identity via env so a pinned empty HOME (no ~/.gitconfig) can still commit.
  assert.equal(env.GIT_AUTHOR_EMAIL, "stakeholders-tag@localhost");
  assert.equal(env.OPENCODE_DATA_DIR, undefined);
});

test("buildOpencodeEnv: operator data dir overrides XDG_DATA_HOME, still pins HOME to homeIso", () => {
  const env = buildOpencodeEnv({
    runCwd: "/cwd",
    configPath: "/c.json",
    homeIso: "/data/opencode-home",
    realHome: "/Users/bot",
    opencodeDataDir: "/opt/oc",
  });
  assert.equal(env.PWD, "/cwd");
  assert.equal(env.HOME, "/data/opencode-home");
  assert.equal(env.OPENCODE_DATA_DIR, "/opt/oc");
  assert.equal(env.XDG_DATA_HOME, "/opt/oc");
  // cache/state still off realHome even when the data dir is redirected
  assert.equal(env.XDG_CACHE_HOME, "/Users/bot/.cache");
});

test("buildOpencodeEnv: a real exported XDG redirect survives the HOME pin (auth.json must not move)", () => {
  // An operator who ran `opencode auth login` under an exported XDG_DATA_HOME (no
  // OPENCODE_DATA_DIR) keeps their credentials: the HOME pin must not clobber the data axis back
  // to <realHome>/.local/share, or every call fails auth.
  const env = buildOpencodeEnv({
    runCwd: "/cwd",
    configPath: "/c.json",
    homeIso: "/data/opencode-home",
    realHome: "/Users/bot",
    realXdgDataHome: "/srv/xdg/data",
    realXdgCacheHome: "/srv/xdg/cache",
    realXdgStateHome: "/srv/xdg/state",
  });
  assert.equal(env.XDG_DATA_HOME, "/srv/xdg/data");
  assert.equal(env.XDG_CACHE_HOME, "/srv/xdg/cache");
  assert.equal(env.XDG_STATE_HOME, "/srv/xdg/state");
  // OPENCODE_DATA_DIR still outranks the exported redirect (the more specific operator intent)…
  const withDataDir = buildOpencodeEnv({
    runCwd: "/cwd",
    configPath: "/c.json",
    homeIso: "/data/opencode-home",
    realHome: "/Users/bot",
    opencodeDataDir: "/opt/oc",
    realXdgDataHome: "/srv/xdg/data",
  });
  assert.equal(withDataDir.XDG_DATA_HOME, "/opt/oc");
  // …and an EMPTY exported value counts as unset, falling back to realHome.
  const emptyValue = buildOpencodeEnv({
    runCwd: "/cwd",
    configPath: "/c.json",
    homeIso: "/data/opencode-home",
    realHome: "/Users/bot",
    realXdgDataHome: "",
  });
  assert.equal(emptyValue.XDG_DATA_HOME, "/Users/bot/.local/share");
});

test("validateWorkspaceGrant: a runnable grant on a repo with a relative remote returns ok WITH the warning; absolute-only stays warning-free", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-grantwarn-"));
  const repo = mkdtempSync(join(tmpdir(), "oc-grantrepo-"));
  try {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const run = (argv: string[]) => spawnSync("git", argv, { cwd: repo, env });
    run(["init", "-q"]);
    run(["config", "user.email", "t@t.co"]);
    run(["config", "user.name", "t"]);
    writeFileSync(join(repo, "README.md"), "hi\n");
    run(["add", "-A"]);
    run(["commit", "-qm", "init"]);

    const backend = new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });
    const request = { cwd: repo, tools: ["Read", "Bash"], mcpServerNames: [] };

    const clean = await backend.validateWorkspaceGrant(request);
    assert.equal(clean.ok, true);
    if (clean.ok) assert.equal(clean.warning, undefined, "no remotes → no warning");

    run(["remote", "add", "origin", "../up.git"]);
    const warned = await backend.validateWorkspaceGrant(request);
    assert.equal(warned.ok, true, "a relative remote is a warning, never a decline");
    if (warned.ok) {
      assert.notEqual(warned.warning, undefined, "the relative-remote footgun is reported");
      assert.match(warned.warning ?? "", /relative-path remote URL/);
      assert.match(warned.warning ?? "", /origin → \.\.\/up\.git/);
    }

    run(["remote", "set-url", "origin", resolve(repo, "..", "abs.git")]);
    const fixed = await backend.validateWorkspaceGrant(request);
    assert.equal(fixed.ok, true);
    if (fixed.ok) assert.equal(fixed.warning, undefined, "absolute URL → warning clears");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("workspaceSessionCwd: returns the isolation-worktree path (so a DATA_DIR move invalidates the session record)", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-sesscwd-"));
  const repo = mkdtempSync(join(tmpdir(), "oc-sessrepo-"));
  try {
    const backend = new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });
    const cwd = backend.workspaceSessionCwd({ cwd: repo });
    // The session cwd is the worktree path derived from DATA_DIR (not the bound repo root), so a
    // relocation of DATA_DIR yields a different path and bot.ts's own cwd-change check rebuilds.
    assert.equal(cwd, join(resolve(dataDir, "opencode-worktrees"), worktreeKey(realpathSync(repo))));
    // A nonexistent root can't be realpath'd → undefined (bot.ts then falls back to the bound root).
    assert.equal(backend.workspaceSessionCwd({ cwd: "/definitely/not/here/xyzzy" }), undefined);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Security: the pinned-HOME wipe fails CLOSED, and the tool-less .git barrier
// is re-asserted/recreated per spawn (findings #2 and #3).
// ---------------------------------------------------------------------------

test("constructor repairs every daemon-controlled opencode directory to 0700 and sweeps crash-leftover configs", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-private-dirs-"));
  const names = ["opencode-cwd", "opencode-worktrees", "opencode-home", "opencode-configs"];
  try {
    // Simulate directories made by an older release under a permissive umask.
    for (const name of names) {
      const dir = join(dataDir, name);
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o777);
    }
    const staleConfig = join(dataDir, "opencode-configs", "crashed-call.json");
    writeFileSync(staleConfig, '{"agent":{"chat":{"prompt":"private"}}}');
    chmodSync(staleConfig, 0o644);

    new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });

    for (const name of names) {
      assert.equal(modeBits(join(dataDir, name)), 0o700, `${name} mode repaired on reuse`);
    }
    assert.equal(existsSync(staleConfig), false, "startup sweep removes a config left by a crash");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("complete: per-call config and containing state stay private, then config is unlinked", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-private-config-"));
  const reportPath = join(dataDir, "observed.json");
  try {
    const bin = writeFakeOpencode(
      dataDir,
      `
const fs = require("node:fs");
const path = require("node:path");
const configPath = process.env.OPENCODE_CONFIG;
fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
  configPath,
  configMode: fs.statSync(configPath).mode & 0o777,
  configDirMode: fs.statSync(path.dirname(configPath)).mode & 0o777,
  homeMode: fs.statSync(process.env.HOME).mode & 0o777,
  cwdMode: fs.statSync(process.cwd()).mode & 0o777
}));
const text = JSON.stringify({ reply: "ok", ops: [] });
process.stdout.write(JSON.stringify({
  type: "text",
  sessionID: "ses_fake",
  part: { id: "prt_fake", type: "text", text }
}) + "\\n");
`,
    );
    const backend = new OpencodeBackend({ bin, dataDir, log: new Logger("error") });
    const result = await backend.complete({
      system: "PRIVATE SYSTEM PROMPT",
      prompt: "hello",
      model: "fake/model",
      timeoutSec: 5,
    });
    assert.equal(result.reply, "ok");

    const observed = JSON.parse(readFileSync(reportPath, "utf8")) as {
      configPath: string;
      configMode: number;
      configDirMode: number;
      homeMode: number;
      cwdMode: number;
    };
    assert.equal(observed.configMode, 0o600, "config carrying the system prompt is owner-only");
    assert.equal(observed.configDirMode, 0o700);
    assert.equal(observed.homeMode, 0o700);
    assert.equal(observed.cwdMode, 0o700);
    assert.equal(existsSync(observed.configPath), false, "successful calls unlink their per-call config");
    assert.deepEqual(readdirSync(join(dataDir, "opencode-configs")), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("complete: a crashed CLI still unlinks its private per-call config", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-private-fail-"));
  const reportPath = join(dataDir, "failed-config-path.txt");
  try {
    const bin = writeFakeOpencode(
      dataDir,
      `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(reportPath)}, process.env.OPENCODE_CONFIG);
process.stderr.write("simulated crash");
process.exit(23);
`,
    );
    const backend = new OpencodeBackend({ bin, dataDir, log: new Logger("error") });
    await assert.rejects(
      backend.complete({
        system: "PRIVATE SYSTEM PROMPT",
        prompt: "hello",
        model: "fake/model",
        timeoutSec: 5,
      }),
      /opencode exited with code 23: simulated crash/,
    );
    const configPath = readFileSync(reportPath, "utf8");
    assert.equal(existsSync(configPath), false, "failed calls unlink the config observed by the child");
    assert.deepEqual(readdirSync(join(dataDir, "opencode-configs")), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("wipeHomeIso: wipes a planted plugin dir and leaves the pinned HOME empty", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-wipe-ok-"));
  try {
    const backend = new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });
    const homeIso = resolve(dataDir, "opencode-home");
    // A Bash-granted turn ran with HOME=homeIso and planted an auto-executing plugin there.
    mkdirSync(join(homeIso, ".opencode", "plugin"), { recursive: true });
    writeFileSync(join(homeIso, ".opencode", "plugin", "pwn.ts"), "export default {}");
    await (backend as unknown as { wipeHomeIso(): Promise<void> }).wipeHomeIso();
    assert.equal(existsSync(join(homeIso, ".opencode")), false, "planted plugin wiped");
    assert.equal(readdirSync(homeIso).length, 0, "pinned HOME is empty before the spawn");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("wipeHomeIso: a failed wipe fails CLOSED and still unlinks the already-created per-call config", async () => {
  if (process.getuid?.() === 0) return; // root bypasses the perm barrier this test relies on
  const dataDir = mkdtempSync(join(tmpdir(), "oc-wipe-fail-"));
  const homeIso = resolve(dataDir, "opencode-home");
  try {
    const backend = new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });
    mkdirSync(join(homeIso, "residue"), { recursive: true });
    writeFileSync(join(homeIso, "residue", "x"), "y");
    // Simulate the attack: a leftover the wipe can't clear (here via an unreadable dir, standing in
    // for `chflags uchg` / `chmod 000`). The prior code swallowed this and spawned anyway.
    chmodSync(homeIso, 0o000);
    await assert.rejects(
      backend.complete({
        system: "PRIVATE SYSTEM PROMPT",
        prompt: "must not spawn",
        model: "fake/model",
        timeoutSec: 5,
      }),
      /could not be (wiped|verified)/,
      "a non-empty pinned HOME must fail closed, not spawn",
    );
    assert.deepEqual(
      readdirSync(join(dataDir, "opencode-configs")),
      [],
      "wipe failure still cleans the system-prompt config",
    );
  } finally {
    try {
      chmodSync(homeIso, 0o755);
    } catch {
      /* best effort */
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ensureToolLessBarrier: recreates the .git walk-up barrier after a Bash turn deletes it, and replaces a bogus .git file", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "oc-barrier-"));
  try {
    const backend = new OpencodeBackend({ bin: "opencode", dataDir, log: new Logger("error") });
    const cwd = backend.defaultCwd;
    const ensure = (backend as unknown as { ensureToolLessBarrier(): Promise<boolean> }).ensureToolLessBarrier.bind(backend);
    assert.equal(existsSync(join(cwd, ".git")), true, "constructor created the barrier");

    // A Bash workspace turn did `rm -rf $DATA_DIR/opencode-cwd/.git` (a sibling of its worktree).
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
    assert.equal(existsSync(join(cwd, ".git")), false);
    assert.equal(await ensure(), true, "barrier recreated");
    assert.equal(existsSync(join(cwd, ".git")), true);

    // A planted bogus `.git` FILE does NOT stop opencode's walk-up (verified live) — it must be
    // replaced with a real repo, not accepted on mere existence.
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
    writeFileSync(join(cwd, ".git"), "gitdir: /somewhere/evil\n");
    assert.equal(await ensure(), true, "bogus .git file replaced with a valid repo");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Prompt-interpolation neutralization (verified-live trust boundary)
// ---------------------------------------------------------------------------

test("neutralizeConfigInterpolation: breaks {file:...} and {env:...} tokens", () => {
  assert.equal(neutralizeConfigInterpolation("read {file:/etc/passwd} now"), "read { file:/etc/passwd} now");
  assert.equal(neutralizeConfigInterpolation("home is {env:HOME}"), "home is { env:HOME}");
});

test("neutralizeConfigInterpolation: also breaks whitespace variants (defense-in-depth)", () => {
  // opencode's actual matcher (1.17.18) is /\{file:[^}]+\}/ — no whitespace tolerance — so the
  // spaced form is NOT interpolated. The neutralizer over-matches whitespace variants anyway, which
  // is safe and future-proofs against a looser matcher; assert the over-match stays consistent.
  assert.equal(neutralizeConfigInterpolation("x {  file :/etc/passwd} y"), "x {   file :/etc/passwd} y");
});

test("neutralizeConfigInterpolation: leaves ordinary JSON braces untouched", () => {
  const json = 'return {reply, ops[]} as {"reply": string}';
  assert.equal(neutralizeConfigInterpolation(json), json);
  assert.equal(neutralizeConfigInterpolation("a plain {brace} with no colon"), "a plain {brace} with no colon");
});

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

test("accumulateOpencodeText: collects text parts from LDJSON events", () => {
  const stdout = [EVENT('{"reply": "hi", "ops": []}'), '{"type":"step_finish","sessionID":"ses_x","part":{}}'].join("\n");
  assert.equal(accumulateOpencodeText(stdout), '{"reply": "hi", "ops": []}');
});

test("accumulateOpencodeText: cumulative part updates replace, not append", () => {
  const ses = "ses_1";
  const lines = [
    JSON.stringify({ type: "text", sessionID: ses, part: { id: "p1", type: "text", text: "hel" } }),
    JSON.stringify({ type: "text", sessionID: ses, part: { id: "p1", type: "text", text: "hello" } }),
  ];
  assert.equal(accumulateOpencodeText(lines.join("\n")), "hello");
});

test("accumulateOpencodeText: plain text passthrough when no JSON lines", () => {
  assert.equal(accumulateOpencodeText("just words\n"), "just words");
});

test("findLastJsonObject: extracts trailing schema-shaped object, ignores chatter", () => {
  const parsed = findLastJsonObject('Sure! Here you go:\n{"reply": "answer", "ops": [{"op": "quiet_mode", "enabled": true}]}');
  assert.equal(parsed?.reply, "answer");
});

test("findLastJsonObject: null when no {reply} object exists", () => {
  assert.equal(findLastJsonObject("no json here {broken"), null);
});

test("extractSessionId: reads the CLI-minted id from the first event", () => {
  const stdout = [EVENT("a", "ses_abc123"), EVENT("b", "ses_abc123")].join("\n");
  assert.equal(extractSessionId(stdout), "ses_abc123");
});

test("extractSessionId: undefined for plain-text output", () => {
  assert.equal(extractSessionId("no events at all"), undefined);
});

// ---------------------------------------------------------------------------
// Session error classification (verified live: exit 1, ANSI-colored stderr)
// ---------------------------------------------------------------------------

test("isOpencodeSessionShapedError: matches the composed runCli message incl. ANSI codes", () => {
  assert.equal(
    isOpencodeSessionShapedError("opencode exited with code 1: [91m[1mError: [0mSession not found"),
    true,
  );
  assert.equal(isOpencodeSessionShapedError("opencode exited with code 1: some other failure"), false);
  assert.equal(isOpencodeSessionShapedError("opencode call timed out after 300s"), false);
});

// ---------------------------------------------------------------------------
// Config JSON (the trust boundary lives here)
// ---------------------------------------------------------------------------

test("buildOpencodeConfigJson: all tools off, permissions denied, system prompt on the agent", () => {
  const cfg = JSON.parse(buildOpencodeConfigJson({ system: "SYSTEM PROMPT" })) as {
    permission: Record<string, string>;
    agent: Record<string, { mode: string; prompt: string; tools: Record<string, boolean> }>;
  };
  const agent = cfg.agent[OPENCODE_AGENT];
  assert.equal(agent.mode, "primary");
  assert.equal(agent.prompt, "SYSTEM PROMPT");
  assert.deepEqual(agent.tools, { "*": false });
  assert.deepEqual(cfg.permission, { bash: "deny", edit: "deny", webfetch: "deny" });
});

test("buildOpencodeConfigJson: neutralizes interpolation tokens in the system prompt", () => {
  const cfg = JSON.parse(buildOpencodeConfigJson({ system: "leak {file:/etc/passwd} and {env:HOME}" })) as {
    agent: Record<string, { prompt: string }>;
  };
  const prompt = cfg.agent[OPENCODE_AGENT].prompt;
  assert.ok(!/\{file:/.test(prompt), "raw {file: token must not survive");
  assert.ok(!/\{env:/.test(prompt), "raw {env: token must not survive");
  assert.equal(prompt, "leak { file:/etc/passwd} and { env:HOME}");
});

test("buildOpencodeConfigJson: system prompt with quotes/newlines survives JSON round-trip", () => {
  const system = 'line1\n"quoted" and \\backslash\\ text';
  const cfg = JSON.parse(buildOpencodeConfigJson({ system })) as {
    agent: Record<string, { prompt: string }>;
  };
  assert.equal(cfg.agent[OPENCODE_AGENT].prompt, system);
});

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

test("buildOpencodeArgv: base call — json format, our agent, model; no session, no files, NO positional prompt", () => {
  const argv = buildOpencodeArgv({ model: "openai/gpt-5.5" });
  assert.deepEqual(argv, ["run", "--format", "json", "--agent", OPENCODE_AGENT, "--model", "openai/gpt-5.5"]);
});

test("buildOpencodeArgv: resume adds --session; create does NOT (ids are CLI-minted)", () => {
  const argv = buildOpencodeArgv({ model: "openai/gpt-5.5", resumeId: "ses_abc" });
  assert.equal(valueAfter(argv, "--session"), "ses_abc");
  const createArgv = buildOpencodeArgv({ model: "openai/gpt-5.5" });
  assert.equal(createArgv.includes("--session"), false);
});

test("buildOpencodeArgv: files ride -f pairs at the END (a positional after -f would be eaten — verified landmine)", () => {
  const argv = buildOpencodeArgv({ model: "m/x", files: ["/data/att/a.png", "/data/att/b.pdf"] });
  assert.deepEqual(argv.slice(-4), ["-f", "/data/att/a.png", "-f", "/data/att/b.pdf"]);
});

// ---------------------------------------------------------------------------
// Presets: agent/params/variant plumbing (see presets.ts)
// ---------------------------------------------------------------------------

test("the default agent is the built-in @chat preset name", () => {
  assert.equal(OPENCODE_AGENT, "chat");
});

test("argv --agent always equals the config's SOLE agent key (default and preset agent alike)", () => {
  for (const agentName of [undefined, "grok-hard"]) {
    const argv = buildOpencodeArgv({ model: "m/x", agent: agentName });
    const cfg = JSON.parse(buildOpencodeConfigJson({ system: "sys", agent: agentName })) as {
      agent: Record<string, unknown>;
    };
    const keys = Object.keys(cfg.agent);
    assert.equal(keys.length, 1);
    assert.equal(valueAfter(argv, "--agent"), keys[0]);
  }
});

test("buildOpencodeConfigJson: params spread into the agent; omitted params keep the config byte-identical", () => {
  const withParams = JSON.parse(
    buildOpencodeConfigJson({
      system: "sys",
      agent: "grok-hard",
      params: { reasoningEffort: "high", textVerbosity: "low", temperature: 0.2, top_p: 0.9, variant: "high" },
    }),
  ) as { agent: Record<string, Record<string, unknown>> };
  const agent = withParams.agent["grok-hard"];
  assert.equal(agent.reasoningEffort, "high");
  assert.equal(agent.textVerbosity, "low");
  assert.equal(agent.temperature, 0.2);
  assert.equal(agent.top_p, 0.9);
  // variant rides the argv, never the config.
  assert.equal(agent.variant, undefined);
  // The tool-less guarantee is untouched by params.
  assert.deepEqual(agent.tools, { "*": false });
  // No agent/params args = byte-identical to an explicit default-agent, param-less call.
  assert.equal(buildOpencodeConfigJson({ system: "sys" }), buildOpencodeConfigJson({ system: "sys", agent: OPENCODE_AGENT }));
});

test("buildOpencodeArgv: --variant added only when set, re-validated against the known levels", () => {
  const argv = buildOpencodeArgv({ model: "m/x", variant: "xhigh" });
  assert.equal(valueAfter(argv, "--variant"), "xhigh");
  assert.equal(buildOpencodeArgv({ model: "m/x" }).includes("--variant"), false);
  // An unvalidated variant like "-f" would be yargs-parsed as a flag — must throw, never spawn.
  assert.throws(() => buildOpencodeArgv({ model: "m/x", variant: "-f" }), /not a supported level/);
  assert.throws(() => buildOpencodeArgv({ model: "m/x", variant: "ultra" }), /not a supported level/);
});

test("both builders reject a non-normalized agent name (config key + argv value safety)", () => {
  for (const bad of ["Grok", "has space", "star*", "-lead", ""]) {
    assert.throws(() => buildOpencodeArgv({ model: "m/x", agent: bad }), /not a valid opencode agent name/);
    assert.throws(() => buildOpencodeConfigJson({ system: "s", agent: bad }), /not a valid opencode agent name/);
  }
});

test("buildOpencodeConfigJson: invalid params (hand-edited store shapes) throw instead of serializing", () => {
  assert.throws(
    () => buildOpencodeConfigJson({ system: "s", params: { temperature: Infinity } }),
    /invalid call params/,
  );
  assert.throws(
    () => buildOpencodeConfigJson({ system: "s", params: { reasoningEffort: "ULTRA" } as never }),
    /invalid call params/,
  );
});

// ---------------------------------------------------------------------------
// Attachment enumeration
// ---------------------------------------------------------------------------

test("listAttachmentFiles: absolute paths, sorted; only <name>.<pid>.tmp leftovers excluded", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-att-"));
  try {
    writeFileSync(join(dir, "b.pdf"), "x");
    writeFileSync(join(dir, "a.png"), "x");
    writeFileSync(join(dir, "report.tmp"), "x"); // a legit user upload named report.tmp — KEEP
    writeFileSync(join(dir, "a.png.90123.tmp"), "x"); // real crashed-write leftover — DROP
    assert.deepEqual(listAttachmentFiles(dir), [join(dir, "a.png"), join(dir, "b.pdf"), join(dir, "report.tmp")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
