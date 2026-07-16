// Entry point: load config, construct everything, connect the WebSocket,
// start the routine scheduler, and shut down gracefully on SIGINT/SIGTERM
// (in-flight responses get up to 20s to finish).

import { mkdirSync } from "node:fs";
import { loadDotEnv, loadConfig, ConfigError } from "./config.ts";
import { Logger, errMessage } from "./log.ts";
import { MattermostClient } from "./mattermost.ts";
import { MattermostWs } from "./ws.ts";
import { StateStore } from "./state.ts";
import { MemoryStore } from "./memory.ts";
import { RoutineStore, RoutineScheduler } from "./routines.ts";
import { AdminStore } from "./admin.ts";
import { WorkspaceStore } from "./workspace.ts";
import { ProjectStore } from "./project.ts";
import { SessionStore } from "./sessions.ts";
import { PresetStore } from "./presets.ts";
import { pruneAttachments } from "./attachments.ts";
import { ClaudeBackend } from "./backend/claude.ts";
import { OpencodeBackend } from "./backend/opencode.ts";
import type { Backend } from "./backend/types.ts";
import { Bot } from "./bot.ts";

async function main(): Promise<void> {
  loadDotEnv();

  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const log = new Logger(cfg.logLevel);
  mkdirSync(cfg.dataDir, { recursive: true });

  const mm = new MattermostClient(cfg.mattermostUrl, cfg.botToken);
  const state = new StateStore(cfg.dataDir);
  const memory = new MemoryStore(cfg.dataDir);
  const routines = new RoutineStore(cfg.dataDir, log);
  const admin = new AdminStore(cfg.dataDir, cfg.adminBootstrap);
  const workspace = new WorkspaceStore(cfg.dataDir);
  const project = new ProjectStore(cfg.dataDir);
  const sessions = new SessionStore(cfg.dataDir);
  const presets = new PresetStore(cfg.dataDir);

  const backend: Backend =
    cfg.backend === "claude"
      ? new ClaudeBackend({ bin: cfg.claudeBin, dataDir: cfg.dataDir, log })
      : new OpencodeBackend({ bin: cfg.opencodeBin, dataDir: cfg.dataDir, opencodeDataDir: cfg.opencodeDataDir, log });

  const bot = new Bot({ cfg, mm, state, memory, routines, admin, workspace, project, sessions, presets, backend, log });

  // Idle-thread attachment dirs age out on the same 30-day TTL as sessions/thread state.
  const pruneAttachmentsSafely = (): void => {
    try {
      pruneAttachments(cfg.dataDir);
    } catch (err) {
      log.warn("attachment prune failed", err);
    }
  };
  pruneAttachmentsSafely();
  setInterval(pruneAttachmentsSafely, 24 * 60 * 60 * 1_000).unref();

  let me;
  try {
    me = await bot.init();
  } catch (err) {
    console.error(`Failed to reach Mattermost at ${cfg.mattermostUrl} as the bot: ${errMessage(err)}`);
    process.exit(1);
  }

  const ws = new MattermostWs(
    cfg.mattermostUrl,
    cfg.botToken,
    (event, data, broadcast) => bot.handleEvent(event, data, broadcast),
    log,
    // Reconnect after a drop: catch up on joined threads that moved on without us.
    () => {
      bot.handleReconnect().catch((err) => log.error("reconnect catch-up failed", err));
    },
  );
  ws.connect();

  const scheduler = new RoutineScheduler(routines, (routine) => bot.runRoutine(routine), log);
  scheduler.start();

  // Stale-stakeholder-question reminders: minute tick, at most one nudge per question (see bot.ts).
  const nudgeTimer = setInterval(() => {
    bot.sweepQuestionNudges().catch((err) => log.error("question nudge sweep failed", err));
  }, 60_000);
  nudgeTimer.unref();

  const workspaceRootNames = Object.keys(cfg.workspaceRoots);
  log.info(
    `stakeholders-tag up — @${me.username} on ${cfg.mattermostUrl} · backend=${backend.name} ` +
      `model=${cfg.defaultModel} data=${cfg.dataDir} ` +
      `workspace-roots=${workspaceRootNames.length > 0 ? workspaceRootNames.join(",") : "(none — feature off)"}`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${signal} received — shutting down`);
    scheduler.stop();
    clearInterval(nudgeTimer);
    ws.close();
    await bot.drain(20_000);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("fatal:", errMessage(err));
  process.exit(1);
});
