// Companion Cloudflare Worker exporting the WallRoom Durable Object
// using WebSocket Hibernation API + 150ms event batching & live stroke streaming for 1,000+ concurrent artists.
import { DurableObject } from "cloudflare:workers";

interface WorkerEnv {
  WALL_ROOM: {
    getByName(name: string): { fetch(request: Request | string, init?: RequestInit): Promise<Response> };
  };
}

const BATCH_FLUSH_MS = 60;
const MAX_PREVIEW_BYTES = 120_000;
const AVATAR_STALE_MS = 25_000;
const PREVIEW_STALE_MS = 310_000;
const CHAT_TTL_MS = 10_000;
const CHAT_COOLDOWN_MS = 4_000;
const MAX_CHAT_LENGTH = 60;

interface AvatarRecord {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  sprinting: boolean;
  wave?: string;
  chat?: string;
  chatAt?: number;
  ts: number;
}

interface WallEventRecord {
  type: string;
  x?: number;
  y?: number;
  image?: string;
  artistId?: string;
  lockedBy?: string;
  lockExpiresAt?: string;
  clients?: number;
  id?: string;
  avatar?: AvatarRecord;
}

function sanitizeAvatar(raw: unknown, prev?: AvatarRecord): AvatarRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 64) : "";
  if (!id) return null;
  const now = Date.now();
  const x = typeof r.x === "number" && Number.isFinite(r.x) ? Math.max(-2_000_000, Math.min(2_000_000, r.x)) : 0;
  const y = typeof r.y === "number" && Number.isFinite(r.y) ? Math.max(-2_000_000, Math.min(2_000_000, r.y)) : 0;
  const vx = typeof r.vx === "number" && Number.isFinite(r.vx) ? Math.max(-2000, Math.min(2000, r.vx)) : 0;
  const vy = typeof r.vy === "number" && Number.isFinite(r.vy) ? Math.max(-2000, Math.min(2000, r.vy)) : 0;
  const name = typeof r.name === "string" && r.name.trim() ? r.name.replace(/\s+/g, " ").trim().slice(0, 24) : "শিল্পী";
  const color = typeof r.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(r.color) ? r.color : "#FF6B4A";
  const sprinting = Boolean(r.sprinting);
  const wave = typeof r.wave === "string" && r.wave.trim() ? r.wave.trim().slice(0, 12) : undefined;

  const rawChat = typeof r.chat === "string" ? r.chat.replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_LENGTH) : "";
  let chat: string | undefined;
  let chatAt: number | undefined;
  if (rawChat) {
    if (prev?.chat && prev.chat === rawChat && typeof prev.chatAt === "number") {
      if (now - prev.chatAt <= CHAT_TTL_MS) {
        chat = prev.chat;
        chatAt = prev.chatAt;
      }
    } else if (prev?.chatAt && now - prev.chatAt < CHAT_COOLDOWN_MS) {
      if (prev.chat && now - prev.chatAt <= CHAT_TTL_MS) {
        chat = prev.chat;
        chatAt = prev.chatAt;
      }
    } else {
      chat = rawChat;
      chatAt = now;
    }
  }

  return {
    id,
    name,
    color,
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    vx: Math.round(vx * 10) / 10,
    vy: Math.round(vy * 10) / 10,
    sprinting,
    ...(wave ? { wave } : {}),
    ...(chat && chatAt ? { chat, chatAt } : {}),
    ts: now,
  };
}

export class WallRoom extends DurableObject<WorkerEnv> {
  private pendingEvents: WallEventRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAvatars = new Map<string, AvatarRecord>();
  private activeLocks = new Map<string, { x: number; y: number; lockedBy: string; lockExpiresAt: string }>();
  private activePreviews = new Map<string, { x: number; y: number; image: string; ts: number }>();
  private socketAvatarIds = new WeakMap<WebSocket, string>();

