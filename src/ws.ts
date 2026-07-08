// Mattermost WebSocket client: auth challenge on open, event dispatch,
// exponential-backoff reconnect (1s → 30s cap), clean shutdown.
// Uses Node's global WebSocket (Node >= 22); protocol-level pings are answered
// automatically by the runtime.
//
// A hello watchdog closes sockets that never authenticate (F8), and
// `onReconnect` fires on every hello AFTER the first successful connect so the
// bot can catch up on events missed during the outage (F7).

import { normalizeBaseUrl } from "./config.ts";
import type { Logger } from "./log.ts";

export type WsEventHandler = (
  event: string,
  data: Record<string, unknown>,
  broadcast: Record<string, unknown>,
) => void;

const BACKOFF_START_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const HELLO_TIMEOUT_MS = 15_000;

export class MattermostWs {
  private wsUrl: string;
  private token: string;
  private handler: WsEventHandler;
  private log: Logger;
  private onReconnect: (() => void) | undefined;
  private ws: WebSocket | null;
  private closed: boolean;
  private backoffMs: number;
  private seq: number;
  private helloCount: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null;
  private helloTimer: ReturnType<typeof setTimeout> | null;

  constructor(baseUrl: string, token: string, handler: WsEventHandler, log: Logger, onReconnect?: () => void) {
    this.wsUrl = normalizeBaseUrl(baseUrl).replace(/^http/i, "ws") + "/api/v4/websocket";
    this.token = token;
    this.handler = handler;
    this.log = log;
    this.onReconnect = onReconnect;
    this.ws = null;
    this.closed = false;
    this.backoffMs = BACKOFF_START_MS;
    this.seq = 1;
    this.helloCount = 0;
    this.reconnectTimer = null;
    this.helloTimer = null;
  }

  private clearHelloTimer(): void {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
  }

  connect(): void {
    if (this.closed) return;
    this.log.debug(`ws: connecting to ${this.wsUrl}`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (err) {
      this.log.warn("ws: failed to construct WebSocket", err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.seq = 1;
      ws.send(
        JSON.stringify({
          seq: this.seq++,
          action: "authentication_challenge",
          data: { token: this.token },
        }),
      );
      // Hello watchdog: a socket that opens but never authenticates would
      // otherwise hang forever (e.g. auth silently dropped). Close it and let
      // the backoff reconnect take over.
      this.clearHelloTimer();
      this.helloTimer = setTimeout(() => {
        this.helloTimer = null;
        this.log.warn(`ws: no hello within ${HELLO_TIMEOUT_MS / 1_000}s of open — closing socket to force reconnect`);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, HELLO_TIMEOUT_MS);
    });

    ws.addEventListener("message", (ev: MessageEvent) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      // Application-level ping from some server versions: echo back.
      if (msg.action === "ping") {
        try {
          ws.send(JSON.stringify({ seq: this.seq++, action: "pong" }));
        } catch {
          /* ignore */
        }
        return;
      }
      const event = msg.event;
      if (typeof event !== "string") {
        // seq_reply / status frames; surface failures (e.g. bad auth token).
        if (msg.status === "FAIL") {
          this.log.warn(`ws: request failed (seq_reply=${String(msg.seq_reply)})`, msg.error ?? msg);
        }
        return;
      }
      if (event === "hello") {
        this.clearHelloTimer();
        this.backoffMs = BACKOFF_START_MS; // authenticated & established — reset backoff
        this.helloCount++;
        this.log.info("ws: connected (hello received)");
        if (this.helloCount > 1 && this.onReconnect !== undefined) {
          // Reconnect after a drop (not the first connect): let the bot catch up.
          try {
            this.onReconnect();
          } catch (err) {
            this.log.error("ws: onReconnect callback threw", err);
          }
        }
      }
      const data = (msg.data ?? {}) as Record<string, unknown>;
      const broadcast = (msg.broadcast ?? {}) as Record<string, unknown>;
      try {
        this.handler(event, data, broadcast);
      } catch (err) {
        this.log.error(`ws: handler threw for event "${event}"`, err);
      }
    });

    ws.addEventListener("error", () => {
      // 'close' always follows 'error'; reconnect is scheduled there.
      this.log.warn("ws: socket error");
    });

    ws.addEventListener("close", (ev: CloseEvent) => {
      if (this.ws === ws) this.ws = null;
      this.clearHelloTimer();
      if (this.closed) return;
      this.log.warn(`ws: closed (code=${ev.code}); reconnecting in ${this.backoffMs}ms`);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_CAP_MS);
  }

  close(): void {
    this.closed = true;
    this.clearHelloTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws !== null) {
      try {
        this.ws.close(1000, "shutdown");
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
