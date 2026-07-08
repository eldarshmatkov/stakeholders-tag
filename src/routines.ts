// Routine store (DATA_DIR/routines.json) + minimal 5-field cron parser/matcher
// + in-process scheduler (20s tick; fires when the current minute matches and
// lastRunMinute differs, so restarts and multiple ticks never double-fire).
//
// Cron fields: minute hour day-of-month month day-of-week (0-6, 0=Sunday).
// Supported syntax per field: `*`, numbers, lists `a,b`, ranges `a-b`, steps `*/n`.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonOr, shortId } from "./state.ts";
import type { Logger } from "./log.ts";

export interface Routine {
  id: string;
  name: string;
  channelId: string;
  schedule: string;
  instruction: string;
  enabled: boolean;
  createdAt: string;
  /** Minute key (local time, "YYYY-MM-DDTHH:MM") of the last fire, to dedupe. */
  lastRunMinute?: string;
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

/** null = `*` (any value); otherwise the allowed values for the field. */
export interface ParsedCron {
  minute: number[] | null;
  hour: number[] | null;
  dom: number[] | null;
  month: number[] | null;
  dow: number[] | null;
}

const FIELD_BOUNDS: Array<{ name: string; min: number; max: number }> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 6 },
];

function parseInteger(token: string, field: string): number {
  if (!/^\d+$/.test(token)) throw new Error(`invalid cron ${field} value "${token}"`);
  return Number.parseInt(token, 10);
}

function parseField(expr: string, spec: { name: string; min: number; max: number }): number[] | null {
  if (expr === "*") return null;

  const stepMatch = /^\*\/(\d+)$/.exec(expr);
  if (stepMatch !== null) {
    const step = Number.parseInt(stepMatch[1], 10);
    if (step < 1) throw new Error(`invalid cron ${spec.name} step "*/${stepMatch[1]}"`);
    const values: number[] = [];
    for (let v = spec.min; v <= spec.max; v += step) values.push(v);
    return values;
  }

  const values = new Set<number>();
  for (const part of expr.split(",")) {
    if (part === "") throw new Error(`invalid cron ${spec.name} field "${expr}"`);
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range !== null) {
      const lo = parseInteger(range[1], spec.name);
      const hi = parseInteger(range[2], spec.name);
      if (lo > hi || lo < spec.min || hi > spec.max) {
        throw new Error(`invalid cron ${spec.name} range "${part}" (allowed ${spec.min}-${spec.max})`);
      }
      for (let v = lo; v <= hi; v++) values.add(v);
    } else {
      const n = parseInteger(part, spec.name);
      if (n < spec.min || n > spec.max) {
        throw new Error(`invalid cron ${spec.name} value "${part}" (allowed ${spec.min}-${spec.max})`);
      }
      values.add(n);
    }
  }
  return [...values].sort((a, b) => a - b);
}