  constructor(ctx: never, env: WorkerEnv) {
    super(ctx, env);
    if (typeof WebSocketRequestResponsePair !== "undefined") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  private setSocketAvatar(ws: WebSocket, avatar: AvatarRecord): void {
    this.activeAvatars.set(avatar.id, avatar);
    this.socketAvatarIds.set(ws, avatar.id);
    try {
      const attachable = ws as WebSocket & { serializeAttachment?: (value: unknown) => void };
      attachable.serializeAttachment?.({ avatar });
    } catch {
      // Ignore attachment serialization issues in mock runtimes
    }
  }

  private getSocketAvatarId(ws: WebSocket): string | null {
    const memId = this.socketAvatarIds.get(ws);
    if (memId) return memId;
    try {
      const attachable = ws as WebSocket & { deserializeAttachment?: () => unknown };
      const att = attachable.deserializeAttachment?.() as { avatar?: AvatarRecord } | null | undefined;
      if (att?.avatar?.id) return att.avatar.id;
    } catch {
      // Ignore
    }
    return null;
  }

  private collectFreshAvatars(): AvatarRecord[] {
    const now = Date.now();
    const byId = new Map<string, AvatarRecord>();
    for (const [id, av] of this.activeAvatars.entries()) {
      if (now - av.ts <= AVATAR_STALE_MS) {
        byId.set(id, av);
      } else {
        this.activeAvatars.delete(id);
      }
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachable = ws as WebSocket & { deserializeAttachment?: () => unknown };
        const att = attachable.deserializeAttachment?.() as { avatar?: AvatarRecord } | null | undefined;
        if (att?.avatar && now - att.avatar.ts <= AVATAR_STALE_MS) {
          byId.set(att.avatar.id, att.avatar);
        }
      } catch {
        // Ignore
      }
    }
    return Array.from(byId.values())
      .map((av) =>
        av.chatAt && now - av.chatAt > CHAT_TTL_MS ? { ...av, chat: undefined, chatAt: undefined } : av,
      )
      .slice(0, 120);
  }

  private collectFreshLocks(): Array<{ type: "tile_locked"; x: number; y: number; lockedBy: string; lockExpiresAt: string }> {
    const now = Date.now();
    const out: Array<{ type: "tile_locked"; x: number; y: number; lockedBy: string; lockExpiresAt: string }> = [];
    for (const [key, lock] of this.activeLocks.entries()) {
      const expMs = Date.parse(lock.lockExpiresAt);
      if (!Number.isFinite(expMs) || expMs <= now) {
        this.activeLocks.delete(key);
      } else {
        out.push({ type: "tile_locked", x: lock.x, y: lock.y, lockedBy: lock.lockedBy, lockExpiresAt: lock.lockExpiresAt });
      }
    }
    return out;
  }

  private collectFreshPreviews(): Array<{ type: "tile_preview"; x: number; y: number; image: string }> {
    const now = Date.now();
    const out: Array<{ type: "tile_preview"; x: number; y: number; image: string }> = [];
    for (const [key, item] of this.activePreviews.entries()) {
      if (now - item.ts > PREVIEW_STALE_MS) {
        this.activePreviews.delete(key);
      } else {
        out.push({ type: "tile_preview", x: item.x, y: item.y, image: item.image });
      }
    }
    return out;
  }

