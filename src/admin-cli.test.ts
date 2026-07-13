import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nonEmpty, mattermostId, mmUsername, sanitizeForTerminal, collectChannelRows } from "./admin-cli.ts";
import type { AdminConfig } from "./admin.ts";
import type { MattermostClient } from "./mattermost.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore } from "./routines.ts";

// fileURLToPath, not URL.pathname: pathname keeps percent-encoding, which
// breaks spawning from a checkout path that contains spaces.
const ADMIN_CLI_PATH = fileURLToPath(new URL("./admin-cli.ts", import.meta.url));

test("nonEmpty: trims and passes through non-empty values", () => {
  assert.equal(nonEmpty("  chan1  ", "channelId"), "chan1");
  assert.equal(nonEmpty("chan1", "channelId"), "chan1");
});

// nonEmpty("", ...) / nonEmpty(undefined, ...) call fail(), which does
// process.exit(1) — not asserted here since that would tear down the whole
// `node --test` process; that path is exercised manually via the CLI itself
// (see the subprocess test below for mattermostId's equivalent reject path).

test("mattermostId: trims and passes through id-shaped values", () => {
  assert.equal(mattermostId("  chan1  ", "channelId"), "chan1");
  assert.equal(mattermostId("abcDEF012-_", "channelId"), "abcDEF012-_");
});

test("mmUsername: strips a leading @, lowercases, allows dots that mattermostId rejects", () => {
  assert.equal(mmUsername("@Marta", "username"), "marta");
  assert.equal(mmUsername("  jane.doe ", "username"), "jane.doe");
  assert.equal(mmUsername("dev_ops-2", "username"), "dev_ops-2");
});

test("mmUsername via the real CLI: control chars in a username are rejected before any live lookup", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-cli-"));
  try {
    const run = spawnSync(process.execPath, [ADMIN_CLI_PATH, "set-role", "main", "user\x1b[2J", "design"], {
      env: { ...process.env, BOT_TOKEN: "", DATA_DIR: dir },
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /must look like a Mattermost username/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mattermostId via the real CLI: rejects control chars and oversized input (exit 1, no mutation), accepts a normal id", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-cli-"));
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [ADMIN_CLI_PATH, ...args], {
        env: { ...process.env, BOT_TOKEN: "", DATA_DIR: dir },
        encoding: "utf8",
      });

    const controlChar = run("allow-channel", "chan\x1b[2Jpwned");
    assert.equal(controlChar.status, 1);
    assert.match(controlChar.stderr, /must look like a Mattermost id/);

    const tooLong = run("allow-channel", "a".repeat(65));
    assert.equal(tooLong.status, 1);
    assert.match(tooLong.stderr, /must look like a Mattermost id/);

    const ok = run("allow-channel", "chan1");
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /channel chan1 allowed/);

    const show = run("show");
    assert.equal(show.status, 0);
    assert.deepEqual(JSON.parse(show.stdout).allowedChannels, ["chan1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectChannelRows: one team's API failure is isolated — other teams' rows still come back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-cli-"));
  try {
    const memory = new MemoryStore(dir);
    const routines = new RoutineStore(dir);
    const fakeMm = {
      async getMyTeams() {
        return [
          { id: "team1", name: "team1", display_name: "Team One" },
          { id: "team2", name: "team2", display_name: "Team Two" },
        ];
      },
      async getMyChannelsForTeam(teamId: string) {
        if (teamId === "team2") throw new Error("simulated API failure");
        return [{ id: "chanA", type: "O", name: "general", display_name: "General", team_id: "team1" }];
      },
    };
    const admin: AdminConfig = {
      channelPolicy: "open",
      allowedChannels: [],
      allowedTeams: [],
      globalInstructions: "",
      channelInstructions: {},
    };

    const originalError = console.error;
    let loggedTeamTwoFailure = false;
    console.error = (msg?: unknown) => {
      if (typeof msg === "string" && msg.includes("Team Two")) loggedTeamTwoFailure = true;
    };
    try {
      const rows = await collectChannelRows(fakeMm as unknown as MattermostClient, admin, memory, routines);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].channel.id, "chanA");
      assert.equal(loggedTeamTwoFailure, true);
    } finally {
      console.error = originalError;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeForTerminal: plain text passes through unchanged", () => {
  assert.equal(sanitizeForTerminal("remember to deploy on Fridays"), "remember to deploy on Fridays");
});

test("sanitizeForTerminal: preserves tabs and newlines", () => {
  assert.equal(sanitizeForTerminal("line one\nline two\tindented"), "line one\nline two\tindented");
});

test("sanitizeForTerminal: escapes ESC and other control chars so they can't reach the TTY raw", () => {
  const withEscapeSequence = "hello \x1b[2J\x1b[Hpwned";
  const sanitized = sanitizeForTerminal(withEscapeSequence);
  assert.equal(sanitized.includes("\x1b"), false);
  assert.equal(sanitized, "hello \\x1b[2J\\x1b[Hpwned");
});

test("sanitizeForTerminal: escapes NUL and other C0 control chars", () => {
  assert.equal(sanitizeForTerminal("a\x00b\x07c"), "a\\x00b\\x07c");
});

test("set-task-status via the real CLI: an invalid status is rejected before any live lookup", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-cli-"));
  try {
    const run = spawnSync(process.execPath, [ADMIN_CLI_PATH, "set-task-status", "main", "task123", "shipped"], {
      env: { ...process.env, BOT_TOKEN: "", DATA_DIR: dir },
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /status must be one of/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
