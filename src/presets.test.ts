import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PRESET_NAME,
  MAX_PRESETS,
  PresetStore,
  RESERVED_PRESET_NAMES,
  describeCallParams,
  hasAnyParam,
  normalizePresetName,
  resolvePresetForUse,
  validateCallParams,
} from "./presets.ts";

// --- normalizePresetName -----------------------------------------------------

test("normalizePresetName: lowercases, trims, and accepts the safe shape", () => {
  assert.equal(normalizePresetName("Grok-Hard"), "grok-hard");
  assert.equal(normalizePresetName("  grok_ins  "), "grok_ins");
  assert.equal(normalizePresetName("a"), "a");
  assert.equal(normalizePresetName("a".repeat(32)), "a".repeat(32));
});

test("normalizePresetName: rejects shapes unsafe for config keys / argv / @tokens", () => {
  for (const bad of ["", " ", "-lead", "_lead", "has space", "star*", "par(en)", "@at", "a".repeat(33), "émoji", "a/b"]) {
    assert.equal(normalizePresetName(bad), null, `expected "${bad}" to be rejected`);
  }
});

// --- validateCallParams ------------------------------------------------------

test("validateCallParams: accepts every supported key with valid values", () => {
  const res = validateCallParams({
    variant: "high",
    reasoningEffort: "xhigh",
    textVerbosity: "low",
    temperature: 0,
    top_p: 1,
  });
  assert.ok(res.ok);
  assert.deepEqual(res.params, {
    variant: "high",
    reasoningEffort: "xhigh",
    textVerbosity: "low",
    temperature: 0,
    top_p: 1,
  });
});

test("validateCallParams: rejects unknown keys loudly", () => {
  const res = validateCallParams({ temprature: 0.5 });
  assert.ok(!res.ok);
  assert.match(res.reason, /unknown param "temprature"/);
});

test("validateCallParams: rejects non-enum strings and out-of-range/non-finite numbers", () => {
  assert.ok(!validateCallParams({ variant: "ultra" }).ok);
  assert.ok(!validateCallParams({ variant: "-f" }).ok);
  assert.ok(!validateCallParams({ reasoningEffort: "HIGH" }).ok);
  assert.ok(!validateCallParams({ textVerbosity: "none" }).ok);
  assert.ok(!validateCallParams({ temperature: 1.5 }).ok);
  assert.ok(!validateCallParams({ temperature: -0.1 }).ok);
  assert.ok(!validateCallParams({ temperature: Infinity }).ok);
  assert.ok(!validateCallParams({ temperature: NaN }).ok);
  assert.ok(!validateCallParams({ top_p: "0.9" }).ok);
  assert.ok(!validateCallParams("high").ok);
  assert.ok(!validateCallParams(null).ok);
  assert.ok(!validateCallParams([{ variant: "high" }]).ok);
});

test("validateCallParams: returns a fresh object with only known keys", () => {
  const input = { variant: "high" };
  const res = validateCallParams(input);
  assert.ok(res.ok);
  assert.notEqual(res.params, input);
  assert.deepEqual(Object.keys(res.params), ["variant"]);
});

// --- hasAnyParam / describeCallParams ---------------------------------------

test("hasAnyParam: false for undefined/empty, true when any key is set", () => {
  assert.equal(hasAnyParam(undefined), false);
  assert.equal(hasAnyParam({}), false);
  assert.equal(hasAnyParam({ variant: undefined }), false);
  assert.equal(hasAnyParam({ temperature: 0 }), true);
});

test("describeCallParams: stable k=v listing, empty for nothing", () => {
  assert.equal(describeCallParams(undefined), "");
  assert.equal(describeCallParams({}), "");
  assert.equal(describeCallParams({ temperature: 0, variant: "high" }), "variant=high, temperature=0");
});

// --- PresetStore -------------------------------------------------------------