  private trackEventState(event: WallEventRecord): void {
    const ev = event as WallEventRecord & { tile?: { x?: number; y?: number } };
    if (
      ev.type === "tile_locked" &&
      Number.isInteger(ev.x) &&
      Number.isInteger(ev.y) &&
      typeof ev.lockedBy === "string" &&
      typeof ev.lockExpiresAt === "string"
    ) {
      const key = `${ev.x},${ev.y}`;
      const existing = this.activeLocks.get(key);
      if (existing && existing.lockedBy !== ev.lockedBy) {
        this.activePreviews.delete(key);
      }
      this.activeLocks.set(key, { x: ev.x!, y: ev.y!, lockedBy: ev.lockedBy, lockExpiresAt: ev.lockExpiresAt });
      if (this.activeLocks.size > 100) {
        const oldestKey = this.activeLocks.keys().next().value;
        if (oldestKey) this.activeLocks.delete(oldestKey);
      }
    } else if (ev.type === "tile_preview" && Number.isInteger(ev.x) && Number.isInteger(ev.y) && typeof ev.image === "string") {
      this.activePreviews.set(`${ev.x},${ev.y}`, { x: ev.x!, y: ev.y!, image: ev.image, ts: Date.now() });
      if (this.activePreviews.size > 40) {
        const oldestKey = this.activePreviews.keys().next().value;
        if (oldestKey) this.activePreviews.delete(oldestKey);
      }
    } else if ((ev.type === "tile_unlocked" || ev.type === "tile_hidden") && Number.isInteger(ev.x) && Number.isInteger(ev.y)) {
      this.activeLocks.delete(`${ev.x},${ev.y}`);
      this.activePreviews.delete(`${ev.x},${ev.y}`);
    } else if (ev.type === "tile_filled" && Number.isInteger(ev.tile?.x) && Number.isInteger(ev.tile?.y)) {
      this.activeLocks.delete(`${ev.tile!.x},${ev.tile!.y}`);
      this.activePreviews.delete(`${ev.tile!.x},${ev.tile!.y}`);
    } else if (ev.type === "wall_cleared") {
      this.activeLocks.clear();
      this.activePreviews.clear();
    }
  }

