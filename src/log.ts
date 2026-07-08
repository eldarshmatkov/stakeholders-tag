// Tiny leveled stdout logger. Zero deps.

export type LogLevel = "debug" | "info" | "warn" | "error";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Human-readable message for any thrown value. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fmt(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${errMessage(arg)}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export class Logger {
  level: LogLevel;

  constructor(level: LogLevel = "info") {
    this.level = level;
  }

  private write(level: LogLevel, msg: string, args: unknown[]): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${
      args.length > 0 ? " " + args.map(fmt).join(" ") : ""
    }`;
    process.stdout.write(line + "\n");
  }

  debug(msg: string, ...args: unknown[]): void {
    this.write("debug", msg, args);
  }
  info(msg: string, ...args: unknown[]): void {
    this.write("info", msg, args);
  }
  warn(msg: string, ...args: unknown[]): void {
    this.write("warn", msg, args);
  }
  error(msg: string, ...args: unknown[]): void {
    this.write("error", msg, args);
  }
}
