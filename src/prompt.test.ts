import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ATTACHMENTS_HINT,
  buildSystemPrompt,
  buildSessionDeltaPrompt,
  buildUserPrompt,
  formatTranscript,
  RESPONSE_SCHEMA,
  appendExternalChannelContext,
} from "./prompt.ts";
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

test("RESPONSE_SCHEMA: requires reply, ops covers all 20 op kinds", () => {
  assert.deepEqual(RESPONSE_SCHEMA.required, ["reply"]);
  const props = RESPONSE_SCHEMA.properties as Record<string, { items?: { anyOf?: unknown[] } }>;
  const kinds = (props.ops.items?.anyOf ?? []).map(
    (s) => ((s as { properties: { op: { const: string } } }).properties.op.const),
  );
  assert.deepEqual(kinds.sort(), [
    "ask_stakeholders",
    "memory_add",
    "memory_remove",
    "preset_remove",
    "preset_set",
    "questions_override",
    "quiet_mode",
    "read_channel",
    "record_answer",
    "role_remove",
    "role_set",
    "routine_create",
    "routine_delete",
    "routine_set_enabled",
    "set_channel_default_model",
    "set_thread_model",
    "task_create",
    "task_update",
    "workspace_clear",
    "workspace_set",
  ]);
});

test("buildSystemPrompt: project sections render for team channels and are absent in DMs", () => {
  const noProject = buildSystemPrompt(BASE_PROMPT_ARGS);
  assert.ok(!noProject.includes("## Stakeholder roles"));
  assert.ok(!noProject.includes("## Project tasks"));

  const withProject = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    project: {
      stakeholderRoles: [
        { teamId: "t1", userId: "u1", username: "marta", role: "design", createdAt: 0 },
        { teamId: "t1", userId: "u3", username: "sofia", role: "design", createdAt: 0 },
        { teamId: "t1", userId: "u2", username: "eldar", role: "product", createdAt: 0 },
      ],
      roleDescriptions: { design: "owns UI/UX and interface copy" },
      tasks: [
        {
          id: "t-1",
          teamId: "t1",
          title: "Auth rework",
          detail: "JWT to sessions",
          status: "in_progress",
          position: 1,
          dependsOn: [],
          channelId: "c1",
          rootId: "",
          createdBy: "u2",
          createdByUsername: "eldar",
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: "t-2",
          teamId: "t1",
          title: "Payments",
          detail: "",
          status: "todo",
          position: 2,
          dependsOn: ["t-1"],
          channelId: "c1",
          rootId: "",
          createdBy: "u2",
          createdByUsername: "eldar",
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      pendingQuestions: [
        {
          id: "q-1",
          teamId: "t1",
          channelId: "c1",
          rootId: "r1",
          role: "design",
          question: "Modal or inline?",
          askedBy: "u2",
          askedByUsername: "eldar",
          holders: ["marta"],
          status: "pending",
          createdAt: 0,
        },
      ],
      pendingElsewhere: 2,
      recentDecisions: [
        {
          id: "q-0",
          teamId: "t1",
          channelId: "c1",
          rootId: "r0",
          role: "backend",
          question: "Extend the endpoint?",
          askedBy: "u2",
          askedByUsername: "eldar",
          holders: ["dev"],
          status: "answered",
          answer: "Yes, extend it.",
          answeredBy: "u9",
          answeredByUsername: "ivan",
          createdAt: 0,
          answeredAt: 1,
        },
      ],
    },
  });
  assert.match(withProject, /## Stakeholder roles/);
  assert.match(withProject, /- design: @marta, @sofia — owns: owns UI\/UX and interface copy/);
  assert.match(withProject, /- product: @eldar — \(no responsibility description on file/);
  assert.match(withProject, /1\. \[t-1\] Auth rework — in_progress — JWT to sessions/);
  assert.match(withProject, /2\. \[t-2\] Payments — todo \(depends on: t-1\)/);
  assert.match(withProject, /\[q-1\] design \(@marta, @sofia\): "Modal or inline\?" — asked for @eldar/);
  assert.match(withProject, /2 more question\(s\) are pending/);
  assert.match(withProject, /"Extend the endpoint\?" → Yes, extend it\. \(answered by @ivan\)/);

  // Sections land between routines and workspace, above the semi-trusted transcript disclaimer.
  const rolesIdx = withProject.indexOf("## Stakeholder roles");
  const routinesIdx = withProject.indexOf("## Routines in this channel");
  const workspaceIdx = withProject.indexOf("## Workspace");
  assert.ok(routinesIdx < rolesIdx && rolesIdx < workspaceIdx);
});

test('buildSystemPrompt: a role named "constructor" with no description renders the honest note, never prototype junk (regression)', () => {
  // normalizeRole accepts "constructor"; on a plain {} the description lookup resolved through
  // the prototype to Object.prototype.constructor — a FUNCTION — which passed the render guard
  // and put `function Object() { [native code] }` into every team system prompt.
  const system = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    project: {
      stakeholderRoles: [{ teamId: "t1", userId: "u1", username: "marta", role: "constructor", createdAt: 0 }],
      roleDescriptions: {}, // worst case: a plain object, not the store's null-prototype record
      tasks: [],
      pendingQuestions: [],
      pendingElsewhere: 0,
      recentDecisions: [],
    },
  });
  assert.match(system, /- constructor: @marta — \(no responsibility description on file/);
  assert.ok(!system.includes("native code"), "prototype members must never leak into the prompt");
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

test("buildSystemPrompt: workspace skills are listed as invocable only when the Skill tool is granted", () => {
  // Skill granted -> skills are invocable.
  const withSkill = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    workspaceRootNames: ["app-a"],
    workspaceAllowedTools: ["Read", "Skill"],
    workspaceMcpNames: [],
    currentWorkspace: { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [] },
    workspaceSkills: ["analytics", "ship-feature"],
  });
  assert.match(withSkill, /Skills available in this workspace \(invoke via the Skill tool\): analytics, ship-feature/);

  // Same skills present in the root, but Skill NOT granted -> explicitly not invocable.
  const withoutSkill = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    workspaceRootNames: ["app-a"],
    workspaceAllowedTools: ["Read", "Skill"],
    workspaceMcpNames: [],
    currentWorkspace: { rootName: "app-a", tools: ["Read"], mcpServers: [] },
    workspaceSkills: ["analytics", "ship-feature"],
  });
  assert.match(withoutSkill, /Skill tool is NOT granted here, so you cannot invoke them/);

  // No skills in the root -> no skills line at all.
  const noSkills = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    workspaceRootNames: ["app-a"],
    workspaceAllowedTools: ["Read", "Skill"],
    workspaceMcpNames: [],
    currentWorkspace: { rootName: "app-a", tools: ["Read", "Skill"], mcpServers: [] },
    workspaceSkills: [],
  });
  assert.ok(!noSkills.includes("Skills available in this workspace"));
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

