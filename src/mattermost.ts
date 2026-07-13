// Mattermost REST client over global fetch with Bearer token auth.
// Users and channels are cached in-memory as promises, so concurrent
// cold-cache lookups for the same id share one request.

import { normalizeBaseUrl } from "./config.ts";

export class MattermostError extends Error {
  status: number;
  body: string;

  constructor(message: string, status: number, body = "") {
    super(message);
    this.name = "MattermostError";
    this.status = status;
    this.body = body;
  }
}

export interface MmUser {
  id: string;
  username: string;
  is_bot?: boolean;
  /** Space-separated role list (e.g. "system_user system_admin"); present on live API responses. */
  roles?: string;
}

/**
 * True when the user holds Mattermost's system_admin role. Pure — enforced only as a naming
 * convenience; the actual trust move is that callers (ops.ts) must fetch this MmUser FRESH via
 * mm.getUserFresh(post.user_id) at enactment time — getUser() serves from a daemon-lifetime
 * cache, so a role change (demotion!) would never become visible through it — and never trust
 * anything the model's JSON claims about who is asking (see src/workspace.ts /
 * docs/DESIGN.md's trust-boundary section).
 */
export function isSystemAdmin(user: Pick<MmUser, "roles">): boolean {
  return (user.roles ?? "").split(/\s+/).includes("system_admin");
}

/**
 * The subset of MattermostClient that ops.ts needs (workspace_set/workspace_clear's admin
 * verification, read_channel's channel resolution) — deliberately narrow and interface-typed
 * (rather than the concrete class) so ops.ts's unit tests can supply a fake without a live
 * Mattermost instance or network mocking. A real MattermostClient satisfies this structurally.
 */
export interface OpsMattermostClient {
  getUser(userId: string): Promise<MmUser>;
  /** Cache-bypassing fetch — the workspace_set/workspace_clear/role_set admin checks MUST use this. */
  getUserFresh(userId: string): Promise<MmUser>;
  /** Always-fresh username resolution — role_set/role_remove target lookup (never trust model-claimed ids). */
  getUserByUsername(username: string): Promise<MmUser | undefined>;
  getChannelByNameOrId(nameOrId: string): Promise<MmChannel | undefined>;
  isChannelMember(channelId: string, userId: string): Promise<boolean>;
  /** True when `userId` belongs to `teamId` — role_set uses it to keep team-scoped roles team-scoped. */
  isTeamMember(teamId: string, userId: string): Promise<boolean>;
}

export interface MmFileInfo {
  id: string;
  name: string;
  /** Bytes; present on live post metadata — attachments.ts uses it to skip oversized files pre-download. */
  size?: number;
  mime_type?: string;
  /** Extension WITHOUT the dot (live metadata), e.g. "png". */
  extension?: string;
}

export interface MmPost {
  id: string;
  create_at: number;
  user_id: string;
  channel_id: string;
  root_id: string;
  message: string;
  type: string;
  props?: Record<string, unknown>;
  metadata?: { files?: MmFileInfo[] };
}

export interface MmChannel {
  id: string;
  type: string; // "O" open, "P" private, "D" direct, "G" group
  name: string;
  display_name: string;
  /** "" for D/G channels; used for team-scoped channel-policy checks (admin.ts). */
  team_id: string;
}

export interface MmTeam {
  id: string;
  name: string;
  display_name: string;
}

interface MmPostList {
  order: string[];
  posts: Record<string, MmPost>;
}

/** Chronological post order (create_at, id tiebreak) — the transcript contract is "oldest first",
 * so every consumer that inserts posts out of band (bot.ts's delta build) must re-sort with this. */
export function byCreateAtAsc(a: Pick<MmPost, "id" | "create_at">, b: Pick<MmPost, "id" | "create_at">): number {
  return a.create_at - b.create_at || a.id.localeCompare(b.id);
}

