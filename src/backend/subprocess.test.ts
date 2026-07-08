import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./subprocess.ts";
import { loadDotEnv, dotenvKeys } from "../config.ts";

// Spawns the real `node` (process.execPath) to echo selected env vars back as JSON, so we can
// assert exactly what the child inherits. No mocking of child_process needed.
const PRINT_ENV = 'process.stdout.write(JSON.stringify({BOT_TOKEN:process.env.BOT_TOKEN,LEAK:process.env.LEAK_TEST_KEY,HOME:process.env.HOME===undefined?null:"set"}))';
const PRINT_OVERRIDE = 'process.stdout.write(JSON.stringify({OV:process.env.LEAK_TEST_KEY}))';

test("runCli: scrubs BOT_TOKEN and every .env-sourced key, keeps real env (HOME)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-subproc-"));
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "LEAK_TEST_KEY=super-secret-from-dotenv\n");
  // Simulate startup: a .env secret becomes both a process.env value and a recorded dotenv key.
  delete process.env.LEAK_TEST_KEY;
  loadDotEnv(envFile);
  process.env.BOT_TOKEN = "mm-token-should-not-leak";
  try {
    assert.equal(dotenvKeys.has("LEAK_TEST_KEY"), true, "loadDotEnv should record the .env key");
    const { stdout } = await runCli(process.execPath, ["-e", PRINT_ENV], { timeoutSec: 30, name: "test" });
    const seen = JSON.parse(stdout) as { BOT_TOKEN: string | null; LEAK: string | null; HOME: string | null };
    assert.equal(seen.BOT_TOKEN ?? null, null, "BOT_TOKEN must not reach the child");
    assert.equal(seen.LEAK ?? null, null, ".env-sourced secret must not reach the child");
    assert.equal(seen.HOME, "set", "real env vars the CLI needs (HOME) must survive");
  } finally {
    dotenvKeys.delete("LEAK_TEST_KEY");
    delete process.env.LEAK_TEST_KEY;
    delete process.env.BOT_TOKEN;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli: a deliberate opts.env override wins over the scrub (regression: opencode OPENCODE_DATA_DIR)", async () => {
  // A backend may re-inject a var that is ALSO a scrubbed .env key (opencode does this with
  // OPENCODE_DATA_DIR). The override must reach the child, not be deleted by the scrub loop.
  const dir = mkdtempSync(join(tmpdir(), "ctm-subproc-"));
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "LEAK_TEST_KEY=from-dotenv\n");
  delete process.env.LEAK_TEST_KEY;
  loadDotEnv(envFile);
  try {
    const { stdout } = await runCli(process.execPath, ["-e", PRINT_OVERRIDE], {
      timeoutSec: 30,
      name: "test",
      env: { LEAK_TEST_KEY: "deliberate-override" },
    });
    const seen = JSON.parse(stdout) as { OV: string | null };
    assert.equal(seen.OV, "deliberate-override", "an explicit opts.env override must survive the scrub");
  } finally {
    dotenvKeys.delete("LEAK_TEST_KEY");
    delete process.env.LEAK_TEST_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});