// ---------------------------------------------------------------------------
// Attachment labels + session prompts
// ---------------------------------------------------------------------------

function postWithFile(id: string, message: string, files: NonNullable<MmPost["metadata"]>["files"]): MmPost {
  return { id, create_at: 1, user_id: "u1", channel_id: "c1", root_id: "", message, type: "", metadata: { files } };
}

test("formatTranscript: attachment labels carry the local path, the skip note, or (without a map) just the name", () => {
  const posts = [
    postWithFile("p1", "look", [
      { id: "f1", name: "shot.png" },
      { id: "f2", name: "huge.bin" },
      { id: "f3", name: "other.txt" },
    ]),
  ];
  const users = new Map([["u1", "eldar"]]);

  const plain = formatTranscript(posts, users, "bot1");
  assert.match(plain, /\[attachment: shot\.png\]/);
  assert.doesNotMatch(plain, /→/);

  const mapped = formatTranscript(
    posts,
    users,
    "bot1",
    new Map([
      ["f1", { path: "/data/attachments/r1/f1.png" }],
      ["f2", { note: "not fetched: 50.0MB exceeds the 10.0MB per-file cap" }],
    ]),
  );
  assert.match(mapped, /\[attachment: shot\.png → \/data\/attachments\/r1\/f1\.png\]/);
  assert.match(mapped, /\[attachment: huge\.bin — not fetched: .*per-file cap\]/);
  assert.match(mapped, /\[attachment: other\.txt\]/, "files missing from the map keep the plain label");
});