/** Parse a 5-field cron expression; throws Error with a reason on invalid input. */
export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields (minute hour dom month dow), got ${fields.length}`);
  }
  const [minute, hour, dom, month, dow] = fields.map((f, i) => parseField(f, FIELD_BOUNDS[i]));
  return { minute, hour, dom, month, dow };
}

/**
 * True when `date` (local time) matches the parsed cron expression.
 * Day handling follows standard (vixie) cron: when BOTH day-of-month and
 * day-of-week are restricted (neither is `*`), the day matches if EITHER
 * matches; otherwise both are ANDed like the other fields.
 */
export function cronMatches(parsed: ParsedCron, date: Date): boolean {
  const match = (allowed: number[] | null, value: number): boolean =>
    allowed === null || allowed.includes(value);
  const dayMatches =
    parsed.dom !== null && parsed.dow !== null
      ? match(parsed.dom, date.getDate()) || match(parsed.dow, date.getDay())
      : match(parsed.dom, date.getDate()) && match(parsed.dow, date.getDay());
  return (
    match(parsed.minute, date.getMinutes()) &&
    match(parsed.hour, date.getHours()) &&
    match(parsed.month, date.getMonth() + 1) &&
    dayMatches
  );
}

export function minuteKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class RoutineStore {
  private file: string;
  private items: Routine[];
  /** Parsed-cron cache keyed by schedule string; null = known-bad (F23). */
  private parsedCache: Map<string, ParsedCron | null>;

  constructor(dataDir: string, log?: Logger) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "routines.json");
    const parsed = readJsonOr<unknown>(this.file, []);
    this.items = Array.isArray(parsed) ? (parsed as Routine[]) : [];
    this.parsedCache = new Map();
    // Parse every schedule once at load; a hand-edited bad schedule is warned
    // about here (once), then silently skipped by the tick loop.
    for (const r of this.items) {
      if (this.parsedFor(r.schedule) === null) {
        log?.warn(`routine "${r.name}": bad schedule "${r.schedule}" — it will never fire`);
      }
    }
  }

  /** Cached cron parse for a schedule string; null when the schedule is invalid. */
  parsedFor(schedule: string): ParsedCron | null {
    const cached = this.parsedCache.get(schedule);
    if (cached !== undefined) return cached;
    let result: ParsedCron | null;
    try {
      result = parseCron(schedule);
    } catch {
      result = null;
    }
    this.parsedCache.set(schedule, result);
    return result;
  }

  private persist(): void {
    atomicWriteJson(this.file, this.items);
  }

  all(): Routine[] {
    return [...this.items];
  }

  list(channelId: string): Routine[] {
    return this.items.filter((r) => r.channelId === channelId);
  }

  findByName(channelId: string, name: string): Routine | undefined {
    const needle = name.trim().toLowerCase();
    return this.items.find((r) => r.channelId === channelId && r.name.trim().toLowerCase() === needle);
  }

  create(args: { name: string; channelId: string; schedule: string; instruction: string }): Routine {
    const routine: Routine = {
      id: shortId(),
      name: args.name.trim(),
      channelId: args.channelId,
      schedule: args.schedule.trim(),
      instruction: args.instruction,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    this.parsedFor(routine.schedule); // warm the cron cache (already validated by ops.ts)
    this.items.push(routine);
    this.persist();
    return routine;
  }

  setEnabled(id: string, enabled: boolean): void {
    const r = this.items.find((x) => x.id === id);
    if (r === undefined) return;
    r.enabled = enabled;
    this.persist();
  }

  delete(id: string): void {
    this.items = this.items.filter((x) => x.id !== id);
    this.persist();
  }

  markRun(id: string, key: string): void {
    const r = this.items.find((x) => x.id === id);
    if (r === undefined) return;
    r.lastRunMinute = key;
    this.persist();
  }
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export class RoutineScheduler {
  private store: RoutineStore;
  private onFire: (routine: Routine) => Promise<void>;
  private log: Logger;
  private timer: ReturnType<typeof setInterval> | null;

  constructor(store: RoutineStore, onFire: (routine: Routine) => Promise<void>, log: Logger) {
    this.store = store;
    this.onFire = onFire;
    this.log = log;
    this.timer = null;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.tick(new Date()), 20_000);
    this.tick(new Date());
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick(now: Date): void {
    const key = minuteKey(now);
    for (const routine of this.store.all()) {
      if (!routine.enabled || routine.lastRunMinute === key) continue;
      // Bad schedules were warned about at load; skip silently here.
      const parsed = this.store.parsedFor(routine.schedule);
      if (parsed === null || !cronMatches(parsed, now)) continue;
      this.store.markRun(routine.id, key);
      this.log.info(`routine "${routine.name}" fired (${routine.schedule})`);
      this.onFire(routine).catch((err) => {
        this.log.error(`routine "${routine.name}" run failed`, err);
      });
    }
  }
}