  private queueEvent(event: WallEventRecord): void {
    this.trackEventState(event);
    // Deduplicate pending live previews for the same tile and avatar_state by avatar id
    if (event.type === "tile_preview" && typeof event.x === "number" && typeof event.y === "number") {
      const idx = this.pendingEvents.findIndex(
        (e) => e.type === "tile_preview" && e.x === event.x && e.y === event.y,
      );
      if (idx >= 0) {
        this.pendingEvents[idx] = event;
      } else {
        this.pendingEvents.push(event);
      }
    } else if (event.type === "avatar_state" && event.avatar?.id) {
      const idx = this.pendingEvents.findIndex(
        (e) => e.type === "avatar_state" && e.avatar?.id === event.avatar?.id,
      );
      if (idx >= 0) {
        this.pendingEvents[idx] = event;
      } else {
        this.pendingEvents.push(event);
      }
    } else if (event.type === "presence_count") {
      const idx = this.pendingEvents.findIndex((e) => e.type === "presence_count");
      if (idx >= 0) {
        this.pendingEvents[idx] = event;
      } else {
        this.pendingEvents.push(event);
      }
    } else {
      this.pendingEvents.push(event);
    }

    const isImmediate =
      event.type === "avatar_leave" ||
      (event.type === "avatar_state" && Boolean(event.avatar?.chat));

    if (isImmediate || this.pendingEvents.length >= 64) {
      if (this.flushTimer !== null) clearTimeout(this.flushTimer);
      this.flushBroadcasts();
    } else if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => this.flushBroadcasts(), BATCH_FLUSH_MS);
    }
  }

  private flushBroadcasts(): void {
    this.flushTimer = null;
    if (this.pendingEvents.length === 0) return;

    const batch = this.pendingEvents;
    this.pendingEvents = [];
    const payload =
      batch.length === 1
        ? JSON.stringify(batch[0])
        : JSON.stringify({ type: "batch", events: batch });

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, "Send failed");
        } catch {
          // Already closed
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      const clientCount = Math.max(1, this.ctx.getWebSockets().length);
      try {
        server.send(
          JSON.stringify({
            type: "connected",
            clients: clientCount,
            avatars: this.collectFreshAvatars(),
          }),
        );
        const initialEvents: Array<WallEventRecord> = [...this.collectFreshLocks(), ...this.collectFreshPreviews()];
        if (initialEvents.length > 0) {
          server.send(JSON.stringify({ type: "batch", events: initialEvents }));
        }
      } catch {
        // Ignore transient initial send error
      }
      this.queueEvent({ type: "presence_count", clients: clientCount });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/broadcast") {
      try {
        const event = (await request.json()) as WallEventRecord;
        if (event.type === "avatar_state" && event.avatar?.id) {
          const prev = this.activeAvatars.get(String(event.avatar.id).trim().slice(0, 64));
          const clean = sanitizeAvatar(event.avatar, prev);
          if (clean) {
            this.activeAvatars.set(clean.id, clean);
            this.queueEvent({ type: "avatar_state", avatar: clean });
          }
        } else {
          this.queueEvent(event);
        }
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      return Response.json({ ok: true, queued: this.pendingEvents.length });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, clients: this.ctx.getWebSockets().length });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    if (typeof message !== "string" || message.length > MAX_PREVIEW_BYTES + 128) return;
    try {
      const parsed = JSON.parse(message) as WallEventRecord;
      if (
        parsed?.type === "tile_preview" &&
        Number.isInteger(parsed.x) &&
        Number.isInteger(parsed.y) &&
        typeof parsed.image === "string" &&
        parsed.image.startsWith("data:image/") &&
        parsed.image.length <= MAX_PREVIEW_BYTES
      ) {
        const activeLock = this.activeLocks.get(`${parsed.x},${parsed.y}`);
        if (
          activeLock &&
          Date.parse(activeLock.lockExpiresAt) > Date.now() &&
          typeof parsed.artistId === "string" &&
          parsed.artistId !== activeLock.lockedBy
        ) {
          return;
        }
        this.queueEvent({ type: "tile_preview", x: parsed.x, y: parsed.y, image: parsed.image });
        return;
      }

      if (parsed?.type === "avatar_state") {
        const prevSocketId = this.getSocketAvatarId(ws);
        const rawId = typeof (parsed.avatar as { id?: unknown } | undefined)?.id === "string"
          ? String((parsed.avatar as { id?: string }).id).trim().slice(0, 64)
          : "";
        const prev = rawId ? this.activeAvatars.get(rawId) : undefined;
        const clean = sanitizeAvatar(parsed.avatar, prev);
        if (clean) {
          if (prevSocketId && prevSocketId !== clean.id) {
            this.activeAvatars.delete(prevSocketId);
            this.queueEvent({ type: "avatar_leave", id: prevSocketId });
          }
          this.setSocketAvatar(ws, clean);
          this.queueEvent({ type: "avatar_state", avatar: clean });
        }
        return;
      }

      if (parsed?.type === "avatar_leave" && typeof parsed.id === "string") {
        const cleanId = parsed.id.trim().slice(0, 64);
        if (cleanId) {
          this.activeAvatars.delete(cleanId);
          this.socketAvatarIds.delete(ws);
          try {
            const attachable = ws as WebSocket & { serializeAttachment?: (value: unknown) => void };
            attachable.serializeAttachment?.(null);
          } catch {}
          this.queueEvent({ type: "avatar_leave", id: cleanId });
        }
      }
    } catch {
      // Ignore malformed client frames
    }
  }

  private handleSocketDisconnect(ws: WebSocket): void {
    const avatarId = this.getSocketAvatarId(ws);
    if (avatarId) {
      this.activeAvatars.delete(avatarId);
      this.socketAvatarIds.delete(ws);
      this.queueEvent({ type: "avatar_leave", id: avatarId });
    }
    const remaining = Math.max(0, this.ctx.getWebSockets().filter((s) => s !== ws).length);
    this.queueEvent({ type: "presence_count", clients: remaining });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.handleSocketDisconnect(ws);
    try {
      ws.close(code || 1000, reason || "Closed");
    } catch {}
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleSocketDisconnect(ws);
    try {
      ws.close(1011, "WebSocket error");
    } catch {}
  }
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const stub = env.WALL_ROOM.getByName("global-wall");
    return stub.fetch(request);
  },
};

export default worker;
