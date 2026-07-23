// Shared subprocess runner for the CLI backends (F12): spawn, capture
// stdout/stderr, enforce the timeout (SIGTERM → 5s → SIGKILL), scrub the
// Mattermost token AND every .env-sourced secret from the child environment
// (F9), and surface failures as BackendError. stdin writes are EPIPE-safe
// (F3): a child that dies before draining stdin rejects via the close/error
// path, never crashes the daemon.

import { spawn } from "node:child_process";
import { dotenvKeys } from "../config.ts";
import { BackendError } from "./types.ts";

export interface RunCliOptions {
  /** Written to the child's stdin (then closed). Omit for no stdin. */
  stdinData?: string;
  /**
   * Deliberate env vars to set in the child, applied AFTER the secret scrub so they always win
   * (e.g. the opencode backend re-injects OPENCODE_DATA_DIR here). NOT a base env: the child always
   * starts from the daemon's process.env minus BOT_TOKEN and every .env-sourced key.
   */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutSec: number;
  /** Short name used in error messages, e.g. "claude". */
  name: string;
}

export function runCli(bin: string, argv: string[], opts: RunCliOptions): Promise<{ stdout: string }> {
  // Never hand the Mattermost credential — or any secret we loaded from .env — to the
  // model-running child as an inherited variable. A Bash-granted workspace could otherwise
  // `printenv` them into a channel. This is not a filesystem boundary: Bash still runs as the
  // daemon's OS account and can read an accessible .env file or other same-user credentials.
  // .env keys that merely shadowed a pre-existing real env var are not in dotenvKeys, so operator-
  // exported vars the CLI genuinely needs (HOME, PATH, ...) are preserved.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BOT_TOKEN;
  for (const key of dotenvKeys) delete env[key];
  // Deliberate per-backend overrides win over the scrub — a backend that needs a specific var
  // (e.g. OPENCODE_DATA_DIR, even when it originated from .env) re-injects it here on purpose.
  if (opts.env !== undefined) Object.assign(env, opts.env);

  return new Promise<{ stdout: string }>((resolvePromise, rejectPromise) => {
    const child = spawn(bin, argv, {
      cwd: opts.cwd,
      env,
      stdio: [opts.stdinData !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      const hardKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      hardKill.unref();
    }, opts.timeoutSec * 1_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(new BackendError(`failed to spawn ${bin}: ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(new BackendError(`${opts.name} call timed out after ${opts.timeoutSec}s`));
        return;
      }
      if (code !== 0) {
        rejectPromise(
          new BackendError(`${opts.name} exited with code ${code}: ${stderr.trim().slice(0, 300) || "(no stderr)"}`),
        );
        return;
      }
      resolvePromise({ stdout });
    });

    const stdin = child.stdin;
    if (opts.stdinData !== undefined && stdin !== null) {
      // EPIPE-safe: a child that exits before reading stdin emits 'error'
      // here; swallow it — 'close' above reports the real failure.
      stdin.on("error", () => {});
      stdin.write(opts.stdinData, () => stdin.end());
    }
  });
}
