import { test } from "node:test";
import assert from "node:assert/strict";
import { isSystemAdmin } from "./mattermost.ts";

test("isSystemAdmin: true only when the space-separated roles list includes system_admin", () => {
  assert.equal(isSystemAdmin({ roles: "system_user system_admin" }), true);
  assert.equal(isSystemAdmin({ roles: "system_admin" }), true);
  assert.equal(isSystemAdmin({ roles: "system_user" }), false);
  assert.equal(isSystemAdmin({ roles: "" }), false);
  assert.equal(isSystemAdmin({}), false);
});

test("isSystemAdmin: does not partial-match (e.g. a channel_admin role alone is not system_admin)", () => {
  assert.equal(isSystemAdmin({ roles: "system_user channel_admin" }), false);
  assert.equal(isSystemAdmin({ roles: "team_admin" }), false);
});
