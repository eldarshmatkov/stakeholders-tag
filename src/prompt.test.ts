import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt, formatTranscript, RESPONSE_SCHEMA, appendExternalChannelContext } from "./prompt.ts";
import type { MmPost } from "./mattermost.ts";

const BASE_PROMPT_ARGS = {
  botUsername: "claude",
  channelName: "general",
  memory: [],
  routines: [],
  allowedModels: ["claude-opus-4-8"],
  modelAliases: {},
};

function post(partial: Partial<MmPost> & { id: string; user_id: string; message: string }): MmPost {
  return {
    create_at: 0,
    channel_id: "chan1",
    root_id: "",
    type: "",
    ...partial,
  };
}

test("formatTranscript: usernames resolved, bot's own posts labeled (you)", () => {
  const posts = [
    post({ id: "p1", user_id: "u-alice", message: "hey @claude can you summarize?" }),
    post({ id: "p2", user_id: "u-bot", message: "Sure — here's the summary." }),
    post({ id: "p3", user_id: "u-bob", message: "thanks!" }),
  ];
  const users = new Map([
    ["u-alice", "alice"],
    ["u-bot", "claude"],
    ["u-bob", "bob"],
  ]);
  const out = formatTranscript(posts, users, "u-bot");
  assert.deepEqual(out.split("\n"), [
    "[@alice]: hey @claude can you summarize?",
    "[@claude (you)]: Sure — here's the summary.",
    "[@bob]: thanks!",
  ]);
});

test("formatTranscript: attachments noted by filename", () => {
  const posts = [
    post({
      id: "p1",
      user_id: "u-alice",
      message: "see the report",
      metadata: { files: [{ id: "f1", name: "q2-report.pdf" }, { id: "f2", name: "chart.png" }] },
    }),
  ];
  const users = new Map([["u-alice", "alice"]]);
  const out = formatTranscript(posts, users, "u-bot");
  assert.equal(out, "[@alice]: see the report [attachment: q2-report.pdf] [attachment: chart.png]");
});

test("formatTranscript: unresolved user falls back to unknown-user", () => {
  const posts = [post({ id: "p1", user_id: "u-ghost", message: "boo" })];
  const out = formatTranscript(posts, new Map(), "u-bot");
  assert.equal(out, "[@unknown-user]: boo");
});

test("RESPONSE_SCHEMA: requires reply, ops covers all 11 op kinds", () => {
  assert.deepEqual(RESPONSE_SCHEMA.required, ["reply"]);
  const props = RESPONSE_SCHEMA.properties as Record<string, { items?: { anyOf?: unknown[] } }>;
  const kinds = (props.ops.items?.anyOf ?? []).map(
    (s) => ((s as { properties: { op: { const: string } } }).properties.op.const),
  );
  assert.deepEqual(kinds.sort(), [
    "memory_add",
    "memory_remove",
    "quiet_mode",
    "read_channel",
    "routine_create",
    "routine_delete",
    "routine_set_enabled",
    "set_channel_default_model",
    "set_thread_model",
    "workspace_clear",
    "workspace_set",
  ]);
});

test("buildSystemPrompt: omits admin instructions sections cleanly when unset/empty", () => {
  const system = buildSystemPrompt(BASE_PROMPT_ARGS);
  assert.ok(!system.includes("Organization-wide instructions"));
  assert.ok(!system.includes("Channel instructions for"));

  // whitespace-only instructions are treated the same as unset
  const blank = buildSystemPrompt({ ...BASE_PROMPT_ARGS, globalInstructions: "   ", channelInstructions: "\n" });
  assert.ok(!blank.includes("Organization-wide instructions"));
  assert.ok(!blank.includes("Channel instructions for"));
});

test("buildSystemPrompt: global + channel instructions appear, in order, before channel memory, and outrank it", () => {
  const system = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    memory: [{ id: "abc12345", text: "some old note", createdAt: "2026-01-01T00:00:00.000Z" }],
    globalInstructions: "Always sign off with -Ops.",
    channelInstructions: "This channel is finance-only.",
  });

  assert.ok(system.includes("Always sign off with -Ops."));
  assert.ok(system.includes("This channel is finance-only."));

  const globalIdx = system.indexOf("## Organization-wide instructions");
  const channelIdx = system.indexOf("## Channel instructions for");
  const memoryIdx = system.indexOf("## Channel memory (id");
  assert.ok(globalIdx > -1 && channelIdx > globalIdx && memoryIdx > channelIdx, "expected global -> channel -> memory order");
  assert.match(system.slice(channelIdx, memoryIdx), /outrank/i);
});

test("buildSystemPrompt: workspace section reflects feature-off, unbound, and bound states — never leaks paths", () => {
  const off = buildSystemPrompt(BASE_PROMPT_ARGS);
  assert.match(off, /workspace feature not enabled by the operator/);

  const unbound = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    workspaceRootNames: ["app-a", "app-b"],
    workspaceAllowedTools: ["Read", "Bash"],
    workspaceMcpNames: ["github"],
  });
  assert.match(unbound, /Operator-approved roots: app-a, app-b/);
  assert.match(unbound, /Allowed tools: Read, Bash/);
  assert.match(unbound, /Allowed MCP servers: github/);
  assert.match(unbound, /no workspace bound/);
  assert.ok(!unbound.includes("/srv"), "must never leak filesystem paths into the prompt");

  const bound = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    workspaceRootNames: ["app-a"],
    workspaceAllowedTools: ["Read"],
    workspaceMcpNames: [],
    currentWorkspace: { rootName: "app-a", tools: ["Read"], mcpServers: [] },
  });
  assert.match(bound, /bound to root "app-a"/);
  assert.match(bound, /tools \[Read\]/);
});

test("appendExternalChannelContext: appends the fetched transcript and forbids another read_channel", () => {
  const out = appendExternalChannelContext("original prompt", "other-chan", "[@alice]: hi there");
  assert.match(out, /^original prompt/);
  assert.match(out, /#other-chan/);
  assert.match(out, /\[@alice\]: hi there/);
  assert.match(out, /do not emit another read_channel op/);

  const empty = appendExternalChannelContext("p", "chan", "");
  assert.match(empty, /no visible messages/);
});
