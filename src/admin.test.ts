import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminStore, resolveChannelAllowed } from "./admin.ts";

test("admin: defaults to open policy with empty lists/instructions", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    const store = new AdminStore(dir);
    assert.deepEqual(store.get(), {
      channelPolicy: "open",
      allowedChannels: [],
      allowedTeams: [],
      globalInstructions: "",
      channelInstructions: {},
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin: set/clear policy, allow/deny channel+team round-trip and persist to disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    const store = new AdminStore(dir);

    store.setPolicy("allowlist");
    assert.equal(store.get().channelPolicy, "allowlist");

    store.allowChannel("chan1");
    store.allowChannel("chan1"); // idempotent, no duplicate
    store.allowChannel("chan2");
    assert.deepEqual(store.get().allowedChannels, ["chan1", "chan2"]);

    store.denyChannel("chan1");
    assert.deepEqual(store.get().allowedChannels, ["chan2"]);
    store.denyChannel("not-there"); // no-op, doesn't throw
    assert.deepEqual(store.get().allowedChannels, ["chan2"]);

    store.allowTeam("team1");
    assert.deepEqual(store.get().allowedTeams, ["team1"]);
    store.denyTeam("team1");
    assert.deepEqual(store.get().allowedTeams, []);

    store.setPolicy("open");
    assert.equal(store.get().channelPolicy, "open");

    // A fresh store instance reads the same data back from disk.
    const reopened = new AdminStore(dir);
    assert.deepEqual(reopened.get().allowedChannels, ["chan2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin: set/clear global and channel instructions round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    const store = new AdminStore(dir);

    store.setGlobalInstructions("Always CC #compliance on external replies.");
    assert.equal(store.get().globalInstructions, "Always CC #compliance on external replies.");
    store.clearGlobalInstructions();
    assert.equal(store.get().globalInstructions, "");

    store.setChannelInstructions("chanA", "This channel is finance-only.");
    store.setChannelInstructions("chanB", "This channel is support-only.");
    assert.deepEqual(store.get().channelInstructions, {
      chanA: "This channel is finance-only.",
      chanB: "This channel is support-only.",
    });

    store.clearChannelInstructions("chanA");
    assert.deepEqual(store.get().channelInstructions, { chanB: "This channel is support-only." });
    store.clearChannelInstructions("nonexistent"); // no-op, doesn't throw

    const reopened = new AdminStore(dir);
    assert.deepEqual(reopened.get().channelInstructions, { chanB: "This channel is support-only." });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin: bootstrap env vars seed admin.json only on first run, ignored once it exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    const first = new AdminStore(dir, {
      channelPolicy: "allowlist",
      allowedChannels: ["seed-chan"],
      allowedTeams: ["seed-team"],
      globalInstructions: "seeded instructions",
    });
    assert.deepEqual(first.get(), {
      channelPolicy: "allowlist",
      allowedChannels: ["seed-chan"],
      allowedTeams: ["seed-team"],
      globalInstructions: "seeded instructions",
      channelInstructions: {},
    });

    // A later boot with DIFFERENT bootstrap values is ignored: admin.json,
    // once it exists, is the sole source of truth.
    const second = new AdminStore(dir, {
      channelPolicy: "open",
      allowedChannels: ["different-chan"],
      allowedTeams: [],
      globalInstructions: "should not apply",
    });
    assert.deepEqual(second.get(), {
      channelPolicy: "allowlist",
      allowedChannels: ["seed-chan"],
      allowedTeams: ["seed-team"],
      globalInstructions: "seeded instructions",
      channelInstructions: {},
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin: a bootstrap CHANNEL_POLICY typo seeds allowlist (fails CLOSED), never open", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    // Operator meant "allowlist" but mistyped; the allowlist they also set must not be silently
    // ignored by falling back to fully-permissive "open".
    const store = new AdminStore(dir, {
      channelPolicy: "allow_list",
      allowedChannels: ["seed-chan"],
      allowedTeams: [],
      globalInstructions: "",
    });
    assert.equal(store.get().channelPolicy, "allowlist");
    // Sanity: the literal "open" still opens up, so the default demo flow is unchanged.
    const dir2 = mkdtempSync(join(tmpdir(), "ctm-admin-"));
    try {
      const open = new AdminStore(dir2, { channelPolicy: "open", allowedChannels: [], allowedTeams: [], globalInstructions: "" });
      assert.equal(open.get().channelPolicy, "open");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("admin: a hand-edited admin.json with a garbled channelPolicy fails CLOSED (allowlist), not open", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-admin-"));
  try {
    // Well-formed JSON, but channelPolicy is a typo/wrong-case value — this
    // must never be silently interpreted as the fully-permissive "open".
    writeFileSync(
      join(dir, "admin.json"),
      JSON.stringify({ channelPolicy: "Allowlist", allowedChannels: ["chan1"], allowedTeams: [] }),
    );
    const store = new AdminStore(dir);
    assert.equal(store.get().channelPolicy, "allowlist");
    assert.deepEqual(store.get().allowedChannels, ["chan1"]);

    // Same for a nonsense value and a missing field entirely.
    writeFileSync(join(dir, "admin.json"), JSON.stringify({ channelPolicy: "nonsense" }));
    assert.equal(new AdminStore(dir).get().channelPolicy, "allowlist");

    writeFileSync(join(dir, "admin.json"), JSON.stringify({}));
    assert.equal(new AdminStore(dir).get().channelPolicy, "allowlist");

    // The exact, valid strings still pass through unchanged.
    writeFileSync(join(dir, "admin.json"), JSON.stringify({ channelPolicy: "open" }));
    assert.equal(new AdminStore(dir).get().channelPolicy, "open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveChannelAllowed: open policy always allows, regardless of lists", () => {
  assert.equal(
    resolveChannelAllowed({
      policy: "open",
      isDm: false,
      channelId: "chanX",
      teamId: "teamX",
      allowedChannels: [],
      allowedTeams: [],
    }),
    true,
  );
});

test("resolveChannelAllowed: allowlist policy — channel match, team match, no match", () => {
  const base = { policy: "allowlist" as const, isDm: false };

  assert.equal(
    resolveChannelAllowed({ ...base, channelId: "chan1", teamId: "team9", allowedChannels: ["chan1"], allowedTeams: [] }),
    true,
    "channel match",
  );
  assert.equal(
    resolveChannelAllowed({ ...base, channelId: "chan9", teamId: "team1", allowedChannels: [], allowedTeams: ["team1"] }),
    true,
    "team match",
  );
  assert.equal(
    resolveChannelAllowed({
      ...base,
      channelId: "chan9",
      teamId: "team9",
      allowedChannels: ["chan1"],
      allowedTeams: ["team1"],
    }),
    false,
    "no match",
  );
});

test("resolveChannelAllowed: DMs are always allowed regardless of policy", () => {
  assert.equal(
    resolveChannelAllowed({
      policy: "allowlist",
      isDm: true,
      channelId: "dm1",
      teamId: "",
      allowedChannels: [],
      allowedTeams: [],
    }),
    true,
  );
  assert.equal(
    resolveChannelAllowed({
      policy: "open",
      isDm: true,
      channelId: "dm1",
      teamId: "",
      allowedChannels: [],
      allowedTeams: [],
    }),
    true,
  );
});