export class MattermostClient {
  private baseUrl: string;
  private token: string;
  private userCache: Map<string, Promise<MmUser>>;
  private channelCache: Map<string, Promise<MmChannel>>;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.userCache = new Map();
    this.channelCache = new Map();
  }

  /**
   * The ONE authenticated-fetch seam: auth header + non-2xx -> MattermostError shaping live here,
   * shared by the JSON path (request) and the raw-bytes path (getFileBytes) so neither can drift.
   * Returns the raw Response for the caller to consume; on error the body is read into the
   * MattermostError (bounded) and the response is fully drained.
   */
  private async authedFetch(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/api/v4${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MattermostError(
        `Mattermost ${method} ${path} failed: ${res.status} ${res.statusText}`,
        res.status,
        text.slice(0, 500),
      );
    }
    return res;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.authedFetch(method, path, body);
    const text = await res.text();
    if (text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MattermostError(`Mattermost ${method} ${path}: invalid JSON response`, res.status, text.slice(0, 500));
    }
  }

  /** Fetch via a promise cache; failed lookups are evicted so they can retry. */
  private cachedGet<T>(cache: Map<string, Promise<T>>, key: string, path: string): Promise<T> {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const pending = this.request<T>("GET", path);
    cache.set(key, pending);
    pending.catch(() => cache.delete(key));
    return pending;
  }

  async getMe(): Promise<MmUser> {
    return this.request<MmUser>("GET", "/users/me");
  }

  /** Get a user by id, with an in-memory cache. */
  getUser(userId: string): Promise<MmUser> {
    return this.cachedGet(this.userCache, userId, `/users/${userId}`);
  }

  /**
   * Get a user by id, BYPASSING the cache. The security-relevant checks (workspace_set /
   * workspace_clear enactment in ops.ts) must see role changes — e.g. an admin demoted five
   * minutes ago — without waiting for a daemon restart. The fresh result replaces the cached
   * entry so later getUser() calls see it too.
   */
  getUserFresh(userId: string): Promise<MmUser> {
    const pending = this.request<MmUser>("GET", `/users/${userId}`);
    this.userCache.set(userId, pending);
    pending.catch(() => this.userCache.delete(userId));
    return pending;
  }

  /**
   * Resolve a username (leading "@" already stripped by the caller) to a user, always FRESH —
   * role_set/role_remove grants hinge on this mapping, so it must reflect the live server, never
   * a cache. 404 (no such user) returns undefined so the caller declines explicitly; other errors
   * propagate. The result also refreshes the by-id cache.
   */
  async getUserByUsername(username: string): Promise<MmUser | undefined> {
    try {
      const user = await this.request<MmUser>("GET", `/users/username/${encodeURIComponent(username)}`);
      this.userCache.set(user.id, Promise.resolve(user));
      return user;
    } catch (err) {
      if (err instanceof MattermostError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** Get a channel by id, with an in-memory cache. */
  getChannel(channelId: string): Promise<MmChannel> {
    return this.cachedGet(this.channelCache, channelId, `/channels/${channelId}`);
  }

  /** Teams the bot is a member of (used by admin-cli's list-channels/audit). */
  async getMyTeams(): Promise<MmTeam[]> {
    return this.request<MmTeam[]>("GET", "/users/me/teams");
  }

  /** Channels (of every type) the bot is a member of on a given team. */
  async getMyChannelsForTeam(teamId: string): Promise<MmChannel[]> {
    return this.request<MmChannel[]>("GET", `/users/me/teams/${teamId}/channels`);
  }

  /**
   * Resolve a channel the bot belongs to, by id OR by name/display name (case-insensitive, a
   * leading "#" is stripped), across every team the bot is a member of — used by the read_channel
   * op (ops.ts), which is handed a human-typed channel reference, not an id. O/P channels only:
   * DMs/group messages have no stable, guessable name and are excluded from cross-channel reads
   * by design (same team-scoped restriction admin-cli.ts's collectChannelRows already applies).
   *
   * Both id and name matches are checked against getMyChannelsForTeam() — the bot's OWN verified
   * membership list — never a raw GET /channels/{id} call. That matters: Mattermost grants GET
   * /channels/{id} for a public (O) channel via team-level PermissionReadPublicChannel regardless
   * of whether the bot has actually joined it, which would let a chat-supplied channel id resolve
   * a channel the bot was never added to — silently widening "the bot's own channels" into "every
   * public channel on any team the bot is on". Matching only against the membership list closes
   * that gap and keeps the id and name paths consistent.
   *
   * Returns undefined only after every membership listing succeeded and no match exists. A failed
   * Mattermost lookup propagates, so the caller reports an infrastructure error rather than the
   * false authorization claim that the bot is not a member.
   */
  async getChannelByNameOrId(nameOrId: string): Promise<MmChannel | undefined> {
    const needle = nameOrId.trim().toLowerCase().replace(/^#/, "");
    if (needle === "") return undefined;
    const teams = await this.getMyTeams();
    const channelResults = await Promise.allSettled(teams.map((team) => this.getMyChannelsForTeam(team.id)));
    for (const result of channelResults) {
      if (result.status !== "fulfilled") continue;
      const channels = result.value;
      const match = channels.find(
        (c) =>
          (c.type === "O" || c.type === "P") &&
          (c.id === nameOrId || c.name.toLowerCase() === needle || c.display_name.toLowerCase() === needle),
      );
      if (match !== undefined) return match;
    }
    const failed = channelResults.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    return undefined;
  }

  /**
   * True when `userId` is themselves a member of `channelId` — GET
   * /channels/{channelId}/members/{userId} 404s for a non-member. This is the authorization check
   * read_channel (ops.ts) needs beyond "the bot belongs to this channel": the bot's own (broader)
   * membership is never sufficient proof that the person asking is allowed to see this channel's
   * content — without this, any user who can address the bot in one open channel could read the
   * transcript of any other channel the bot also happens to be in, including private ones they
   * were never added to (a confused-deputy data leak). Never throws for a 404; other errors
   * propagate so a transient failure fails closed via the caller's `.catch(() => false)`.
   */
  async isChannelMember(channelId: string, userId: string): Promise<boolean> {
    try {
      await this.request<unknown>("GET", `/channels/${channelId}/members/${userId}`);
      return true;
    } catch (err) {
      if (err instanceof MattermostError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * True when `userId` is a member of `teamId` — GET /teams/{teamId}/members/{userId} 404s for a
   * non-member. Used by role_set (ops.ts): stakeholder roles are team-scoped, so a role must not be
   * assigned to someone outside the team (they could never be asked, and would be @mentioned in a
   * team they can't see). 404 → false; other errors propagate so a transient failure fails closed
   * via the caller's `.catch(() => false)`, same posture as isChannelMember.
   */
  async isTeamMember(teamId: string, userId: string): Promise<boolean> {
    try {
      await this.request<unknown>("GET", `/teams/${teamId}/members/${userId}`);
      return true;
    } catch (err) {
      if (err instanceof MattermostError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Thread posts for a root post, oldest first, optionally bounded.
   *
   * Bounding semantics verified against the live server (Mattermost 11.8.2
   * team edition, 2026-07-05): `GET /posts/{rootId}/thread` takes camelCase
   * `perPage` + `direction`. `direction=down` is start-anchored — it returns
   * the root plus the OLDEST posts, exactly `perPage` posts total, with
   * `has_next` flagging truncation. `direction=up` returns the root plus the
   * `perPage` NEWEST posts. `fromPost=<id>` pagination returned an EMPTY post
   * list on this version (broken/unsupported), so we cap with `perPage`
   * instead of paginating; snake_case `per_page` is ignored entirely.
   */
  async getThread(rootId: string, limit?: number, direction: "down" | "up" = "down"): Promise<MmPost[]> {
    const query = limit !== undefined ? `?perPage=${limit}&direction=${direction}` : "";
    const list = await this.request<MmPostList>("GET", `/posts/${rootId}/thread${query}`);
    return Object.values(list.posts).sort(byCreateAtAsc);
  }

  /** Most recent channel posts, returned oldest first, capped at `limit`. */
  async getChannelPosts(channelId: string, limit: number): Promise<MmPost[]> {
    const list = await this.request<MmPostList>("GET", `/channels/${channelId}/posts?per_page=${limit}`);
    return Object.values(list.posts).sort(byCreateAtAsc).slice(-limit);
  }

  /**
   * Raw bytes of an uploaded file (GET /files/{id} returns the content, not JSON). The bot can
   * only fetch files from channels it belongs to — exactly the posts it already receives — so this
   * adds no reach beyond what the transcript itself exposes. Used by attachments.ts.
   *
   * `maxBytes`: reject via the Content-Length header BEFORE arrayBuffer() pulls the whole body
   * into memory — the caller's own size cap otherwise only fires after a multi-hundred-MB upload
   * was already buffered (reachable when file METADATA lacks/understates `size`, so the caller's
   * pre-download check was skipped). Bodies without the header still buffer; the caller's
   * post-download check remains the backstop.
   */
  async getFileBytes(fileId: string, maxBytes?: number): Promise<Uint8Array> {
    const res = await this.authedFetch("GET", `/files/${encodeURIComponent(fileId)}`);
    if (maxBytes !== undefined) {
      const declared = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new MattermostError(
          `file ${fileId} is ${declared} bytes, over the ${maxBytes}-byte per-file cap`,
          413,
        );
      }
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async createPost(args: { channel_id: string; message: string; root_id?: string }): Promise<MmPost> {
    return this.request<MmPost>("POST", "/posts", args);
  }

  /** In-place edit of an existing post's message. */
  async patchPost(postId: string, message: string): Promise<MmPost> {
    return this.request<MmPost>("PUT", `/posts/${postId}/patch`, { message });
  }

  /** Fire a typing indicator; degrades silently if the endpoint is missing (404). */
  async typing(userId: string, channelId: string, parentId?: string): Promise<void> {
    try {
      await this.request<void>("POST", `/users/${userId}/typing`, {
        channel_id: channelId,
        ...(parentId !== undefined && parentId !== "" ? { parent_id: parentId } : {}),
      });
    } catch (err) {
      if (err instanceof MattermostError && err.status === 404) return; // endpoint not available — degrade silently
      throw err;
    }
  }
}
