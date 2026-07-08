import { test } from "node:test";
import assert from "node:assert/strict";
import { errMessage } from "./log.ts";

test("errMessage: Error instances yield their message", () => {
  assert.equal(errMessage(new Error("boom")), "boom");
  assert.equal(errMessage(new TypeError("bad type")), "bad type");
});

test("errMessage: non-Error values are stringified", () => {
  assert.equal(errMessage("plain string"), "plain string");
  assert.equal(errMessage(42), "42");
  assert.equal(errMessage(undefined), "undefined");
  assert.equal(errMessage(null), "null");
});
