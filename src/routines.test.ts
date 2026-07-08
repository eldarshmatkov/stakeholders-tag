import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCron, cronMatches } from "./routines.ts";

// Fixed anchors: 2024-01-01 was a Monday, 2024-01-07 a Sunday.
const monday9 = new Date(2024, 0, 1, 9, 0);
const sunday9 = new Date(2024, 0, 7, 9, 0);

test("cron: */5 steps", () => {
  const parsed = parseCron("*/5 * * * *");
  assert.deepEqual(parsed.minute, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 12, 25)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 12, 26)), false);
});

test("cron: * matches everything", () => {
  const parsed = parseCron("* * * * *");
  assert.equal(cronMatches(parsed, monday9), true);
  assert.equal(cronMatches(parsed, sunday9), true);
});

test("cron: hour ranges", () => {
  const parsed = parseCron("30 9-17 * * *");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 10, 30)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 8, 30)), false);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 10, 31)), false);
});

test("cron: day-of-month lists", () => {
  const parsed = parseCron("0 0 1,15 * *");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 0, 0)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 15, 0, 0)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 2, 0, 0)), false);
});

test("cron: weekday range on dow (0=Sun)", () => {
  const parsed = parseCron("0 9 * * 1-5");
  assert.equal(cronMatches(parsed, monday9), true, "Monday 09:00 should match");
  assert.equal(cronMatches(parsed, sunday9), false, "Sunday 09:00 should not match");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 9, 1)), false, "09:01 should not match");
});

test("cron: dow single value 0 = Sunday", () => {
  const parsed = parseCron("30 14 * * 0");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 7, 14, 30)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 14, 30)), false);
});

test("cron: month field", () => {
  const parsed = parseCron("0 0 * 2 *");
  assert.equal(cronMatches(parsed, new Date(2024, 1, 5, 0, 0)), true);
  assert.equal(cronMatches(parsed, new Date(2024, 2, 5, 0, 0)), false);
});

test("cron: mixed list with range", () => {
  const parsed = parseCron("0 8 * * 1,3,5-6");
  assert.deepEqual(parsed.dow, [1, 3, 5, 6]);
});

test("cron: dom AND dow restricted -> vixie OR semantics", () => {
  // 2024-01-01 = Monday the 1st; 2024-01-08 = Monday the 8th;
  // 2024-02-01 = Thursday the 1st; 2024-01-09 = Tuesday the 9th.
  const parsed = parseCron("0 9 1 * 1");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 9, 0)), true, "Monday the 1st matches (both)");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 8, 9, 0)), true, "any Monday matches (dow)");
  assert.equal(cronMatches(parsed, new Date(2024, 1, 1, 9, 0)), true, "the 1st of any month matches (dom)");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 9, 9, 0)), false, "Tuesday the 9th matches neither");
});

test("cron: only dom restricted -> fires on the 1st only", () => {
  const parsed = parseCron("0 9 1 * *");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 9, 0)), true, "the 1st matches");
  assert.equal(cronMatches(parsed, new Date(2024, 1, 1, 9, 0)), true, "the 1st of another month matches");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 8, 9, 0)), false, "a Monday that is not the 1st does not");
});

test("cron: only dow restricted -> fires on Mondays only", () => {
  const parsed = parseCron("0 9 * * 1");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 1, 9, 0)), true, "Monday the 1st matches");
  assert.equal(cronMatches(parsed, new Date(2024, 0, 8, 9, 0)), true, "Monday the 8th matches");
  assert.equal(cronMatches(parsed, new Date(2024, 1, 1, 9, 0)), false, "Thursday the 1st does not");
});

test("cron: invalid expressions throw", () => {
  assert.throws(() => parseCron("* * * *"), /5 fields/);
  assert.throws(() => parseCron("* * * * * *"), /5 fields/);
  assert.throws(() => parseCron("60 * * * *"), /minute/);
  assert.throws(() => parseCron("* 24 * * *"), /hour/);
  assert.throws(() => parseCron("* * 0 * *"), /day-of-month/);
  assert.throws(() => parseCron("* * * 13 *"), /month/);
  assert.throws(() => parseCron("* * * * 7"), /day-of-week/);
  assert.throws(() => parseCron("a * * * *"), /minute/);
  assert.throws(() => parseCron("*/0 * * * *"), /step/);
  assert.throws(() => parseCron("5-1 * * * *"), /range/);
  assert.throws(() => parseCron(""), /5 fields/);
});