test("buildUserPrompt/buildSessionDeltaPrompt: the Read-tool hint appears exactly when attachments are readable", () => {
  const full = buildUserPrompt({ transcript: "[@u]: hi", botUsername: "claude", hasAttachments: true });
  assert.ok(full.includes(ATTACHMENTS_HINT));
  const fullWithout = buildUserPrompt({ transcript: "[@u]: hi", botUsername: "claude" });
  assert.ok(!fullWithout.includes(ATTACHMENTS_HINT));

  const delta = buildSessionDeltaPrompt({ deltaTranscript: "[@u]: new msg", botUsername: "claude", hasAttachments: true });
  assert.match(delta, /New thread messages since your last reply/);
  assert.ok(delta.includes("[@u]: new msg"));
  assert.ok(delta.includes(ATTACHMENTS_HINT));
  assert.doesNotMatch(delta, /Thread transcript, oldest first/, "delta prompt never claims to be the full transcript");
});

// ---------------------------------------------------------------------------
// Model presets section (presets.ts feature)
// ---------------------------------------------------------------------------

test("buildSystemPrompt: no presets arg -> no Model presets section (intros/routines stay byte-identical)", () => {
  const system = buildSystemPrompt(BASE_PROMPT_ARGS);
  assert.doesNotMatch(system, /## Model presets/);
});

test("buildSystemPrompt: presets section lists the built-in @chat, bound rows sorted, descriptions clipped in", () => {
  const system = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    presets: {
      bound: {
        "grok-ins": { model: "xai/grok-4.5", params: { variant: "minimal" } },
        "grok-hard": { model: "xai/grok-4.5", params: { variant: "high" }, description: "grok, hard thinking" },
      },
      defaultModel: "openai/gpt-5.6-terra",
      backendSupportsCallParams: true,
    },
  });
  assert.match(system, /## Model presets/);
  assert.match(system, /@chat \(built-in\) — the default model \(openai\/gpt-5\.6-terra\)/);
  assert.match(system, /- @grok-hard — model xai\/grok-4\.5; variant=high — grok, hard thinking/);
  assert.match(system, /- @grok-ins — model xai\/grok-4\.5; variant=minimal/);
  assert.ok(system.indexOf("@grok-hard") < system.indexOf("@grok-ins"), "rows sorted by name");
  assert.doesNotMatch(system, /does NOT support call params/);
});

test("buildSystemPrompt: empty registry renders the built-in line + hint; non-param backend adds the warning", () => {
  const system = buildSystemPrompt({
    ...BASE_PROMPT_ARGS,
    presets: { bound: {}, defaultModel: "claude-opus-4-8", backendSupportsCallParams: false },
  });
  assert.match(system, /no other presets bound yet/);
  assert.match(system, /does NOT support call params/);
});

test("RESPONSE_SCHEMA: preset_set/preset_remove present, params sub-schema enum-locked and closed", () => {
  interface SchemaNode {
    const?: unknown;
    enum?: unknown[];
    maximum?: number;
    additionalProperties?: boolean;
    required?: string[];
    properties?: Record<string, SchemaNode>;
  }
  const ops = (RESPONSE_SCHEMA as { properties: { ops: { items: { anyOf: SchemaNode[] } } } }).properties.ops.items
    .anyOf;
  const presetSet = ops.find((s) => s.properties?.op?.const === "preset_set");
  const presetRemove = ops.find((s) => s.properties?.op?.const === "preset_remove");
  assert.ok(presetSet !== undefined && presetRemove !== undefined);
  assert.deepEqual(presetSet.required, ["op", "name"]);
  const params = presetSet.properties?.params;
  assert.ok(params !== undefined);
  assert.equal(params.additionalProperties, false);
  assert.deepEqual(params.properties?.variant?.enum, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(params.properties?.textVerbosity?.enum, ["low", "medium", "high"]);
  assert.equal(params.properties?.temperature?.maximum, 1);
});