test("PresetStore: set/get/remove/list/names/count round-trip, fresh reads across instances", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-presets-"));
  try {
    const store = new PresetStore(dir);
    assert.equal(store.get("grok-hard"), undefined);
    assert.equal(store.count(), 0);

    store.set("grok-hard", { model: "xai/grok-4.5", params: { variant: "high" }, description: "grok, hard thinking" });
    store.set("grok-ins", { model: "xai/grok-4.5", params: { variant: "minimal" } });

    // A second instance on the same dir sees the same data (fresh disk reads — CLI + daemon).
    const other = new PresetStore(dir);
    assert.deepEqual(other.get("grok-hard"), {
      model: "xai/grok-4.5",
      params: { variant: "high" },
      description: "grok, hard thinking",
    });
    assert.deepEqual(other.names(), ["grok-hard", "grok-ins"]);
    assert.equal(other.count(), 2);

    assert.equal(other.remove("grok-ins"), true);
    assert.equal(other.remove("grok-ins"), false);
    assert.equal(store.get("grok-ins"), undefined);
    assert.deepEqual(Object.keys(store.list()), ["grok-hard"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PresetStore: malformed rows in a hand-edited file are dropped at read, valid rows kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-presets-"));
  try {
    writeFileSync(
      join(dir, "presets.json"),
      JSON.stringify({
        "grok-hard": { model: "xai/grok-4.5", params: { variant: "high" } },
        "Bad Name": { model: "x/y" }, // key not normalized
        chat: { model: "x/y" }, // reserved
        "no-substance": { description: "params-less, model-less" }, // fails the substance rule
        "bad-params": { model: "x/y", params: { variant: "ultra" } },
        "bad-shape": "just a string",
        "empty-model": { model: "  " },
      }),
    );
    const store = new PresetStore(dir);
    assert.deepEqual(store.names(), ["grok-hard"]);
    assert.equal(store.get("bad-params"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PresetStore: a corrupt file reads as empty, not a throw", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-presets-"));
  try {
    writeFileSync(join(dir, "presets.json"), "{ not json");
    const store = new PresetStore(dir);
    assert.deepEqual(store.list(), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- resolvePresetForUse -----------------------------------------------------

const RESOLVE_OPTS = {
  defaultModel: "openai/gpt-5.6-terra",
  resolveModel: (m: string) => (m === "xai/grok-4.5" ? "xai/grok-4.5" : null),
  backendSupportsCallParams: true,
};

test("resolvePresetForUse: built-in chat resolves to the default model with no params", () => {
  const res = resolvePresetForUse("Chat", undefined, RESOLVE_OPTS);
  assert.ok(res.ok);
  assert.deepEqual(res.preset, { name: "chat", model: "openai/gpt-5.6-terra" });
});

test("resolvePresetForUse: full row resolves model + params", () => {
  const res = resolvePresetForUse("grok-hard", { model: "xai/grok-4.5", params: { variant: "high" } }, RESOLVE_OPTS);
  assert.ok(res.ok);
  assert.deepEqual(res.preset, { name: "grok-hard", model: "xai/grok-4.5", params: { variant: "high" } });
});

test("resolvePresetForUse: params-only preset keeps the turn's model", () => {
  const res = resolvePresetForUse("hard", { params: { reasoningEffort: "high" } }, RESOLVE_OPTS);
  assert.ok(res.ok);
  assert.equal(res.preset.model, undefined);
  assert.deepEqual(res.preset.params, { reasoningEffort: "high" });
});

test("resolvePresetForUse: explicit declines — unknown preset, off-allowlist model, bad params, params on a non-param backend, empty row", () => {
  const missing = resolvePresetForUse("nope", undefined, RESOLVE_OPTS);
  assert.ok(!missing.ok);
  assert.match(missing.reason, /no preset named "@nope"/);

  const offList = resolvePresetForUse("g", { model: "xai/grok-9000" }, RESOLVE_OPTS);
  assert.ok(!offList.ok);
  assert.match(offList.reason, /not on the current allowlist/);

  const badParams = resolvePresetForUse("g", { model: "xai/grok-4.5", params: { variant: "ultra" } }, RESOLVE_OPTS);
  assert.ok(!badParams.ok);
  assert.match(badParams.reason, /invalid params/);

  const noParamBackend = resolvePresetForUse(
    "g",
    { params: { variant: "high" } },
    { ...RESOLVE_OPTS, backendSupportsCallParams: false },
  );
  assert.ok(!noParamBackend.ok);
  assert.match(noParamBackend.reason, /does not support/);

  const empty = resolvePresetForUse("g", {}, RESOLVE_OPTS);
  assert.ok(!empty.ok);
  assert.match(empty.reason, /neither a model nor params/);

  const badName = resolvePresetForUse("has space", undefined, RESOLVE_OPTS);
  assert.ok(!badName.ok);
});

test("resolvePresetForUse: empty params object is treated as no params (substance rule still applies)", () => {
  const res = resolvePresetForUse("g", { model: "xai/grok-4.5", params: {} }, RESOLVE_OPTS);
  assert.ok(res.ok);
  assert.equal(res.preset.params, undefined);
});

// --- consts sanity ------------------------------------------------------------

test("reserved names include the built-in, opencode's built-in agents, and Mattermost group mentions", () => {
  assert.ok(RESERVED_PRESET_NAMES.includes(BUILTIN_PRESET_NAME));
  for (const n of ["build", "plan", "general", "explore"]) assert.ok(RESERVED_PRESET_NAMES.includes(n));
  // A preset named like a group mention would hijack "@channel …" announcements AND put a raw
  // un-defanged @channel into daemon-authored posts (footer/declines) — must never bind.
  for (const n of ["channel", "all", "here"]) assert.ok(RESERVED_PRESET_NAMES.includes(n), `expected "${n}" reserved`);
  assert.ok(MAX_PRESETS >= 1);
});

test("PresetStore: a hand-edited group-mention row is dropped at read (reserved)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-presets-"));
  try {
    writeFileSync(join(dir, "presets.json"), JSON.stringify({ channel: { model: "x/y" }, here: { model: "x/y" } }));
    assert.deepEqual(new PresetStore(dir).names(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
