// Unified Server Backend for Ekta Deyal: D1 + R2 store, local MemoryWallStore,
// identity hashing, PNG validation, concurrency locks, 5/day limit, and API router.

import {
  CHAT_COOLDOWN_MS,
  CHAT_TTL_MS,
  DEFAULT_WALL_THEME,
  MAX_CHAT_LENGTH,
  MAX_COMMENT_LENGTH,
  MAX_QUERY_AREA,
  MAX_QUERY_SPAN,
  findRecommendedFreeSpot,
  getDhakaDateString,
  getPencilColorForId,
  isWallTheme,
  type AdminDrawingRow,
  type AdminLockRow,
  type AdminOverviewResponse,
  type AdminReportEntry,
  type ArtistIdentity,
  type AvatarState,
  type ClaimResponse,
  type CloudflareEnv,
  type D1Database,
  type DrawingComment,
  type DurableObjectNamespace,
  type FilledTile,
  type HallOfFameEntry,
  type R2Bucket,
  type ReactionCounts,
  type ReactionEmoji,
  type SubmitResponse,
  type Tile,
  type TilesApiResponse,
  type TilesQueryBounds,
  type TimelapseDayGroup,
  type TimelapseItem,
  type TimelapseResponse,
  type WallRealtimeEvent,
  type WallStats,
  type WallTheme,
} from "./wall";

export const LOCK_DURATION_SECONDS = 360; // 5 min draw time + 60s upload buffer
export const MAX_DAILY_DRAWINGS = 5;
export const MIN_DAILY_DRAWINGS = 1;
export const MAX_DAILY_DRAWINGS_CAP = 100;

function parseDailyLimitSetting(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(num) || num < MIN_DAILY_DRAWINGS || num > MAX_DAILY_DRAWINGS_CAP) return null;
  return num;
}
export const MAX_PNG_BYTES = 512 * 1024;
export const MAX_PNG_DIMENSION = 512;
export const REPORT_HIDE_THRESHOLD = 3;
export const MAX_LIVE_PREVIEW_LEN = 120_000;

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const RECOVERY_CODE_REGEX = /^DEYAL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/;
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ALLOWED_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
const INTEGER_PATTERN = /^-?\d+$/;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function isReactionEmoji(value: unknown): value is ReactionEmoji {
  return value === "love" || value === "fire" || value === "haha";
}

function normalizeDisplayName(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim().slice(0, 32);
  if (clean.length < 2) {
    throw new ApiError(400, "ডাকনাম কমপক্ষে ২ অক্ষরের হতে হবে।", "INVALID_DISPLAY_NAME");
  }
  return clean;
}

function emptyReactions(): ReactionCounts {
  return { love: 0, fire: 0, haha: 0 };
}

function getTodayDrawCount(lastDrewDate: string | null, dailyDrawCount: number, todayDhaka: string): number {
  if (lastDrewDate !== todayDhaka) return 0;
  return Math.max(0, Number(dailyDrawCount) || 0);
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateRecoveryCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let chars = "";
  for (let i = 0; i < 8; i++) chars += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `DEYAL-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function normalizeRecoveryCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, "");
  return RECOVERY_CODE_REGEX.test(cleaned) ? cleaned : null;
}

export function generateSecretToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generateDefaultDisplayName(): string {
  const bytes = new Uint8Array(2);
  crypto.getRandomValues(bytes);
  return `শিল্পী #${1000 + (((bytes[0] << 8) | bytes[1]) % 9000)}`;
}

export function validateAndSanitizePng(rawBytes: Uint8Array): { bytes: Uint8Array; width: number; height: number } {
  if (rawBytes.byteLength < 33 || rawBytes.byteLength > MAX_PNG_BYTES) {
    throw new ApiError(400, "ছবির সাইজ ৫১২ কেবি-র বেশি হতে পারবে না বা ফাইলটি সঠিক PNG নয়।", "INVALID_IMAGE_SIZE");
  }
  for (let i = 0; i < 8; i++) {
    if (rawBytes[i] !== PNG_MAGIC[i]) {
      throw new ApiError(400, "শুধুমাত্র বৈধ PNG ছবি গ্রহণ করা হয়।", "INVALID_PNG");
    }
  }

  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let hasIhdr = false;
  let hasIdat = false;
  let hasIend = false;
  const kept: Uint8Array[] = [];

  while (offset + 12 <= rawBytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(rawBytes[offset + 4], rawBytes[offset + 5], rawBytes[offset + 6], rawBytes[offset + 7]);
    const totalChunkLen = 12 + length;
    if (offset + totalChunkLen > rawBytes.byteLength) throw new ApiError(400, "ক্ষতিগ্রস্ত PNG ফাইল।", "CORRUPT_PNG");

    if (crc32(rawBytes.subarray(offset + 4, offset + 8 + length)) !== view.getUint32(offset + 8 + length, false)) {
      throw new ApiError(400, "PNG চেকসাম সঠিক নয়।", "BAD_PNG_CRC");
    }

    if (!hasIhdr) {
      if (type !== "IHDR" || length !== 13) throw new ApiError(400, "PNG হেডার সঠিক নয়।", "INVALID_IHDR");
      width = view.getUint32(offset + 8, false);
      height = view.getUint32(offset + 12, false);
      if (width < 1 || height < 1 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width !== height) {
        throw new ApiError(400, `ছবির মাপ অবশ্যই বর্গাকার এবং সর্বোচ্চ ${MAX_PNG_DIMENSION}x${MAX_PNG_DIMENSION} পিক্সেল হতে হবে।`, "INVALID_DIMENSIONS");
      }
      hasIhdr = true;
    }

    if (type === "IDAT") hasIdat = true;
    if (ALLOWED_CHUNKS.has(type)) kept.push(rawBytes.subarray(offset, offset + totalChunkLen));
    offset += totalChunkLen;
    if (type === "IEND") {
      hasIend = true;
      break;
    }
  }

  if (!hasIhdr || !hasIdat || !hasIend) throw new ApiError(400, "অসম্পূর্ণ PNG ফাইল।", "INCOMPLETE_PNG");

  const sanitized = new Uint8Array(PNG_MAGIC.length + kept.reduce((s, c) => s + c.length, 0));
  sanitized.set(PNG_MAGIC, 0);
  let cursor = PNG_MAGIC.length;
  for (const chunk of kept) {
    sanitized.set(chunk, cursor);
    cursor += chunk.length;
  }
  return { bytes: sanitized, width, height };
}

export function decodeBase64Png(input: string): Uint8Array {
  const stripped = input.startsWith("data:image/png;base64,") ? input.slice(22) : input;
  if (!stripped || stripped.length > MAX_PNG_BYTES * 1.45) {
    throw new ApiError(400, "ছবির ডেটা খালি বা অতিরিক্ত বড়।", "INVALID_IMAGE_DATA");
  }
  let binary: string;
  try {
    binary = atob(stripped);
  } catch {
    throw new ApiError(400, "সঠিক base64 PNG নয়।", "INVALID_BASE64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function buildTileImageUrl(x: number, y: number, r2PublicUrl?: string, version?: string): string {
  const file = `${x}_${y}.png`;
  const base = r2PublicUrl?.trim() ? `${r2PublicUrl.replace(/\/$/, "")}/${file}` : `/api/images/${file}`;
  return version ? `${base}?v=${encodeURIComponent(version)}` : base;
}

function encodeBase64Png(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:image/png;base64,${btoa(binary)}`;
}

function appendVersionIfMissing(url: string, version: string): string {
  if (!url || !version || url.startsWith("data:") || url.includes("?v=") || url.includes("&v=")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}`;
}

function imgVersionFromBase64(dataUrl: string): string {
  const start = Math.max(0, dataUrl.length - 36);
  const slice = dataUrl.slice(start, start + 12).replace(/[^a-zA-Z0-9_-]/g, "");
  return `${slice}${dataUrl.length}`;
}

function resolveD1ImageUrl(
  x: number,
  y: number,
  drawingId: string,
  imageUrl: string | null,
  imgVer: string | null | undefined,
  r2PublicUrl?: string,
): string {
  const ver = imgVer || drawingId.slice(0, 8);
  if (!imageUrl || imageUrl.startsWith("data:")) {
    return buildTileImageUrl(x, y, r2PublicUrl, ver);
  }
  return appendVersionIfMissing(imageUrl, ver);
}

function keyOf(x: number, y: number): string {
  return `${x},${y}`;
}

function groupTimelapseItems(items: TimelapseItem[]): TimelapseResponse {
  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.x - b.x || a.y - b.y);
  const groupsMap = new Map<string, TimelapseItem[]>();
  const artistIds = new Set<string>();
  for (const item of items) {
    artistIds.add(item.artistId);
    const list = groupsMap.get(item.dhakaDate);
    if (list) list.push(item);
    else groupsMap.set(item.dhakaDate, [item]);
  }
  const days: TimelapseDayGroup[] = Array.from(groupsMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dayItems]) => ({ date, items: dayItems }));
  return { days, totalDrawings: items.length, totalArtists: artistIds.size };
}

export type AdminAction =
  | "hide"
  | "unhide"
  | "dismiss_reports"
  | "delete"
  | "unlock"
  | "reset_all_limits"
  | "clear_wall"
  | "set_theme"
  | "set_prompt"
  | "set_limit"
  | "set_timelapse";

export interface AdminModerationOutcome {
  ok: boolean;
  action: AdminAction;
  theme?: WallTheme;
  prompt?: string | null;
  dailyLimit?: number;
  timelapseEnabled?: boolean;
  x?: number;
  y?: number;
  drawingId?: string;
  tile?: FilledTile;
  stats?: WallStats;
}

const AVATAR_HTTP_STALE_MS = 25_000;
const globalForAvatars = globalThis as typeof globalThis & {
  __ektaDeyalAvatars?: Map<string, AvatarState>;
  __ektaDeyalAvatarsLeftAt?: Map<string, number>;
};

function getAvatarMap(): Map<string, AvatarState> {
  if (!globalForAvatars.__ektaDeyalAvatars) {
    globalForAvatars.__ektaDeyalAvatars = new Map<string, AvatarState>();
  }
  return globalForAvatars.__ektaDeyalAvatars;
}

function getAvatarLeftAtMap(): Map<string, number> {
  if (!globalForAvatars.__ektaDeyalAvatarsLeftAt) {
    globalForAvatars.__ektaDeyalAvatarsLeftAt = new Map<string, number>();
  }
  return globalForAvatars.__ektaDeyalAvatarsLeftAt;
}

function recordEphemeralAvatar(avatar: AvatarState): void {
  const map = getAvatarMap();
  map.set(avatar.id, avatar);
  if (map.size > 150) {
    const cutoff = Date.now() - AVATAR_HTTP_STALE_MS;
    for (const [k, v] of map.entries()) {
      if (v.ts < cutoff) map.delete(k);
    }
  }
}

function removeEphemeralAvatar(id: string, leftAtTs: number = Date.now()): void {
  getAvatarMap().delete(id);
  const leftMap = getAvatarLeftAtMap();
  leftMap.set(id, leftAtTs);
  if (leftMap.size > 200) {
    const cutoff = Date.now() - 60_000;
    for (const [k, v] of leftMap.entries()) {
      if (v < cutoff) leftMap.delete(k);
    }
  }
}

function getEphemeralAvatars(now: Date = new Date()): AvatarState[] {
  const map = getAvatarMap();
  const nowMs = now.getTime();
  const cutoff = nowMs - AVATAR_HTTP_STALE_MS;
  const list: AvatarState[] = [];
  for (const [id, av] of map.entries()) {
    if (av.ts < cutoff) {
      map.delete(id);
    } else if (av.chatAt && nowMs - av.chatAt > CHAT_TTL_MS) {
      list.push({ ...av, chat: undefined, chatAt: undefined });
    } else {
      list.push(av);
    }
  }
  return list.slice(0, 120);
}

export interface WallStore {
  createArtist(displayName?: string): Promise<ArtistIdentity>;
  updateDisplayName(artistId: string, rawName: string): Promise<string>;
  restoreArtist(rawCode: string, clientKey: string, now?: Date): Promise<ArtistIdentity>;
  getArtistByToken(token: string): Promise<ArtistIdentity | null>;
  getViewportTiles(bounds: TilesQueryBounds, now?: Date): Promise<TilesApiResponse>;
  claimTile(artistId: string, x: number, y: number, clientKey: string, now?: Date): Promise<ClaimResponse>;
  cancelTileLock(artistId: string, x: number, y: number): Promise<boolean>;
  setLivePreview(artistId: string, x: number, y: number, image: string, now?: Date): Promise<boolean>;
  submitTile(
    artistId: string,
    x: number,
    y: number,
    pngBytes: Uint8Array,
    clientKey: string,
    now?: Date,
    title?: string,
  ): Promise<{ result: SubmitResponse; stats: WallStats }>;
  editTile(
    artistId: string,
    drawingId: string,
    pngBytes: Uint8Array,
    clientKey: string,
    now?: Date,
    title?: string,
    expectedImageUrl?: string,
  ): Promise<{ tile: FilledTile; stats: WallStats }>;
  toggleReaction(
    artistId: string,
    drawingId: string,
    emoji: ReactionEmoji,
    clientKey: string,
    now?: Date,
  ): Promise<{ x: number; y: number; drawingId: string; reactions: ReactionCounts; mine: ReactionEmoji | null; stats: WallStats }>;
  getComments(drawingId: string): Promise<DrawingComment[]>;
  createComment(
    artistId: string,
    drawingId: string,
    rawBody: string,
    clientKey: string,
    now?: Date,
  ): Promise<{ x: number; y: number; drawingId: string; comment: DrawingComment; commentCount: number }>;
  updateComment(
    artistId: string,
    commentId: string,
    rawBody: string,
  ): Promise<{ drawingId: string; comment: DrawingComment } | null>;
  deleteComment(
    artistId: string,
    commentId: string,
  ): Promise<{ x: number; y: number; drawingId: string; commentId: string; commentCount: number } | null>;
  createReport(artistId: string, drawingId: string, reason: string, clientKey: string, now?: Date): Promise<{ hidden: boolean; x: number; y: number }>;
  getTimelapse(): Promise<TimelapseResponse>;
  getTileImage(key: string): Promise<Uint8Array | null>;
  checkAdminRateLimit(clientKey: string, now?: Date): Promise<void>;
  getAdminOverview(now?: Date): Promise<AdminOverviewResponse>;
  adminModerate(
    action: AdminAction,
    params: { drawingId?: string; x?: number; y?: number; theme?: WallTheme; prompt?: string | null; dailyLimit?: number; enabled?: boolean },
  ): Promise<AdminModerationOutcome>;
}

interface TileQueryRow {
  x: number;
  y: number;
  status: string;
  locked_by: string | null;
  lock_expires_at: string | null;
  drawing_id: string | null;
  artist_id: string | null;
  image_url: string | null;
  img_ver?: string | null;
  title: string | null;
  is_hidden: number | null;
  drawing_created_at: string | null;
  artist_name: string | null;
}

interface ArtistRow {
  id: string;
  display_name: string;
  last_drew_date: string | null;
  daily_draw_count: number;
  drawing_count: number;
}

const d1CommentsReadySet = new WeakSet<D1Database>();

export class D1WallStore implements WallStore {
  constructor(
    private readonly db: D1Database,
    private readonly bucket?: R2Bucket,
    private readonly r2PublicUrl?: string,
  ) {}

  private async ensureCommentsTable(): Promise<void> {
    if (d1CommentsReadySet.has(this.db)) return;
    await this.db
      .prepare(
        `CREATE TABLE IF NOT EXISTS comments (
          id TEXT PRIMARY KEY,
          drawing_id TEXT NOT NULL REFERENCES drawings(id),
          artist_id TEXT NOT NULL REFERENCES artists(id),
          body TEXT NOT NULL,
          created_at TEXT NOT NULL
        )`,
      )
      .run();
    await this.db
      .prepare("CREATE INDEX IF NOT EXISTS idx_comments_drawing_id ON comments(drawing_id, created_at)")
      .run();
    d1CommentsReadySet.add(this.db);
  }

  private async checkRateLimit(key: string, limit: number, windowMs: number, now: Date) {
    const nowMs = now.getTime();
    const row = await this.db
      .prepare("SELECT count, window_start FROM rate_limits WHERE key = ?")
      .bind(key)
      .first<{ count: number; window_start: number }>();

    if (!row || nowMs - row.window_start >= windowMs) {
      await this.db
        .prepare(
          "INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start",
        )
        .bind(key, nowMs)
        .run();
      return;
    }
    if (row.count >= limit) throw new ApiError(429, "অনেক বেশি চেষ্টা হয়েছে, একটু পরে আবার চেষ্টা করো।", "RATE_LIMITED");
    await this.db.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").bind(key).run();
  }

  async createArtist(displayName?: string): Promise<ArtistIdentity> {
    const id = crypto.randomUUID();
    const token = generateSecretToken();
    const recoveryCode = generateRecoveryCode();
    const [tokenHash, recoveryCodeHash] = await Promise.all([sha256Hex(token), sha256Hex(recoveryCode)]);
    const cleanName = displayName?.trim().slice(0, 40) || generateDefaultDisplayName();

    const dailyLimit = await this.getDailyLimit();
    await this.db
      .prepare("INSERT INTO artists (id, display_name, recovery_code_hash, token_hash, last_drew_date, daily_draw_count, created_at) VALUES (?, ?, ?, ?, NULL, 0, ?)")
      .bind(id, cleanName, recoveryCodeHash, tokenHash, new Date().toISOString())
      .run();

    return {
      id,
      displayName: cleanName,
      token,
      recoveryCode,
      lastDrewDate: null,
      dailyDrawCount: 0,
      dailyLimit,
      hasDrawnBefore: false,
    };
  }

  async updateDisplayName(artistId: string, rawName: string): Promise<string> {
    const clean = normalizeDisplayName(rawName);
    await this.db.prepare("UPDATE artists SET display_name = ? WHERE id = ?").bind(clean, artistId).run();
    return clean;
  }

  async restoreArtist(rawCode: string, clientKey: string, now: Date = new Date()): Promise<ArtistIdentity> {
    await this.checkRateLimit(`restore:${clientKey}`, 5, 15 * 60 * 1000, now);
    const normalized = normalizeRecoveryCode(rawCode);
    const logAttempt = async (success: boolean) => {
      const hashedClient = await sha256Hex(clientKey);
      await this.db
        .prepare("INSERT INTO restore_attempts (id, client_key, success, created_at) VALUES (?, ?, ?, ?)")
        .bind(crypto.randomUUID(), hashedClient.slice(0, 32), success ? 1 : 0, now.toISOString())
        .run();
    };

    if (!normalized) {
      await logAttempt(false);
      throw new ApiError(400, "সঠিক রিকভারি কোড দাও (যেমন: DEYAL-XXXX-XXXX)।", "INVALID_CODE_FORMAT");
    }

    const artist = await this.db
      .prepare("SELECT a.id, a.display_name, a.last_drew_date, a.daily_draw_count, (SELECT COUNT(*) FROM drawings d WHERE d.artist_id = a.id) AS drawing_count FROM artists a WHERE a.recovery_code_hash = ?")
      .bind(await sha256Hex(normalized))
      .first<ArtistRow>();

    if (!artist) {
      await logAttempt(false);
      throw new ApiError(404, "এই রিকভারি কোডে কোনো শিল্পী পাওয়া যায়নি।", "CODE_NOT_FOUND");
    }

    const newToken = generateSecretToken();
    await this.db.prepare("UPDATE artists SET token_hash = ? WHERE id = ?").bind(await sha256Hex(newToken), artist.id).run();
    await logAttempt(true);

    const dailyLimit = await this.getDailyLimit();
    const todayDhaka = getDhakaDateString(now);
    return {
      id: artist.id,
      displayName: artist.display_name,
      token: newToken,
      recoveryCode: normalized,
      lastDrewDate: artist.last_drew_date,
      dailyDrawCount: getTodayDrawCount(artist.last_drew_date, artist.daily_draw_count, todayDhaka),
      dailyLimit,
      hasDrawnBefore: Number(artist.drawing_count) > 0,
    };
  }

  async getArtistByToken(token: string): Promise<ArtistIdentity | null> {
    if (!token || token.length < 16) return null;
    const row = await this.db
      .prepare("SELECT a.id, a.display_name, a.last_drew_date, a.daily_draw_count, (SELECT COUNT(*) FROM drawings d WHERE d.artist_id = a.id) AS drawing_count FROM artists a WHERE a.token_hash = ?")
      .bind(await sha256Hex(token))
      .first<ArtistRow>();
    if (!row) return null;
    const dailyLimit = await this.getDailyLimit();
    const todayDhaka = getDhakaDateString();
    return {
      id: row.id,
      displayName: row.display_name,
      token,
      lastDrewDate: row.last_drew_date,
      dailyDrawCount: getTodayDrawCount(row.last_drew_date, row.daily_draw_count, todayDhaka),
      dailyLimit,
      hasDrawnBefore: Number(row.drawing_count) > 0,
    };
  }

  private async getTheme(): Promise<WallTheme> {
    try {
      const row = await this.db
        .prepare("SELECT value FROM wall_settings WHERE key = 'wall_theme'")
        .first<{ value: string }>();
      return isWallTheme(row?.value) ? row.value : DEFAULT_WALL_THEME;
    } catch {
      return DEFAULT_WALL_THEME;
    }
  }

  private async getDailyPrompt(): Promise<string | null> {
    try {
      const row = await this.db
        .prepare("SELECT value FROM wall_settings WHERE key = 'daily_prompt'")
        .first<{ value: string }>();
      const clean = row?.value?.trim();
      return clean ? clean : null;
    } catch {
      return null;
    }
  }

  private async getDailyLimit(): Promise<number> {
    try {
      const row = await this.db
        .prepare("SELECT value FROM wall_settings WHERE key = 'daily_limit'")
        .first<{ value: string }>();
      return parseDailyLimitSetting(row?.value) ?? MAX_DAILY_DRAWINGS;
    } catch {
      return MAX_DAILY_DRAWINGS;
    }
  }

  private async getTimelapseEnabled(): Promise<boolean> {
    try {
      const row = await this.db
        .prepare("SELECT value FROM wall_settings WHERE key = 'timelapse_enabled'")
        .first<{ value: string }>();
      return row?.value !== "0";
    } catch {
      return true;
    }
  }

  private async getStats(now: Date): Promise<WallStats> {
    const nowIso = now.toISOString();
    const [s, theme, dailyPrompt, dailyLimit, timelapseEnabled, locksRes, occupiedRes, hallRes] = await Promise.all([
      this.db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM drawings) AS filled_count,
            (SELECT COUNT(*) FROM tiles WHERE status = 'locked' AND lock_expires_at > ?) AS locked_count,
            (SELECT COUNT(DISTINCT artist_id) FROM drawings) AS artist_count`,
        )
        .bind(nowIso)
        .first<{ filled_count: number; locked_count: number; artist_count: number }>(),
      this.getTheme(),
      this.getDailyPrompt(),
      this.getDailyLimit(),
      this.getTimelapseEnabled(),
      this.db
        .prepare("SELECT x, y FROM tiles WHERE status = 'locked' AND lock_expires_at > ? ORDER BY lock_expires_at DESC LIMIT 10")
        .bind(nowIso)
        .all<{ x: number; y: number }>(),
      this.db
        .prepare("SELECT x, y FROM tiles WHERE status = 'filled' OR (status = 'locked' AND lock_expires_at > ?)")
        .bind(nowIso)
        .all<{ x: number; y: number }>()
        .catch(() => ({ results: [] as { x: number; y: number }[] })),
      this.db
        .prepare(
          `SELECT d.id, d.tile_x AS x, d.tile_y AS y,
                  CASE WHEN d.image_url LIKE 'data:%' THEN NULL ELSE d.image_url END AS image_url,
                  CASE WHEN d.image_url LIKE 'data:%' THEN (substr(d.image_url, max(1, length(d.image_url) - 36), 12) || length(d.image_url)) ELSE NULL END AS img_ver,
                  d.title, d.created_at,
                  COALESCE(a.display_name, 'অজানা শিল্পী') AS artist_name,
                  COUNT(r.emoji) AS total_reactions,
                  SUM(CASE WHEN r.emoji = 'love' THEN 1 ELSE 0 END) AS r_love,
                  SUM(CASE WHEN r.emoji = 'fire' THEN 1 ELSE 0 END) AS r_fire,
                  SUM(CASE WHEN r.emoji = 'haha' THEN 1 ELSE 0 END) AS r_haha
           FROM drawings d
           LEFT JOIN artists a ON a.id = d.artist_id
           JOIN reactions r ON r.drawing_id = d.id
           WHERE d.is_hidden = 0
           GROUP BY d.id
           HAVING total_reactions > 0
           ORDER BY total_reactions DESC, d.created_at DESC
           LIMIT 6`,
        )
        .all<{
          id: string;
          x: number;
          y: number;
          image_url: string | null;
          img_ver: string | null;
          title: string | null;
          created_at: string;
          artist_name: string | null;
          total_reactions: number;
          r_love: number;
          r_fire: number;
          r_haha: number;
        }>()
        .catch(() => ({ results: [] })),
    ]);
    const occupiedSet = new Set<string>(occupiedRes.results.map((r) => keyOf(r.x, r.y)));
    const totalFilledTiles = Number(s?.filled_count ?? 0);
    const hallOfFame: HallOfFameEntry[] = hallRes.results.map((h) => ({
      id: h.id,
      x: h.x,
      y: h.y,
      imageUrl: resolveD1ImageUrl(h.x, h.y, h.id, h.image_url, h.img_ver, this.r2PublicUrl),
      artistName: h.artist_name ?? "অজানা শিল্পী",
      caption: h.title ?? null,
      totalReactions: Number(h.total_reactions),
      reactions: {
        love: Number(h.r_love ?? 0),
        fire: Number(h.r_fire ?? 0),
        haha: Number(h.r_haha ?? 0),
      },
      createdAt: h.created_at,
    }));
    const topEntry = hallOfFame[0];
    return {
      totalFilledTiles,
      totalFrontierTiles: totalFilledTiles === 0 ? 1 : 0,
      totalLockedTiles: Number(s?.locked_count ?? 0),
      totalArtists: Number(s?.artist_count ?? 0),
      dailyLimit,
      theme,
      dailyPrompt,
      timelapseEnabled,
      activeCoords: locksRes.results.map((r) => ({ x: r.x, y: r.y })),
      recommendedFreeSpot: findRecommendedFreeSpot(occupiedSet),
      topTile: topEntry ? { x: topEntry.x, y: topEntry.y, totalReactions: topEntry.totalReactions } : null,
      hallOfFame,
    };
  }

  async getViewportTiles(bounds: TilesQueryBounds, now: Date = new Date()): Promise<TilesApiResponse> {
    const nowIso = now.toISOString();
    const [{ results }, reactionRows, commentRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT t.x, t.y, t.status, t.locked_by, t.lock_expires_at,
                  d.id AS drawing_id, d.artist_id,
                  CASE WHEN d.image_url LIKE 'data:%' THEN NULL ELSE d.image_url END AS image_url,
                  CASE WHEN d.image_url LIKE 'data:%' THEN (substr(d.image_url, max(1, length(d.image_url) - 36), 12) || length(d.image_url)) ELSE NULL END AS img_ver,
                  d.title, d.is_hidden, d.created_at AS drawing_created_at,
                  a.display_name AS artist_name
           FROM tiles t
           LEFT JOIN drawings d ON d.tile_x = t.x AND d.tile_y = t.y
           LEFT JOIN artists a ON a.id = d.artist_id
           WHERE t.x BETWEEN ? AND ? AND t.y BETWEEN ? AND ?`,
        )
        .bind(bounds.minX, bounds.maxX, bounds.minY, bounds.maxY)
        .all<TileQueryRow>(),
      this.db
        .prepare(
          `SELECT r.drawing_id, r.emoji, COUNT(*) AS cnt
           FROM reactions r JOIN drawings d ON d.id = r.drawing_id
           WHERE d.tile_x BETWEEN ? AND ? AND d.tile_y BETWEEN ? AND ?
           GROUP BY r.drawing_id, r.emoji`,
        )
        .bind(bounds.minX, bounds.maxX, bounds.minY, bounds.maxY)
        .all<{ drawing_id: string; emoji: ReactionEmoji; cnt: number }>()
        .catch(() => ({ results: [] as { drawing_id: string; emoji: ReactionEmoji; cnt: number }[] })),
      this.db
        .prepare(
          `SELECT c.drawing_id, COUNT(*) AS cnt
           FROM comments c JOIN drawings d ON d.id = c.drawing_id
           WHERE d.tile_x BETWEEN ? AND ? AND d.tile_y BETWEEN ? AND ?
           GROUP BY c.drawing_id`,
        )
        .bind(bounds.minX, bounds.maxX, bounds.minY, bounds.maxY)
        .all<{ drawing_id: string; cnt: number }>()
        .catch(() => ({ results: [] as { drawing_id: string; cnt: number }[] })),
    ]);

    const reactionMap = new Map<string, ReactionCounts>();
    for (const r of reactionRows.results) {
      const counts = reactionMap.get(r.drawing_id) ?? emptyReactions();
      if (isReactionEmoji(r.emoji)) counts[r.emoji] = Number(r.cnt);
      reactionMap.set(r.drawing_id, counts);
    }

    const commentCountMap = new Map<string, number>();
    for (const c of commentRows.results) {
      commentCountMap.set(c.drawing_id, Number(c.cnt));
    }

    const tiles: Tile[] = [];
    for (const row of results) {
      if (row.status === "filled" && row.drawing_id) {
        tiles.push({
          id: keyOf(row.x, row.y),
          x: row.x,
          y: row.y,
          status: "filled",
          drawingId: row.drawing_id,
          artistId: row.artist_id ?? "",
          imageUrl: resolveD1ImageUrl(row.x, row.y, row.drawing_id, row.image_url, row.img_ver, this.r2PublicUrl),
          artistName: row.artist_name ?? "অজানা শিল্পী",
          title: row.title ?? undefined,
          reactions: reactionMap.get(row.drawing_id) ?? emptyReactions(),
          commentCount: commentCountMap.get(row.drawing_id) ?? 0,
          isHidden: Number(row.is_hidden ?? 0) === 1,
          createdAt: row.drawing_created_at ?? nowIso,
        });
      } else if (row.status === "locked" && row.lock_expires_at && row.lock_expires_at > nowIso) {
        tiles.push({ id: keyOf(row.x, row.y), x: row.x, y: row.y, status: "locked", lockedBy: row.locked_by ?? undefined, lockExpiresAt: row.lock_expires_at });
      }
    }

    const stats = await this.getStats(now);
    return { bounds, tiles, stats, avatars: getEphemeralAvatars(now) };
  }

  async claimTile(artistId: string, x: number, y: number, clientKey: string, now: Date = new Date()): Promise<ClaimResponse> {
    await this.checkRateLimit(`claim:${artistId}:${clientKey}`, 20, 60 * 1000, now);
    const todayDhaka = getDhakaDateString(now);
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + LOCK_DURATION_SECONDS * 1000).toISOString();

    const [artist, dailyLimit] = await Promise.all([
      this.db
        .prepare("SELECT id, last_drew_date, daily_draw_count FROM artists WHERE id = ?")
        .bind(artistId)
        .first<{ id: string; last_drew_date: string | null; daily_draw_count: number }>(),
      this.getDailyLimit(),
    ]);
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");
    const usedToday = getTodayDrawCount(artist.last_drew_date, artist.daily_draw_count, todayDhaka);
    if (usedToday >= dailyLimit) {
      throw new ApiError(
        403,
        `আজকের ${dailyLimit}টি আঁকা হয়ে গেছে! কাল আবার আঁকতে পারবে।`,
        "DAILY_LIMIT_REACHED",
      );
    }

    const existing = await this.db
      .prepare("SELECT status, locked_by, lock_expires_at FROM tiles WHERE x = ? AND y = ?")
      .bind(x, y)
      .first<{ status: string; locked_by: string | null; lock_expires_at: string | null }>();
    if (existing?.status === "filled") throw new ApiError(409, "এই জায়গাটি ইতিমধ্যে আঁকা হয়ে গেছে!", "TILE_FILLED");
    if (existing?.status === "locked" && existing.lock_expires_at && existing.lock_expires_at > nowIso && existing.locked_by !== artistId) {
      throw new ApiError(409, "এই জায়গায় এখন কেউ আঁকছে… অন্য খালি জায়গায় ক্লিক করো!", "TILE_LOCKED");
    }

    const batchResults = await this.db.batch<{ locked_by: string; lock_expires_at: string }>([
      this.db.prepare("INSERT OR IGNORE INTO tiles (x, y, status) VALUES (?, ?, 'empty')").bind(x, y),
      this.db
        .prepare(
          `UPDATE tiles SET status = 'locked', locked_by = ?, lock_expires_at = ?
           WHERE x = ? AND y = ?
             AND (status = 'empty' OR (status = 'locked' AND (lock_expires_at <= ? OR locked_by = ?)))
             AND EXISTS (SELECT 1 FROM artists WHERE id = ? AND (last_drew_date IS NULL OR last_drew_date != ? OR daily_draw_count < ?))
           RETURNING locked_by, lock_expires_at`,
        )
        .bind(artistId, expiresAt, x, y, nowIso, artistId, artistId, todayDhaka, dailyLimit),
    ]);

    const lockedRow = batchResults[1]?.results?.[0];
    if (!lockedRow) {
      throw new ApiError(409, "এই জায়গায় এখন কেউ আঁকছে… অন্য খালি জায়গায় ক্লিক করো!", "TILE_LOCKED");
    }

    return {
      x,
      y,
      lockedBy: lockedRow.locked_by,
      lockExpiresAt: lockedRow.lock_expires_at,
      expiresInSeconds: LOCK_DURATION_SECONDS,
    };
  }

  async cancelTileLock(artistId: string, x: number, y: number): Promise<boolean> {
    const row = await this.db
      .prepare("UPDATE tiles SET status = 'empty', locked_by = NULL, lock_expires_at = NULL WHERE x = ? AND y = ? AND status = 'locked' AND locked_by = ? RETURNING x")
      .bind(x, y, artistId)
      .first<{ x: number }>();
    return Boolean(row);
  }

  async setLivePreview(artistId: string, x: number, y: number, _image: string, now: Date = new Date()): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT status, locked_by, lock_expires_at FROM tiles WHERE x = ? AND y = ?")
      .bind(x, y)
      .first<{ status: string; locked_by: string | null; lock_expires_at: string | null }>();
    return Boolean(row && row.status === "locked" && row.locked_by === artistId && row.lock_expires_at && row.lock_expires_at > now.toISOString());
  }

  async submitTile(
    artistId: string,
    x: number,
    y: number,
    pngBytes: Uint8Array,
    clientKey: string,
    now: Date = new Date(),
    title?: string,
  ): Promise<{ result: SubmitResponse; stats: WallStats }> {
    await this.checkRateLimit(`submit:${artistId}:${clientKey}`, 10, 60 * 1000, now);
    const { bytes: cleanPng } = validateAndSanitizePng(pngBytes);
    const todayDhaka = getDhakaDateString(now);
    const nowIso = now.toISOString();
    const cleanTitle = title?.replace(/\s+/g, " ").trim().slice(0, 60) || undefined;

    const [preArtist, tileRow, dailyLimit] = await Promise.all([
      this.db
        .prepare(
          `SELECT a.display_name, a.last_drew_date, a.daily_draw_count,
                  (SELECT COUNT(*) FROM drawings d WHERE d.artist_id = a.id) AS prior_drawings
           FROM artists a WHERE a.id = ?`,
        )
        .bind(artistId)
        .first<{ display_name: string; last_drew_date: string | null; daily_draw_count: number; prior_drawings: number }>(),
      this.db
        .prepare("SELECT status, locked_by, lock_expires_at FROM tiles WHERE x = ? AND y = ?")
        .bind(x, y)
        .first<{ status: string; locked_by: string | null; lock_expires_at: string | null }>(),
      this.getDailyLimit(),
    ]);

    if (!preArtist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");
    const usedToday = getTodayDrawCount(preArtist.last_drew_date, preArtist.daily_draw_count, todayDhaka);
    if (usedToday >= dailyLimit) {
      throw new ApiError(403, `আজকের ${dailyLimit}টি আঁকা হয়ে গেছে! কাল আবার আঁকতে পারবে।`, "DAILY_LIMIT_REACHED");
    }
    if (tileRow?.status === "filled") throw new ApiError(409, "এই টাইলটি ইতিমধ্যে আঁকা হয়ে গেছে।", "TILE_FILLED");
    if (!tileRow || tileRow.status !== "locked" || tileRow.locked_by !== artistId || !tileRow.lock_expires_at || tileRow.lock_expires_at <= nowIso) {
      throw new ApiError(409, "তোমার টাইলের লক শেষ হয়ে গেছে। আবার লক নিয়ে জমা দাও!", "LOCK_EXPIRED");
    }

    const r2Key = `${x}_${y}.png`;
    const drawingId = crypto.randomUUID();
    let storedImageUrl: string;
    let publicImageUrl: string;
    if (this.bucket) {
      await this.bucket.put(r2Key, cleanPng, {
        httpMetadata: { contentType: "image/png", cacheControl: "public, max-age=31536000, immutable" },
      });
      storedImageUrl = buildTileImageUrl(x, y, this.r2PublicUrl, drawingId.slice(0, 8));
      publicImageUrl = storedImageUrl;
    } else {
      // Persist PNG inline in D1 when R2 is not enabled, and serve via /api/images/ so JSON payloads stay tiny
      storedImageUrl = encodeBase64Png(cleanPng);
      publicImageUrl = buildTileImageUrl(x, y, this.r2PublicUrl, imgVersionFromBase64(storedImageUrl));
    }

    try {
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO drawings (id, tile_x, tile_y, artist_id, image_url, title, is_hidden, created_at)
             VALUES (?, ?, ?, (
               SELECT t.locked_by FROM tiles t JOIN artists a ON a.id = t.locked_by
               WHERE t.x = ? AND t.y = ? AND t.status = 'locked' AND t.locked_by = ? AND t.lock_expires_at > ?
                 AND (a.last_drew_date IS NULL OR a.last_drew_date != ? OR a.daily_draw_count < ?)
             ), ?, ?, 0, ?)`,
          )
          .bind(drawingId, x, y, x, y, artistId, nowIso, todayDhaka, dailyLimit, storedImageUrl, cleanTitle ?? null, nowIso),
        this.db.prepare("UPDATE tiles SET status = 'filled', locked_by = NULL, lock_expires_at = NULL WHERE x = ? AND y = ?").bind(x, y),
        this.db
          .prepare("UPDATE artists SET last_drew_date = ?, daily_draw_count = CASE WHEN last_drew_date = ? THEN daily_draw_count + 1 ELSE 1 END WHERE id = ?")
          .bind(todayDhaka, todayDhaka, artistId),
      ]);
    } catch {
      if (this.bucket) await this.bucket.delete(r2Key).catch(() => undefined);
      throw new ApiError(409, "টাইল জমা দেওয়া যায়নি — লক শেষ বা আজকের সীমা পূর্ণ হয়েছে।", "SUBMIT_CONFLICT");
    }

    const tile: FilledTile = {
      id: keyOf(x, y),
      x,
      y,
      status: "filled",
      drawingId,
      artistId,
      imageUrl: publicImageUrl,
      artistName: preArtist.display_name,
      title: cleanTitle,
      reactions: emptyReactions(),
      commentCount: 0,
      isHidden: false,
      createdAt: nowIso,
      isNew: true,
    };

    return {
      result: {
        tile,
        lastDrewDate: todayDhaka,
        dailyDrawCount: usedToday + 1,
        dailyLimit,
        isFirstDrawing: Number(preArtist.prior_drawings) === 0,
      },
      stats: await this.getStats(now),
    };
  }

  async editTile(
    artistId: string,
    drawingId: string,
    pngBytes: Uint8Array,
    clientKey: string,
    now: Date = new Date(),
    title?: string,
    expectedImageUrl?: string,
  ): Promise<{ tile: FilledTile; stats: WallStats }> {
    await this.checkRateLimit(`edit:${artistId}:${clientKey}`, 15, 60 * 1000, now);
    const { bytes: cleanPng } = validateAndSanitizePng(pngBytes);
    const cleanTitle = title?.replace(/\s+/g, " ").trim().slice(0, 60) || undefined;

    const row = await this.db
      .prepare(
        `SELECT d.id, d.tile_x, d.tile_y, d.artist_id, d.image_url, d.is_hidden, d.created_at,
                COALESCE(a.display_name, 'অজানা শিল্পী') AS artist_name
         FROM drawings d LEFT JOIN artists a ON a.id = d.artist_id
         WHERE d.id = ?`,
      )
      .bind(drawingId)
      .first<{
        id: string;
        tile_x: number;
        tile_y: number;
        artist_id: string;
        image_url: string;
        is_hidden: number;
        created_at: string;
        artist_name: string;
      }>();

    if (!row) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    if (row.artist_id !== artistId) {
      throw new ApiError(403, "শুধু নিজের আঁকা ছবিই এডিট করতে পারবে।", "FORBIDDEN");
    }
    if (Number(row.is_hidden) === 1) {
      throw new ApiError(403, "রিপোর্টে লুকানো ছবি এডিট করা যাবে না।", "DRAWING_HIDDEN");
    }
    if (expectedImageUrl) {
      const currentImgVer = row.image_url.startsWith("data:") ? imgVersionFromBase64(row.image_url) : undefined;
      const currentResolved = resolveD1ImageUrl(row.tile_x, row.tile_y, row.id, row.image_url, currentImgVer, this.r2PublicUrl);
      if (expectedImageUrl !== currentResolved && expectedImageUrl !== row.image_url) {
        throw new ApiError(
          409,
          "অন্য ট্যাব বা ডিভাইস থেকে ছবিটি ইতিমধ্যে আপডেট হয়েছে! নতুন ছবি দেখে আবার এডিট করো।",
          "EDIT_CONFLICT",
        );
      }
    }

    const r2Key = `${row.tile_x}_${row.tile_y}.png`;
    let storedImageUrl: string;
    let publicImageUrl: string;
    if (this.bucket) {
      await this.bucket.put(r2Key, cleanPng, {
        httpMetadata: { contentType: "image/png", cacheControl: "public, max-age=31536000, immutable" },
      });
      storedImageUrl = buildTileImageUrl(row.tile_x, row.tile_y, this.r2PublicUrl, crypto.randomUUID().slice(0, 8));
      publicImageUrl = storedImageUrl;
    } else {
      storedImageUrl = encodeBase64Png(cleanPng);
      publicImageUrl = buildTileImageUrl(row.tile_x, row.tile_y, this.r2PublicUrl, imgVersionFromBase64(storedImageUrl));
    }

    await this.db
      .prepare("UPDATE drawings SET image_url = ?, title = ? WHERE id = ?")
      .bind(storedImageUrl, cleanTitle ?? null, row.id)
      .run();

    const [reactionRows, commentCountRow] = await Promise.all([
      this.db
        .prepare("SELECT emoji, COUNT(*) AS cnt FROM reactions WHERE drawing_id = ? GROUP BY emoji")
        .bind(row.id)
        .all<{ emoji: string; cnt: number }>(),
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM comments WHERE drawing_id = ?")
        .bind(row.id)
        .first<{ cnt: number }>()
        .catch(() => ({ cnt: 0 })),
    ]);

    const reactions = emptyReactions();
    for (const r of reactionRows.results) {
      if (isReactionEmoji(r.emoji)) reactions[r.emoji] = Number(r.cnt);
    }

    const tile: FilledTile = {
      id: keyOf(row.tile_x, row.tile_y),
      x: row.tile_x,
      y: row.tile_y,
      status: "filled",
      drawingId: row.id,
      artistId: row.artist_id,
      imageUrl: publicImageUrl,
      artistName: row.artist_name,
      title: cleanTitle,
      reactions,
      commentCount: Number(commentCountRow?.cnt ?? 0),
      isHidden: false,
      createdAt: row.created_at,
    };

    return { tile, stats: await this.getStats(now) };
  }

  async toggleReaction(
    artistId: string,
    drawingId: string,
    emoji: ReactionEmoji,
    clientKey: string,
    now: Date = new Date(),
  ): Promise<{ x: number; y: number; drawingId: string; reactions: ReactionCounts; mine: ReactionEmoji | null; stats: WallStats }> {
    await this.checkRateLimit(`react:${artistId}:${clientKey}`, 30, 60 * 1000, now);
    const drawing = await this.db
      .prepare("SELECT id, tile_x, tile_y FROM drawings WHERE id = ? AND is_hidden = 0")
      .bind(drawingId)
      .first<{ id: string; tile_x: number; tile_y: number }>();
    if (!drawing) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");

    const existing = await this.db
      .prepare("SELECT emoji FROM reactions WHERE drawing_id = ? AND artist_id = ?")
      .bind(drawingId, artistId)
      .first<{ emoji: string }>();

    let mine: ReactionEmoji | null = emoji;
    if (existing?.emoji === emoji) {
      await this.db.prepare("DELETE FROM reactions WHERE drawing_id = ? AND artist_id = ?").bind(drawingId, artistId).run();
      mine = null;
    } else {
      await this.db
        .prepare(
          "INSERT INTO reactions (drawing_id, artist_id, emoji, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(drawing_id, artist_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at",
        )
        .bind(drawingId, artistId, emoji, now.toISOString())
        .run();
    }

    const countsRes = await this.db
      .prepare("SELECT emoji, COUNT(*) AS cnt FROM reactions WHERE drawing_id = ? GROUP BY emoji")
      .bind(drawingId)
      .all<{ emoji: string; cnt: number }>();
    const reactions = emptyReactions();
    for (const r of countsRes.results) {
      if (isReactionEmoji(r.emoji)) reactions[r.emoji] = Number(r.cnt);
    }
    return { x: drawing.tile_x, y: drawing.tile_y, drawingId, reactions, mine, stats: await this.getStats(now) };
  }

  async getComments(drawingId: string): Promise<DrawingComment[]> {
    await this.ensureCommentsTable();
    const res = await this.db
      .prepare(
        `SELECT c.id, c.drawing_id, c.artist_id, c.body, c.created_at,
                COALESCE(a.display_name, 'অজানা শিল্পী') AS artist_name
         FROM comments c LEFT JOIN artists a ON a.id = c.artist_id
         WHERE c.drawing_id = ?
         ORDER BY c.created_at ASC
         LIMIT 80`,
      )
      .bind(drawingId)
      .all<{ id: string; drawing_id: string; artist_id: string; body: string; created_at: string; artist_name: string }>();

    return res.results.map((r) => ({
      id: r.id,
      drawingId: r.drawing_id,
      artistId: r.artist_id,
      artistName: r.artist_name,
      body: r.body,
      createdAt: r.created_at,
    }));
  }

  async createComment(
    artistId: string,
    drawingId: string,
    rawBody: string,
    clientKey: string,
    now: Date = new Date(),
  ): Promise<{ x: number; y: number; drawingId: string; comment: DrawingComment; commentCount: number }> {
    await this.checkRateLimit(`comment:${artistId}:${clientKey}`, 15, 60 * 1000, now);
    const cleanBody = rawBody.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_LENGTH);
    if (!cleanBody) throw new ApiError(400, "আগে মন্তব্য লেখো!", "EMPTY_COMMENT");

    await this.ensureCommentsTable();
    const [drawing, artist] = await Promise.all([
      this.db
        .prepare("SELECT id, tile_x, tile_y FROM drawings WHERE id = ? AND is_hidden = 0")
        .bind(drawingId)
        .first<{ id: string; tile_x: number; tile_y: number }>(),
      this.db
        .prepare("SELECT display_name FROM artists WHERE id = ?")
        .bind(artistId)
        .first<{ display_name: string }>(),
    ]);
    if (!drawing) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");

    const id = crypto.randomUUID();
    const createdAt = now.toISOString();
    await this.db
      .prepare("INSERT INTO comments (id, drawing_id, artist_id, body, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, drawingId, artistId, cleanBody, createdAt)
      .run();

    const cntRow = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM comments WHERE drawing_id = ?")
      .bind(drawingId)
      .first<{ cnt: number }>();

    return {
      x: drawing.tile_x,
      y: drawing.tile_y,
      drawingId,
      comment: {
        id,
        drawingId,
        artistId,
        artistName: artist.display_name,
        body: cleanBody,
        createdAt,
      },
      commentCount: Number(cntRow?.cnt ?? 1),
    };
  }

  async updateComment(
    artistId: string,
    commentId: string,
    rawBody: string,
  ): Promise<{ drawingId: string; comment: DrawingComment } | null> {
    const cleanBody = rawBody.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_LENGTH);
    if (!cleanBody) throw new ApiError(400, "আগে মন্তব্য লেখো!", "EMPTY_COMMENT");

    await this.ensureCommentsTable();
    const row = await this.db
      .prepare(
        `SELECT c.id, c.drawing_id, c.artist_id, c.created_at,
                COALESCE(a.display_name, 'অজানা শিল্পী') AS artist_name
         FROM comments c LEFT JOIN artists a ON a.id = c.artist_id
         WHERE c.id = ?`,
      )
      .bind(commentId)
      .first<{ id: string; drawing_id: string; artist_id: string; created_at: string; artist_name: string }>();

    if (!row) return null;
    if (row.artist_id !== artistId) {
      throw new ApiError(403, "শুধু নিজের মন্তব্যই এডিট করতে পারবে।", "FORBIDDEN");
    }

    await this.db.prepare("UPDATE comments SET body = ? WHERE id = ?").bind(cleanBody, commentId).run();

    return {
      drawingId: row.drawing_id,
      comment: {
        id: row.id,
        drawingId: row.drawing_id,
        artistId: row.artist_id,
        artistName: row.artist_name,
        body: cleanBody,
        createdAt: row.created_at,
      },
    };
  }

  async deleteComment(
    artistId: string,
    commentId: string,
  ): Promise<{ x: number; y: number; drawingId: string; commentId: string; commentCount: number } | null> {
    await this.ensureCommentsTable();
    const row = await this.db
      .prepare(
        `SELECT c.id, c.drawing_id, c.artist_id, d.tile_x, d.tile_y
         FROM comments c JOIN drawings d ON d.id = c.drawing_id
         WHERE c.id = ?`,
      )
      .bind(commentId)
      .first<{ id: string; drawing_id: string; artist_id: string; tile_x: number; tile_y: number }>();

    if (!row) return null;
    if (row.artist_id !== artistId) {
      throw new ApiError(403, "শুধু নিজের মন্তব্যই মুছতে পারবে।", "FORBIDDEN");
    }

    await this.db.prepare("DELETE FROM comments WHERE id = ?").bind(commentId).run();
    const cntRow = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM comments WHERE drawing_id = ?")
      .bind(row.drawing_id)
      .first<{ cnt: number }>();

    return {
      x: row.tile_x,
      y: row.tile_y,
      drawingId: row.drawing_id,
      commentId,
      commentCount: Number(cntRow?.cnt ?? 0),
    };
  }

  async createReport(artistId: string, drawingId: string, reason: string, clientKey: string, now: Date = new Date()): Promise<{ hidden: boolean; x: number; y: number }> {
    await this.checkRateLimit(`report:${artistId}:${clientKey}`, 15, 10 * 60 * 1000, now);
    const cleanReason = reason.trim().slice(0, 300);
    if (!cleanReason) throw new ApiError(400, "রিপোর্টের কারণ উল্লেখ করো।", "INVALID_REASON");

    const drawing = await this.db.prepare("SELECT id, tile_x, tile_y, is_hidden FROM drawings WHERE id = ?").bind(drawingId).first<{ id: string; tile_x: number; tile_y: number; is_hidden: number }>();
    if (!drawing) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");

    await this.db
      .prepare("INSERT OR IGNORE INTO reports (id, drawing_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), drawingId, artistId, cleanReason, now.toISOString())
      .run();

    const cntRow = await this.db.prepare("SELECT COUNT(*) AS cnt FROM reports WHERE drawing_id = ?").bind(drawingId).first<{ cnt: number }>();
    let hidden = Number(drawing.is_hidden) === 1;
    if (!hidden && Number(cntRow?.cnt ?? 0) >= REPORT_HIDE_THRESHOLD) {
      await this.db.prepare("UPDATE drawings SET is_hidden = 1 WHERE id = ?").bind(drawingId).run();
      hidden = true;
    }
    return { hidden, x: drawing.tile_x, y: drawing.tile_y };
  }

  async getTimelapse(): Promise<TimelapseResponse> {
    const [timelapseEnabled, theme] = await Promise.all([this.getTimelapseEnabled(), this.getTheme()]);
    if (!timelapseEnabled) {
      return { days: [], totalDrawings: 0, totalArtists: 0, theme, timelapseEnabled: false };
    }
    const { results } = await this.db
      .prepare(
        `SELECT d.id, d.tile_x, d.tile_y, d.artist_id,
                CASE WHEN d.image_url LIKE 'data:%' THEN NULL ELSE d.image_url END AS image_url,
                CASE WHEN d.image_url LIKE 'data:%' THEN (substr(d.image_url, max(1, length(d.image_url) - 36), 12) || length(d.image_url)) ELSE NULL END AS img_ver,
                d.created_at,
                COALESCE(a.display_name, 'অজানা শিল্পী') AS display_name
         FROM drawings d LEFT JOIN artists a ON a.id = d.artist_id
         WHERE d.is_hidden = 0 ORDER BY d.created_at ASC, d.tile_x ASC, d.tile_y ASC`,
      )
      .all<{ id: string; tile_x: number; tile_y: number; artist_id: string; image_url: string | null; img_ver: string | null; created_at: string; display_name: string }>();

    return {
      ...groupTimelapseItems(
        results.map((r) => ({
          id: r.id,
          x: r.tile_x,
          y: r.tile_y,
          artistId: r.artist_id,
          artistName: r.display_name,
          imageUrl: resolveD1ImageUrl(r.tile_x, r.tile_y, r.id, r.image_url, r.img_ver, this.r2PublicUrl),
          createdAt: r.created_at,
          dhakaDate: getDhakaDateString(new Date(r.created_at)),
        })),
      ),
      theme,
      timelapseEnabled: true,
    };
  }

  async getTileImage(key: string): Promise<Uint8Array | null> {
    if (this.bucket) {
      const obj = await this.bucket.get(key);
      if (obj) return new Uint8Array(await obj.arrayBuffer());
    }
    const match = /^(-?\d+)_(-?\d+)\.png$/.exec(key);
    if (!match) return null;
    const row = await this.db
      .prepare("SELECT image_url FROM drawings WHERE tile_x = ? AND tile_y = ? AND is_hidden = 0 LIMIT 1")
      .bind(Number(match[1]), Number(match[2]))
      .first<{ image_url: string }>();
    if (!row?.image_url?.startsWith("data:image/png;base64,")) return null;
    return decodeBase64Png(row.image_url);
  }

  async checkAdminRateLimit(clientKey: string, now: Date = new Date()): Promise<void> {
    await this.checkRateLimit(`admin:${clientKey}`, 12, 15 * 60 * 1000, now);
  }

  async getAdminOverview(now: Date = new Date()): Promise<AdminOverviewResponse> {
    const todayDhaka = getDhakaDateString(now);
    const nowIso = now.toISOString();

    const [drawingsRes, reportsRes, locksRes, countsRow] = await Promise.all([
      this.db
        .prepare(
          `SELECT d.id, d.tile_x, d.tile_y, d.artist_id,
                  CASE WHEN d.is_hidden = 1 OR d.image_url NOT LIKE 'data:%' THEN d.image_url ELSE NULL END AS image_url,
                  CASE WHEN d.image_url LIKE 'data:%' THEN (substr(d.image_url, max(1, length(d.image_url) - 36), 12) || length(d.image_url)) ELSE NULL END AS img_ver,
                  d.is_hidden, d.created_at,
                  COALESCE(a.display_name, 'অজানা শিল্পী') AS artist_name
           FROM drawings d LEFT JOIN artists a ON a.id = d.artist_id
           ORDER BY d.created_at DESC LIMIT 500`,
        )
        .all<{ id: string; tile_x: number; tile_y: number; artist_id: string; image_url: string | null; img_ver: string | null; is_hidden: number; created_at: string; artist_name: string }>(),
      this.db.prepare("SELECT id, drawing_id, reporter_id, reason, created_at FROM reports ORDER BY created_at DESC LIMIT 500").all<{ id: string; drawing_id: string; reporter_id: string; reason: string; created_at: string }>(),
      this.db
        .prepare(
          `SELECT t.x, t.y, t.locked_by, t.lock_expires_at, a.display_name AS artist_name
           FROM tiles t LEFT JOIN artists a ON a.id = t.locked_by
           WHERE t.status = 'locked' AND t.lock_expires_at > ?
           ORDER BY t.lock_expires_at ASC LIMIT 100`,
        )
        .bind(nowIso)
        .all<{ x: number; y: number; locked_by: string; lock_expires_at: string; artist_name: string | null }>(),
      this.db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM drawings) AS total_drawings,
            (SELECT COUNT(*) FROM drawings WHERE is_hidden = 1) AS hidden_drawings,
            (SELECT COUNT(*) FROM artists) AS total_artists,
            COALESCE((SELECT SUM(daily_draw_count) FROM artists WHERE last_drew_date = ?), 0) AS today_drawings,
            (SELECT COUNT(*) FROM reports) AS total_reports`,
        )
        .bind(todayDhaka)
        .first<{ total_drawings: number; hidden_drawings: number; total_artists: number; today_drawings: number; total_reports: number }>(),
    ]);

    const reportsByDrawing = new Map<string, AdminReportEntry[]>();
    for (const r of reportsRes.results) {
      const list = reportsByDrawing.get(r.drawing_id) ?? [];
      list.push({ id: r.id, reason: r.reason, reporterId: r.reporter_id, createdAt: r.created_at });
      reportsByDrawing.set(r.drawing_id, list);
    }

    const drawings: AdminDrawingRow[] = drawingsRes.results
      .map((d) => {
        const rep = reportsByDrawing.get(d.id) ?? [];
        return {
          id: d.id,
          x: d.tile_x,
          y: d.tile_y,
          artistId: d.artist_id,
          artistName: d.artist_name,
          imageUrl:
            Number(d.is_hidden) === 1 && d.image_url
              ? d.image_url
              : resolveD1ImageUrl(d.tile_x, d.tile_y, d.id, d.image_url, d.img_ver, this.r2PublicUrl),
          isHidden: Number(d.is_hidden) === 1,
          createdAt: d.created_at,
          reportCount: rep.length,
          reports: rep,
        };
      })
      .sort((a, b) => b.reportCount - a.reportCount || b.createdAt.localeCompare(a.createdAt));

    const activeLocks: AdminLockRow[] = locksRes.results.map((l) => ({
      x: l.x,
      y: l.y,
      lockedBy: l.locked_by,
      artistName: l.artist_name ?? "অজানা শিল্পী",
      lockExpiresAt: l.lock_expires_at,
    }));

    return {
      theme: await this.getTheme(),
      dailyPrompt: await this.getDailyPrompt(),
      dailyLimit: await this.getDailyLimit(),
      timelapseEnabled: await this.getTimelapseEnabled(),
      stats: {
        totalDrawings: Number(countsRow?.total_drawings ?? 0),
        hiddenDrawings: Number(countsRow?.hidden_drawings ?? 0),
        totalArtists: Number(countsRow?.total_artists ?? 0),
        todayDrawings: Number(countsRow?.today_drawings ?? 0),
        activeLocks: activeLocks.length,
        totalReports: Number(countsRow?.total_reports ?? 0),
        todayDhaka,
      },
      drawings,
      activeLocks,
    };
  }

  async adminModerate(
    action: AdminAction,
    params: { drawingId?: string; x?: number; y?: number; theme?: WallTheme; prompt?: string | null; dailyLimit?: number; enabled?: boolean },
  ): Promise<AdminModerationOutcome> {
    if (action === "set_timelapse") {
      const enabled = params.enabled !== false;
      await this.db
        .prepare(
          "INSERT INTO wall_settings (key, value, updated_at) VALUES ('timelapse_enabled', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(enabled ? "1" : "0", new Date().toISOString())
        .run();
      return { ok: true, action, timelapseEnabled: enabled };
    }

    if (action === "set_limit") {
      const parsedLimit = parseDailyLimitSetting(params.dailyLimit);
      if (parsedLimit === null) {
        throw new ApiError(400, `দৈনিক সীমা ${MIN_DAILY_DRAWINGS} থেকে ${MAX_DAILY_DRAWINGS_CAP}-এর মধ্যে পূর্ণসংখ্যা হতে হবে।`, "INVALID_DAILY_LIMIT");
      }
      await this.db
        .prepare(
          "INSERT INTO wall_settings (key, value, updated_at) VALUES ('daily_limit', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(String(parsedLimit), new Date().toISOString())
        .run();
      return { ok: true, action, dailyLimit: parsedLimit };
    }

    if (action === "set_prompt") {
      const cleanPrompt = typeof params.prompt === "string" ? params.prompt.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      if (!cleanPrompt) {
        await this.db.prepare("DELETE FROM wall_settings WHERE key = 'daily_prompt'").run();
        return { ok: true, action, prompt: null };
      }
      await this.db
        .prepare(
          "INSERT INTO wall_settings (key, value, updated_at) VALUES ('daily_prompt', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(cleanPrompt, new Date().toISOString())
        .run();
      return { ok: true, action, prompt: cleanPrompt };
    }

    if (action === "set_theme") {
      if (!isWallTheme(params.theme)) throw new ApiError(400, "সঠিক দেয়াল থিম দাও।", "INVALID_THEME");
      await this.db
        .prepare(
          "INSERT INTO wall_settings (key, value, updated_at) VALUES ('wall_theme', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(params.theme, new Date().toISOString())
        .run();
      return { ok: true, action, theme: params.theme };
    }

    if (action === "reset_all_limits") {
      await this.db.prepare("UPDATE artists SET last_drew_date = NULL, daily_draw_count = 0").run();
      return { ok: true, action };
    }

    if (action === "clear_wall") {
      await this.ensureCommentsTable();
      const existingDrawings = await this.db
        .prepare("SELECT tile_x, tile_y FROM drawings")
        .all<{ tile_x: number; tile_y: number }>()
        .catch(() => ({ results: [] as { tile_x: number; tile_y: number }[] }));
      await this.db.batch([
        this.db.prepare("DELETE FROM reports"),
        this.db.prepare("DELETE FROM reactions"),
        this.db.prepare("DELETE FROM comments"),
        this.db.prepare("DELETE FROM drawings"),
        this.db.prepare("DELETE FROM tiles"),
        this.db.prepare("UPDATE artists SET last_drew_date = NULL, daily_draw_count = 0"),
      ]);
      if (this.bucket && existingDrawings.results.length > 0) {
        await Promise.all(
          existingDrawings.results.map((d) =>
            this.bucket!.delete(`${d.tile_x}_${d.tile_y}.png`).catch(() => undefined),
          ),
        );
      }
      return { ok: true, action };
    }

    if (action === "unlock") {
      if (params.x === undefined || params.y === undefined) {
        throw new ApiError(400, "x এবং y প্রয়োজন।", "INVALID_COORD");
      }
      await this.db
        .prepare("UPDATE tiles SET status = 'empty', locked_by = NULL, lock_expires_at = NULL WHERE x = ? AND y = ? AND status = 'locked'")
        .bind(params.x, params.y)
        .run();
      return { ok: true, action, x: params.x, y: params.y };
    }

    if (!params.drawingId) {
      throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
    }

    const row = await this.db
      .prepare(
        `SELECT d.id, d.tile_x, d.tile_y, d.artist_id, d.image_url, d.title, d.created_at,
                COALESCE(a.display_name, 'অজানা শিল্পী') AS display_name
         FROM drawings d LEFT JOIN artists a ON a.id = d.artist_id WHERE d.id = ?`,
      )
      .bind(params.drawingId)
      .first<{ id: string; tile_x: number; tile_y: number; artist_id: string; image_url: string; title: string | null; created_at: string; display_name: string }>();

    if (!row) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");

    if (action === "hide") {
      await this.db.prepare("UPDATE drawings SET is_hidden = 1 WHERE id = ?").bind(row.id).run();
      return { ok: true, action, x: row.tile_x, y: row.tile_y, drawingId: row.id };
    }

    if (action === "unhide") {
      await this.db.batch([
        this.db.prepare("UPDATE drawings SET is_hidden = 0 WHERE id = ?").bind(row.id),
        this.db.prepare("DELETE FROM reports WHERE drawing_id = ?").bind(row.id),
      ]);
      const imgVer = row.image_url.startsWith("data:") ? imgVersionFromBase64(row.image_url) : undefined;
      const [reactionRows, commentRow] = await Promise.all([
        this.db
          .prepare("SELECT emoji, COUNT(*) AS cnt FROM reactions WHERE drawing_id = ? GROUP BY emoji")
          .bind(row.id)
          .all<{ emoji: string; cnt: number }>(),
        this.db
          .prepare("SELECT COUNT(*) AS cnt FROM comments WHERE drawing_id = ?")
          .bind(row.id)
          .first<{ cnt: number }>()
          .catch(() => ({ cnt: 0 })),
      ]);
      const reactions = emptyReactions();
      for (const r of reactionRows.results) {
        if (isReactionEmoji(r.emoji)) reactions[r.emoji] = Number(r.cnt);
      }
      const tile: FilledTile = {
        id: keyOf(row.tile_x, row.tile_y),
        x: row.tile_x,
        y: row.tile_y,
        status: "filled",
        drawingId: row.id,
        artistId: row.artist_id,
        imageUrl: resolveD1ImageUrl(row.tile_x, row.tile_y, row.id, row.image_url, imgVer, this.r2PublicUrl),
        artistName: row.display_name,
        title: row.title ?? undefined,
        reactions,
        commentCount: Number(commentRow?.cnt ?? 0),
        isHidden: false,
        createdAt: row.created_at,
      };
      return { ok: true, action, x: row.tile_x, y: row.tile_y, drawingId: row.id, tile };
    }

    if (action === "dismiss_reports") {
      await this.db.prepare("DELETE FROM reports WHERE drawing_id = ?").bind(row.id).run();
      return { ok: true, action, x: row.tile_x, y: row.tile_y, drawingId: row.id };
    }

    await this.ensureCommentsTable();
    await this.db.batch([
      this.db.prepare("DELETE FROM reports WHERE drawing_id = ?").bind(row.id),
      this.db.prepare("DELETE FROM reactions WHERE drawing_id = ?").bind(row.id),
      this.db.prepare("DELETE FROM comments WHERE drawing_id = ?").bind(row.id),
      this.db.prepare("DELETE FROM drawings WHERE id = ?").bind(row.id),
      this.db.prepare("DELETE FROM tiles WHERE x = ? AND y = ?").bind(row.tile_x, row.tile_y),
    ]);
    if (this.bucket) {
      await this.bucket.delete(`${row.tile_x}_${row.tile_y}.png`).catch(() => undefined);
    }
    return { ok: true, action, x: row.tile_x, y: row.tile_y, drawingId: row.id, stats: await this.getStats(new Date()) };
  }
}

// --- In-memory store (local `next dev` & Vitest) ---

interface MemArtist {
  id: string;
  displayName: string;
  recoveryCodeHash: string;
  tokenHash: string;
  lastDrewDate: string | null;
  dailyDrawCount: number;
  drawingCount: number;
}

interface MemTile {
  x: number;
  y: number;
  status: "locked" | "filled";
  lockedBy?: string;
  lockExpiresAt?: string;
  previewImage?: string;
  drawing?: { id: string; artistId: string; artistName: string; imageUrl: string; title?: string; isHidden: boolean; createdAt: string };
}

export class MemoryWallStore implements WallStore {
  private artists = new Map<string, MemArtist>();
  private byToken = new Map<string, string>();
  private byCode = new Map<string, string>();
  private tiles = new Map<string, MemTile>();
  private drawingsById = new Map<string, { x: number; y: number }>();
  private reports = new Map<string, AdminReportEntry[]>();
  private reactions = new Map<string, Map<string, ReactionEmoji>>();
  private comments = new Map<string, DrawingComment[]>();
  private images = new Map<string, Uint8Array>();
  private rates = new Map<string, { count: number; windowStart: number }>();
  private wallTheme: WallTheme = DEFAULT_WALL_THEME;
  private dailyPrompt: string | null = null;
  private dailyLimit: number = MAX_DAILY_DRAWINGS;
  private timelapseEnabled: boolean = true;

  private checkRateLimit(key: string, limit: number, windowMs: number, now: Date) {
    const nowMs = now.getTime();
    const cur = this.rates.get(key);
    if (!cur || nowMs - cur.windowStart >= windowMs) {
      this.rates.set(key, { count: 1, windowStart: nowMs });
      return;
    }
    if (cur.count >= limit) throw new ApiError(429, "অনেক বেশি চেষ্টা হয়েছে, একটু পরে আবার চেষ্টা করো।", "RATE_LIMITED");
    cur.count += 1;
  }

  async createArtist(displayName?: string): Promise<ArtistIdentity> {
    const id = crypto.randomUUID();
    const token = generateSecretToken();
    const recoveryCode = generateRecoveryCode();
    const [tokenHash, recoveryCodeHash] = await Promise.all([sha256Hex(token), sha256Hex(recoveryCode)]);
    const cleanName = displayName?.trim().slice(0, 40) || generateDefaultDisplayName();

    this.artists.set(id, { id, displayName: cleanName, recoveryCodeHash, tokenHash, lastDrewDate: null, dailyDrawCount: 0, drawingCount: 0 });
    this.byToken.set(tokenHash, id);
    this.byCode.set(recoveryCodeHash, id);
    return {
      id,
      displayName: cleanName,
      token,
      recoveryCode,
      lastDrewDate: null,
      dailyDrawCount: 0,
      dailyLimit: this.dailyLimit,
      hasDrawnBefore: false,
    };
  }

  async restoreArtist(rawCode: string, clientKey: string, now: Date = new Date()): Promise<ArtistIdentity> {
    this.checkRateLimit(`restore:${clientKey}`, 5, 15 * 60 * 1000, now);
    const normalized = normalizeRecoveryCode(rawCode);
    if (!normalized) throw new ApiError(400, "সঠিক রিকভারি কোড দাও (যেমন: DEYAL-XXXX-XXXX)।", "INVALID_CODE_FORMAT");
    const artistId = this.byCode.get(await sha256Hex(normalized));
    if (!artistId) throw new ApiError(404, "এই রিকভারি কোডে কোনো শিল্পী পাওয়া যায়নি।", "CODE_NOT_FOUND");
    const artist = this.artists.get(artistId)!;
    this.byToken.delete(artist.tokenHash);
    const newToken = generateSecretToken();
    artist.tokenHash = await sha256Hex(newToken);
    this.byToken.set(artist.tokenHash, artist.id);
    const todayDhaka = getDhakaDateString(now);
    return {
      id: artist.id,
      displayName: artist.displayName,
      token: newToken,
      recoveryCode: normalized,
      lastDrewDate: artist.lastDrewDate,
      dailyDrawCount: getTodayDrawCount(artist.lastDrewDate, artist.dailyDrawCount, todayDhaka),
      dailyLimit: this.dailyLimit,
      hasDrawnBefore: artist.drawingCount > 0,
    };
  }

  async getArtistByToken(token: string): Promise<ArtistIdentity | null> {
    if (!token || token.length < 16) return null;
    const id = this.byToken.get(await sha256Hex(token));
    const artist = id ? this.artists.get(id) : undefined;
    if (!artist) return null;
    const todayDhaka = getDhakaDateString();
    return {
      id: artist.id,
      displayName: artist.displayName,
      token,
      lastDrewDate: artist.lastDrewDate,
      dailyDrawCount: getTodayDrawCount(artist.lastDrewDate, artist.dailyDrawCount, todayDhaka),
      dailyLimit: this.dailyLimit,
      hasDrawnBefore: artist.drawingCount > 0,
    };
  }

  async updateDisplayName(artistId: string, rawName: string): Promise<string> {
    const artist = this.artists.get(artistId);
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");
    const clean = normalizeDisplayName(rawName);
    artist.displayName = clean;
    for (const rec of this.tiles.values()) {
      if (rec.status === "filled" && rec.drawing && rec.drawing.artistId === artistId) {
        rec.drawing.artistName = clean;
      }
    }
    return clean;
  }

  private getDrawingReactions(drawingId: string): ReactionCounts {
    const counts = emptyReactions();
    const map = this.reactions.get(drawingId);
    if (!map) return counts;
    for (const emoji of map.values()) counts[emoji] += 1;
    return counts;
  }

  private computeStats(nowIso: string): WallStats {
    let totalFilledTiles = 0;
    let totalLockedTiles = 0;
    const artistSet = new Set<string>();
    const occupiedSet = new Set<string>();
    const activeCoords: { x: number; y: number }[] = [];
    const hallCandidates: HallOfFameEntry[] = [];

    for (const rec of this.tiles.values()) {
      if (rec.status === "filled" && rec.drawing) {
        occupiedSet.add(keyOf(rec.x, rec.y));
        totalFilledTiles++;
        artistSet.add(rec.drawing.artistId);
        if (!rec.drawing.isHidden) {
          const reactions = this.getDrawingReactions(rec.drawing.id);
          const cnt = reactions.love + reactions.fire + reactions.haha;
          if (cnt > 0) {
            hallCandidates.push({
              id: rec.drawing.id,
              x: rec.x,
              y: rec.y,
              imageUrl: rec.drawing.imageUrl,
              artistName: rec.drawing.artistName,
              caption: rec.drawing.title ?? null,
              totalReactions: cnt,
              reactions,
              createdAt: rec.drawing.createdAt,
            });
          }
        }
      } else if (rec.status === "locked" && rec.lockExpiresAt && rec.lockExpiresAt > nowIso) {
        occupiedSet.add(keyOf(rec.x, rec.y));
        totalLockedTiles++;
        if (activeCoords.length < 10) activeCoords.push({ x: rec.x, y: rec.y });
      }
    }
    hallCandidates.sort((a, b) => b.totalReactions - a.totalReactions || b.createdAt.localeCompare(a.createdAt));
    const hallOfFame = hallCandidates.slice(0, 6);
    const topTile = hallOfFame[0] ? { x: hallOfFame[0].x, y: hallOfFame[0].y, totalReactions: hallOfFame[0].totalReactions } : null;
    return {
      totalFilledTiles,
      totalFrontierTiles: totalFilledTiles === 0 ? 1 : 0,
      totalLockedTiles,
      totalArtists: artistSet.size,
      dailyLimit: this.dailyLimit,
      theme: this.wallTheme,
      dailyPrompt: this.dailyPrompt,
      timelapseEnabled: this.timelapseEnabled,
      activeCoords,
      recommendedFreeSpot: findRecommendedFreeSpot(occupiedSet),
      topTile,
      hallOfFame,
    };
  }

  async getViewportTiles(bounds: TilesQueryBounds, now: Date = new Date()): Promise<TilesApiResponse> {
    const nowIso = now.toISOString();
    const tiles: Tile[] = [];

    for (const [key, rec] of this.tiles.entries()) {
      if (rec.x < bounds.minX || rec.x > bounds.maxX || rec.y < bounds.minY || rec.y > bounds.maxY) continue;
      if (rec.status === "filled" && rec.drawing) {
        tiles.push({
          id: key,
          x: rec.x,
          y: rec.y,
          status: "filled",
          drawingId: rec.drawing.id,
          artistId: rec.drawing.artistId,
          imageUrl: rec.drawing.imageUrl,
          artistName: rec.drawing.artistName,
          title: rec.drawing.title,
          reactions: this.getDrawingReactions(rec.drawing.id),
          commentCount: (this.comments.get(rec.drawing.id) ?? []).length,
          isHidden: rec.drawing.isHidden,
          createdAt: rec.drawing.createdAt,
        });
      } else if (rec.status === "locked" && rec.lockExpiresAt && rec.lockExpiresAt > nowIso) {
        tiles.push({
          id: key,
          x: rec.x,
          y: rec.y,
          status: "locked",
          lockedBy: rec.lockedBy,
          lockExpiresAt: rec.lockExpiresAt,
          previewImage: rec.previewImage,
        });
      }
    }

    const stats = this.computeStats(nowIso);
    return { bounds, tiles, stats, avatars: getEphemeralAvatars(now) };
  }

  async claimTile(artistId: string, x: number, y: number, clientKey: string, now: Date = new Date()): Promise<ClaimResponse> {
    this.checkRateLimit(`claim:${artistId}:${clientKey}`, 20, 60 * 1000, now);
    const artist = this.artists.get(artistId);
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");
    const todayDhaka = getDhakaDateString(now);
    const usedToday = getTodayDrawCount(artist.lastDrewDate, artist.dailyDrawCount, todayDhaka);
    if (usedToday >= this.dailyLimit) {
      throw new ApiError(403, `আজকের ${this.dailyLimit}টি আঁকা হয়ে গেছে! কাল আবার আঁকতে পারবে।`, "DAILY_LIMIT_REACHED");
    }

    const nowIso = now.toISOString();
    const key = keyOf(x, y);
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") throw new ApiError(409, "এই জায়গাটি ইতিমধ্যে আঁকা হয়ে গেছে!", "TILE_FILLED");
    if (existing?.status === "locked" && existing.lockExpiresAt && existing.lockExpiresAt > nowIso && existing.lockedBy !== artistId) {
      throw new ApiError(409, "এই জায়গায় এখন কেউ আঁকছে… অন্য খালি জায়গায় ক্লিক করো!", "TILE_LOCKED");
    }

    const lockExpiresAt = new Date(now.getTime() + LOCK_DURATION_SECONDS * 1000).toISOString();
    this.tiles.set(key, {
      x,
      y,
      status: "locked",
      lockedBy: artistId,
      lockExpiresAt,
      previewImage: existing?.lockedBy === artistId ? existing.previewImage : undefined,
    });
    return { x, y, lockedBy: artistId, lockExpiresAt, expiresInSeconds: LOCK_DURATION_SECONDS };
  }

  async cancelTileLock(artistId: string, x: number, y: number): Promise<boolean> {
    const key = keyOf(x, y);
    const existing = this.tiles.get(key);
    if (existing?.status === "locked" && existing.lockedBy === artistId) {
      this.tiles.delete(key);
      return true;
    }
    return false;
  }

  async setLivePreview(artistId: string, x: number, y: number, image: string, now: Date = new Date()): Promise<boolean> {
    const key = keyOf(x, y);
    const existing = this.tiles.get(key);
    if (!existing || existing.status !== "locked" || existing.lockedBy !== artistId || !existing.lockExpiresAt || existing.lockExpiresAt <= now.toISOString()) {
      return false;
    }
    existing.previewImage = image;
    return true;
  }

  async submitTile(
    artistId: string,
    x: number,
    y: number,
    pngBytes: Uint8Array,
    clientKey: string,
    now: Date = new Date(),
    title?: string,
  ): Promise<{ result: SubmitResponse; stats: WallStats }> {
    this.checkRateLimit(`submit:${artistId}:${clientKey}`, 10, 60 * 1000, now);
    const { bytes: cleanPng } = validateAndSanitizePng(pngBytes);

    const artist = this.artists.get(artistId);
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");
    const todayDhaka = getDhakaDateString(now);
    const usedToday = getTodayDrawCount(artist.lastDrewDate, artist.dailyDrawCount, todayDhaka);
    if (usedToday >= this.dailyLimit) {
      throw new ApiError(403, `আজকের ${this.dailyLimit}টি আঁকা হয়ে গেছে! কাল আবার আঁকতে পারবে।`, "DAILY_LIMIT_REACHED");
    }

    const nowIso = now.toISOString();
    const key = keyOf(x, y);
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") throw new ApiError(409, "এই টাইলটি ইতিমধ্যে আঁকা হয়ে গেছে।", "TILE_FILLED");
    if (!existing || existing.status !== "locked" || existing.lockedBy !== artistId || !existing.lockExpiresAt || existing.lockExpiresAt <= nowIso) {
      throw new ApiError(409, "তোমার টাইলের লক শেষ হয়ে গেছে। আবার লক নিয়ে জমা দাও!", "LOCK_EXPIRED");
    }

    const cleanTitle = title?.replace(/\s+/g, " ").trim().slice(0, 60) || undefined;
    const isFirstDrawing = artist.drawingCount === 0;
    const nextDailyCount = usedToday + 1;
    artist.lastDrewDate = todayDhaka;
    artist.dailyDrawCount = nextDailyCount;
    artist.drawingCount += 1;

    this.images.set(`${x}_${y}.png`, cleanPng);
    const drawingId = crypto.randomUUID();
    const imageUrl = buildTileImageUrl(x, y, undefined, drawingId.slice(0, 8));
    this.tiles.set(key, {
      x,
      y,
      status: "filled",
      drawing: { id: drawingId, artistId, artistName: artist.displayName, imageUrl, title: cleanTitle, isHidden: false, createdAt: nowIso },
    });
    this.drawingsById.set(drawingId, { x, y });
    const tile: FilledTile = {
      id: key,
      x,
      y,
      status: "filled",
      drawingId,
      artistId,
      imageUrl,
      artistName: artist.displayName,
      title: cleanTitle,
      reactions: emptyReactions(),
      commentCount: 0,
      isHidden: false,
      createdAt: nowIso,
      isNew: true,
    };

    return {
      result: {
        tile,
        lastDrewDate: todayDhaka,
        dailyDrawCount: nextDailyCount,
        dailyLimit: this.dailyLimit,
        isFirstDrawing,
      },
      stats: this.computeStats(nowIso),
    };
  }

  async editTile(
    artistId: string,
    drawingId: string,
    pngBytes: Uint8Array,
    clientKey: string,
    now: Date = new Date(),
    title?: string,
    expectedImageUrl?: string,
  ): Promise<{ tile: FilledTile; stats: WallStats }> {
    this.checkRateLimit(`edit:${artistId}:${clientKey}`, 15, 60 * 1000, now);
    const { bytes: cleanPng } = validateAndSanitizePng(pngBytes);
    const cleanTitle = title?.replace(/\s+/g, " ").trim().slice(0, 60) || undefined;

    const coord = this.drawingsById.get(drawingId);
    const rec = coord ? this.tiles.get(keyOf(coord.x, coord.y)) : undefined;
    if (!coord || !rec?.drawing) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    if (rec.drawing.artistId !== artistId) {
      throw new ApiError(403, "শুধু নিজের আঁকা ছবিই এডিট করতে পারবে।", "FORBIDDEN");
    }
    if (rec.drawing.isHidden) {
      throw new ApiError(403, "রিপোর্টে লুকানো ছবি এডিট করা যাবে না।", "DRAWING_HIDDEN");
    }
    if (expectedImageUrl && expectedImageUrl !== rec.drawing.imageUrl) {
      throw new ApiError(
        409,
        "অন্য ট্যাব বা ডিভাইস থেকে ছবিটি ইতিমধ্যে আপডেট হয়েছে! নতুন ছবি দেখে আবার এডিট করো।",
        "EDIT_CONFLICT",
      );
    }

    const artist = this.artists.get(artistId);
    const artistName = artist?.displayName ?? rec.drawing.artistName;
    this.images.set(`${coord.x}_${coord.y}.png`, cleanPng);
    const imageUrl = buildTileImageUrl(coord.x, coord.y, undefined, crypto.randomUUID().slice(0, 8));
    rec.drawing.imageUrl = imageUrl;
    rec.drawing.title = cleanTitle;
    rec.drawing.artistName = artistName;

    const tile: FilledTile = {
      id: keyOf(coord.x, coord.y),
      x: coord.x,
      y: coord.y,
      status: "filled",
      drawingId: rec.drawing.id,
      artistId: rec.drawing.artistId,
      imageUrl,
      artistName,
      title: cleanTitle,
      reactions: this.getDrawingReactions(rec.drawing.id),
      commentCount: (this.comments.get(rec.drawing.id) ?? []).length,
      isHidden: false,
      createdAt: rec.drawing.createdAt,
    };

    return { tile, stats: this.computeStats(now.toISOString()) };
  }

  async toggleReaction(
    artistId: string,
    drawingId: string,
    emoji: ReactionEmoji,
    clientKey: string,
    now: Date = new Date(),
  ): Promise<{ x: number; y: number; drawingId: string; reactions: ReactionCounts; mine: ReactionEmoji | null; stats: WallStats }> {
    this.checkRateLimit(`react:${artistId}:${clientKey}`, 30, 60 * 1000, now);
    const coord = this.drawingsById.get(drawingId);
    const rec = coord ? this.tiles.get(keyOf(coord.x, coord.y)) : undefined;
    if (!coord || !rec?.drawing || rec.drawing.isHidden) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    let map = this.reactions.get(drawingId);
    if (!map) {
      map = new Map<string, ReactionEmoji>();
      this.reactions.set(drawingId, map);
    }
    let mine: ReactionEmoji | null = emoji;
    if (map.get(artistId) === emoji) {
      map.delete(artistId);
      mine = null;
    } else {
      map.set(artistId, emoji);
    }
    return {
      x: coord.x,
      y: coord.y,
      drawingId,
      reactions: this.getDrawingReactions(drawingId),
      mine,
      stats: this.computeStats(now.toISOString()),
    };
  }

  async getComments(drawingId: string): Promise<DrawingComment[]> {
    const list = this.comments.get(drawingId) ?? [];
    return list.slice(-80).map((c) => ({
      ...c,
      artistName: this.artists.get(c.artistId)?.displayName ?? c.artistName,
    }));
  }

  async createComment(
    artistId: string,
    drawingId: string,
    rawBody: string,
    clientKey: string,
    now: Date = new Date(),
  ): Promise<{ x: number; y: number; drawingId: string; comment: DrawingComment; commentCount: number }> {
    this.checkRateLimit(`comment:${artistId}:${clientKey}`, 15, 60 * 1000, now);
    const cleanBody = rawBody.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_LENGTH);
    if (!cleanBody) throw new ApiError(400, "আগে মন্তব্য লেখো!", "EMPTY_COMMENT");

    const coord = this.drawingsById.get(drawingId);
    const rec = coord ? this.tiles.get(keyOf(coord.x, coord.y)) : undefined;
    if (!coord || !rec?.drawing || rec.drawing.isHidden) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    const artist = this.artists.get(artistId);
    if (!artist) throw new ApiError(401, "অবৈধ শিল্পী টোকেন।", "UNAUTHORIZED");

    const comment: DrawingComment = {
      id: crypto.randomUUID(),
      drawingId,
      artistId,
      artistName: artist.displayName,
      body: cleanBody,
      createdAt: now.toISOString(),
    };
    const list = this.comments.get(drawingId) ?? [];
    list.push(comment);
    this.comments.set(drawingId, list);
    return { x: coord.x, y: coord.y, drawingId, comment, commentCount: list.length };
  }

  async updateComment(
    artistId: string,
    commentId: string,
    rawBody: string,
  ): Promise<{ drawingId: string; comment: DrawingComment } | null> {
    const cleanBody = rawBody.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_LENGTH);
    if (!cleanBody) throw new ApiError(400, "আগে মন্তব্য লেখো!", "EMPTY_COMMENT");

    for (const [drawingId, list] of this.comments.entries()) {
      const target = list.find((c) => c.id === commentId);
      if (!target) continue;
      if (target.artistId !== artistId) {
        throw new ApiError(403, "শুধু নিজের মন্তব্যই এডিট করতে পারবে।", "FORBIDDEN");
      }
      target.body = cleanBody;
      target.artistName = this.artists.get(artistId)?.displayName ?? target.artistName;
      return { drawingId, comment: { ...target } };
    }
    return null;
  }

  async deleteComment(
    artistId: string,
    commentId: string,
  ): Promise<{ x: number; y: number; drawingId: string; commentId: string; commentCount: number } | null> {
    for (const [drawingId, list] of this.comments.entries()) {
      const idx = list.findIndex((c) => c.id === commentId);
      if (idx === -1) continue;
      if (list[idx].artistId !== artistId) {
        throw new ApiError(403, "শুধু নিজের মন্তব্যই মুছতে পারবে।", "FORBIDDEN");
      }
      const coord = this.drawingsById.get(drawingId);
      if (!coord) return null;
      list.splice(idx, 1);
      return { x: coord.x, y: coord.y, drawingId, commentId, commentCount: list.length };
    }
    return null;
  }

  async createReport(artistId: string, drawingId: string, reason: string, clientKey: string, now: Date = new Date()): Promise<{ hidden: boolean; x: number; y: number }> {
    this.checkRateLimit(`report:${artistId}:${clientKey}`, 15, 10 * 60 * 1000, now);
    if (!reason.trim()) throw new ApiError(400, "রিপোর্টের কারণ উল্লেখ করো।", "INVALID_REASON");
    const coord = this.drawingsById.get(drawingId);
    if (!coord) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");
    let list = this.reports.get(drawingId);
    if (!list) {
      list = [];
      this.reports.set(drawingId, list);
    }
    if (!list.some((r) => r.reporterId === artistId)) {
      list.push({ id: crypto.randomUUID(), reason: reason.trim().slice(0, 300), reporterId: artistId, createdAt: now.toISOString() });
    }
    const rec = this.tiles.get(keyOf(coord.x, coord.y));
    let hidden = Boolean(rec?.drawing?.isHidden);
    if (rec?.drawing && list.length >= REPORT_HIDE_THRESHOLD) {
      rec.drawing.isHidden = true;
      hidden = true;
    }
    return { hidden, x: coord.x, y: coord.y };
  }

  async getTimelapse(): Promise<TimelapseResponse> {
    if (!this.timelapseEnabled) {
      return { days: [], totalDrawings: 0, totalArtists: 0, theme: this.wallTheme, timelapseEnabled: false };
    }
    const items: TimelapseItem[] = [];
    for (const rec of this.tiles.values()) {
      if (rec.status !== "filled" || !rec.drawing || rec.drawing.isHidden) continue;
      items.push({
        id: rec.drawing.id,
        x: rec.x,
        y: rec.y,
        artistId: rec.drawing.artistId,
        artistName: rec.drawing.artistName,
        imageUrl: rec.drawing.imageUrl,
        createdAt: rec.drawing.createdAt,
        dhakaDate: getDhakaDateString(new Date(rec.drawing.createdAt)),
      });
    }
    return { ...groupTimelapseItems(items), theme: this.wallTheme, timelapseEnabled: true };
  }

  async getTileImage(key: string): Promise<Uint8Array | null> {
    return this.images.get(key) ?? null;
  }

  async checkAdminRateLimit(clientKey: string, now: Date = new Date()): Promise<void> {
    this.checkRateLimit(`admin:${clientKey}`, 12, 15 * 60 * 1000, now);
  }

  async getAdminOverview(now: Date = new Date()): Promise<AdminOverviewResponse> {
    const todayDhaka = getDhakaDateString(now);
    const nowIso = now.toISOString();
    const drawings: AdminDrawingRow[] = [];
    const activeLocks: AdminLockRow[] = [];
    let hiddenDrawings = 0;
    let totalReports = 0;

    for (const rec of this.tiles.values()) {
      if (rec.status === "filled" && rec.drawing) {
        if (rec.drawing.isHidden) hiddenDrawings++;
        const rep = this.reports.get(rec.drawing.id) ?? [];
        totalReports += rep.length;
        drawings.push({
          id: rec.drawing.id,
          x: rec.x,
          y: rec.y,
          artistId: rec.drawing.artistId,
          artistName: rec.drawing.artistName,
          imageUrl: rec.drawing.imageUrl,
          isHidden: rec.drawing.isHidden,
          createdAt: rec.drawing.createdAt,
          reportCount: rep.length,
          reports: rep,
        });
      } else if (rec.status === "locked" && rec.lockExpiresAt && rec.lockExpiresAt > nowIso) {
        const a = rec.lockedBy ? this.artists.get(rec.lockedBy) : undefined;
        activeLocks.push({
          x: rec.x,
          y: rec.y,
          lockedBy: rec.lockedBy ?? "",
          artistName: a?.displayName ?? "অজানা শিল্পী",
          lockExpiresAt: rec.lockExpiresAt,
        });
      }
    }

    drawings.sort((a, b) => b.reportCount - a.reportCount || b.createdAt.localeCompare(a.createdAt));
    let todayDrawings = 0;
    for (const a of this.artists.values()) {
      todayDrawings += getTodayDrawCount(a.lastDrewDate, a.dailyDrawCount, todayDhaka);
    }

    return {
      theme: this.wallTheme,
      dailyPrompt: this.dailyPrompt,
      dailyLimit: this.dailyLimit,
      timelapseEnabled: this.timelapseEnabled,
      stats: {
        totalDrawings: drawings.length,
        hiddenDrawings,
        totalArtists: this.artists.size,
        todayDrawings,
        activeLocks: activeLocks.length,
        totalReports,
        todayDhaka,
      },
      drawings,
      activeLocks,
    };
  }

  async adminModerate(
    action: AdminAction,
    params: { drawingId?: string; x?: number; y?: number; theme?: WallTheme; prompt?: string | null; dailyLimit?: number; enabled?: boolean },
  ): Promise<AdminModerationOutcome> {
    if (action === "set_timelapse") {
      this.timelapseEnabled = params.enabled !== false;
      return { ok: true, action, timelapseEnabled: this.timelapseEnabled };
    }

    if (action === "set_limit") {
      const parsedLimit = parseDailyLimitSetting(params.dailyLimit);
      if (parsedLimit === null) {
        throw new ApiError(400, `দৈনিক সীমা ${MIN_DAILY_DRAWINGS} থেকে ${MAX_DAILY_DRAWINGS_CAP}-এর মধ্যে পূর্ণসংখ্যা হতে হবে।`, "INVALID_DAILY_LIMIT");
      }
      this.dailyLimit = parsedLimit;
      return { ok: true, action, dailyLimit: parsedLimit };
    }

    if (action === "set_prompt") {
      const cleanPrompt = typeof params.prompt === "string" ? params.prompt.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      this.dailyPrompt = cleanPrompt || null;
      return { ok: true, action, prompt: this.dailyPrompt };
    }

    if (action === "set_theme") {
      if (!isWallTheme(params.theme)) throw new ApiError(400, "সঠিক দেয়াল থিম দাও।", "INVALID_THEME");
      this.wallTheme = params.theme;
      return { ok: true, action, theme: this.wallTheme };
    }

    if (action === "reset_all_limits") {
      for (const artist of this.artists.values()) {
        artist.lastDrewDate = null;
        artist.dailyDrawCount = 0;
      }
      return { ok: true, action };
    }

    if (action === "clear_wall") {
      this.tiles.clear();
      this.drawingsById.clear();
      this.images.clear();
      this.reports.clear();
      this.reactions.clear();
      this.comments.clear();
      for (const artist of this.artists.values()) {
        artist.lastDrewDate = null;
        artist.dailyDrawCount = 0;
        artist.drawingCount = 0;
      }
      return { ok: true, action };
    }

    if (action === "unlock") {
      if (params.x === undefined || params.y === undefined) throw new ApiError(400, "x এবং y প্রয়োজন।", "INVALID_COORD");
      const k = keyOf(params.x, params.y);
      if (this.tiles.get(k)?.status === "locked") this.tiles.delete(k);
      return { ok: true, action, x: params.x, y: params.y };
    }

    if (!params.drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
    const coord = this.drawingsById.get(params.drawingId);
    const rec = coord ? this.tiles.get(keyOf(coord.x, coord.y)) : undefined;
    if (!coord || !rec?.drawing) throw new ApiError(404, "ছবিটি পাওয়া যায়নি।", "DRAWING_NOT_FOUND");

    if (action === "hide") {
      rec.drawing.isHidden = true;
      return { ok: true, action, x: coord.x, y: coord.y, drawingId: params.drawingId };
    }
    if (action === "unhide") {
      rec.drawing.isHidden = false;
      this.reports.delete(params.drawingId);
      const tile: FilledTile = {
        id: keyOf(coord.x, coord.y),
        x: coord.x,
        y: coord.y,
        status: "filled",
        drawingId: rec.drawing.id,
        artistId: rec.drawing.artistId,
        imageUrl: rec.drawing.imageUrl,
        artistName: rec.drawing.artistName,
        isHidden: false,
        createdAt: rec.drawing.createdAt,
      };
      return { ok: true, action, x: coord.x, y: coord.y, drawingId: params.drawingId, tile };
    }
    if (action === "dismiss_reports") {
      this.reports.delete(params.drawingId);
      return { ok: true, action, x: coord.x, y: coord.y, drawingId: params.drawingId };
    }

    this.reports.delete(params.drawingId);
    this.reactions.delete(params.drawingId);
    this.comments.delete(params.drawingId);
    this.drawingsById.delete(params.drawingId);
    this.tiles.delete(keyOf(coord.x, coord.y));
    this.images.delete(`${coord.x}_${coord.y}.png`);
    return { ok: true, action, x: coord.x, y: coord.y, drawingId: params.drawingId, stats: this.computeStats(new Date().toISOString()) };
  }
}

const globalForStore = globalThis as typeof globalThis & { __ektaDeyalMemoryStoreV2?: MemoryWallStore };

export function getWallStore(env?: CloudflareEnv): WallStore {
  if (env?.DB) return new D1WallStore(env.DB, env.TILES_BUCKET, env.R2_PUBLIC_URL);
  if (!globalForStore.__ektaDeyalMemoryStoreV2) {
    globalForStore.__ektaDeyalMemoryStoreV2 = new MemoryWallStore();
  }
  return globalForStore.__ektaDeyalMemoryStoreV2;
}

// --- API Router ---

function timingSafeEquals(a: string, b: string): boolean {
  const ba = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function requireAdmin(
  request: Request,
  env: CloudflareEnv | undefined,
  store: WallStore,
  clientKey: string,
): Promise<void> {
  const configuredSecret =
    env?.ADMIN_SECRET?.trim() ??
    (typeof process !== "undefined" ? process.env.ADMIN_SECRET?.trim() : undefined);
  if (!configuredSecret) {
    throw new ApiError(
      503,
      "সার্ভারে ADMIN_SECRET সেট করা নেই — হোস্টিং পরিবেশে অথবা .env.local-এ ADMIN_SECRET কনফিগার করো।",
      "ADMIN_NOT_CONFIGURED",
    );
  }
  const provided = request.headers.get("X-Admin-Secret") ?? "";
  if (!provided || !timingSafeEquals(provided, configuredSecret)) {
    await store.checkAdminRateLimit(clientKey);
    throw new ApiError(401, "সঠিক অ্যাডমিন সিক্রেট দাও।", "ADMIN_UNAUTHORIZED");
  }
}

function jsonResponse(body: unknown, status: number = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function getClientKey(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp;
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "local-client";
}

function parseIntParam(raw: string | null, name: string): number {
  if (raw === null || raw === "") throw new ApiError(400, `Missing required query parameter: ${name}`, "MISSING_PARAM");
  if (!INTEGER_PATTERN.test(raw)) throw new ApiError(400, `Invalid integer parameter: ${name}`, "INVALID_PARAM");
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new ApiError(400, `Parameter out of safe integer range: ${name}`, "PARAM_RANGE");
  return value === 0 ? 0 : value;
}

function parseIntCoord(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new ApiError(400, `অবৈধ স্থানাঙ্ক: ${name}`, "INVALID_COORD");
  return value === 0 ? 0 : value;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = await request.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new ApiError(400, "JSON অবজেক্ট প্রয়োজন।", "INVALID_BODY");
    return data as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, "অবৈধ JSON বডি।", "INVALID_JSON");
  }
}

async function requireArtist(request: Request, store: WallStore) {
  const token =
    request.headers.get("X-Artist-Token") ??
    request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ??
    "";
  const artist = await store.getArtistByToken(token.trim());
  if (!artist) throw new ApiError(401, "অনুমতি নেই — অনুগ্রহ করে পরিচয় যাচাই করো।", "UNAUTHORIZED");
  return artist;
}

function getRoomStub(ns?: DurableObjectNamespace) {
  if (!ns) return null;
  if (typeof ns.getByName === "function") return ns.getByName("global-wall");
  return ns.get(ns.idFromName("global-wall"));
}

const globalForSubscribers = globalThis as typeof globalThis & {
  __ektaDeyalLocalSubscribers?: Set<(chunk: string) => void>;
};

function getLocalSubscribers(): Set<(chunk: string) => void> {
  if (!globalForSubscribers.__ektaDeyalLocalSubscribers) {
    globalForSubscribers.__ektaDeyalLocalSubscribers = new Set();
  }
  return globalForSubscribers.__ektaDeyalLocalSubscribers;
}

function publishLocalEvent(event: WallRealtimeEvent): void {
  const subs = getLocalSubscribers();
  if (subs.size === 0) return;
  const chunk = `data: ${JSON.stringify(event)}\n\n`;
  for (const send of Array.from(subs)) {
    try {
      send(chunk);
    } catch {
      subs.delete(send);
    }
  }
}

async function broadcastEvent(
  env: CloudflareEnv | undefined,
  event: WallRealtimeEvent,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<void> {
  const stub = getRoomStub(env?.WALL_ROOM);
  if (!stub) {
    publishLocalEvent(event);
    return;
  }
  const task = stub
    .fetch("https://wall-room/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    })
    .catch(() => undefined);
  if (waitUntil) waitUntil(task);
  else await task;
}

export async function handleApiRequest(
  request: Request,
  env?: CloudflareEnv,
  waitUntil?: (p: Promise<unknown>) => void,
  storeOverride?: WallStore,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method.toUpperCase();
  const store = storeOverride ?? getWallStore(env);
  const clientKey = getClientKey(request);

  try {
    if (path === "/api/ws" && method === "GET") {
      const stub = getRoomStub(env?.WALL_ROOM);
      if (url.searchParams.get("probe") === "1") return jsonResponse({ enabled: Boolean(stub) }, 200);
      if (!stub) return jsonResponse({ error: "WebSocket Durable Object binding unavailable; use SSE/polling fallback." }, 503);
      return stub.fetch(request);
    }

    if (path === "/api/events" && method === "GET") {
      if (getRoomStub(env?.WALL_ROOM)) {
        return jsonResponse({ error: "Use /api/ws WebSocket on Cloudflare." }, 503);
      }
      const subs = getLocalSubscribers();
      const encoder = new TextEncoder();
      let cleanupRef: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          let pingId: ReturnType<typeof setInterval> | null = null;
          const sendChunk = (chunk: string) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              cleanup();
            }
          };
          const cleanup = () => {
            if (closed) return;
            closed = true;
            subs.delete(sendChunk);
            if (pingId !== null) {
              clearInterval(pingId);
              pingId = null;
            }
            publishLocalEvent({ type: "presence_count", clients: subs.size });
            try {
              controller.close();
            } catch {}
          };
          cleanupRef = cleanup;
          subs.add(sendChunk);
          sendChunk(
            `data: ${JSON.stringify({
              type: "connected",
              clients: subs.size,
              avatars: getEphemeralAvatars(),
            })}\n\n`,
          );
          publishLocalEvent({ type: "presence_count", clients: subs.size });
          pingId = setInterval(() => sendChunk(": ping\n\n"), 20_000);
          request.signal?.addEventListener?.("abort", cleanup, { once: true });
        },
        cancel() {
          cleanupRef?.();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    }

    if (path.startsWith("/api/images/") && method === "GET") {
      const key = decodeURIComponent(path.slice("/api/images/".length));
      if (!/^-?\d+_-?\d+\.png$/.test(key)) return jsonResponse({ error: "Invalid image key" }, 400);
      const bytes = await store.getTileImage(key);
      if (!bytes) return new Response("Not found", { status: 404 });
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": url.searchParams.has("v")
            ? "public, max-age=31536000, immutable"
            : "public, max-age=60, must-revalidate",
        },
      });
    }

    if (path === "/api/og" && method === "GET") {
      const rx = url.searchParams.get("x") ?? "0";
      const ry = url.searchParams.get("y") ?? "0";
      if (/^-?\d+$/.test(rx) && /^-?\d+$/.test(ry)) {
        const bytes = await store.getTileImage(`${Number(rx) === 0 ? 0 : Number(rx)}_${Number(ry) === 0 ? 0 : Number(ry)}.png`);
        if (bytes) {
          const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          return new Response(buffer, {
            status: 200,
            headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=300" },
          });
        }
      }
      const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="315" viewBox="0 0 600 315"><rect width="600" height="315" fill="#F2EAE0"/><rect x="24" y="24" width="552" height="267" rx="20" fill="#FFFDF8" stroke="#1F2430" stroke-width="4"/><text x="300" y="145" text-anchor="middle" font-family="sans-serif" font-size="36" font-weight="bold" fill="#1F2430">একটা দেয়াল — (${rx}, ${ry})</text><text x="300" y="195" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#0E9594">আঁকো, বন্ধুদের ডাকো এবং দেয়াল গড়ো</text></svg>`;
      return new Response(fallbackSvg, {
        status: 200,
        headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
      });
    }

    if (path === "/api/artists" && method === "POST") {
      let displayName: string | undefined;
      if (request.headers.get("Content-Type")?.includes("application/json")) {
        const body = await readJsonBody(request).catch((): Record<string, unknown> => ({}));
        if (typeof body.displayName === "string") displayName = body.displayName;
      }
      const artist = await store.createArtist(displayName);
      return jsonResponse({ ...artist, todayDhaka: getDhakaDateString() }, 201);
    }

    if (path === "/api/artists/me" && method === "GET") {
      const artist = await requireArtist(request, store);
      return jsonResponse({ ...artist, todayDhaka: getDhakaDateString() }, 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/artists/name" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      if (typeof body.displayName !== "string") throw new ApiError(400, "ডাকনাম প্রয়োজন।", "MISSING_NAME");
      const displayName = await store.updateDisplayName(artist.id, body.displayName);
      return jsonResponse({ ok: true, displayName }, 200);
    }

    if (path === "/api/artists/restore" && method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.code !== "string") throw new ApiError(400, "রিকভারি কোড প্রয়োজন।", "MISSING_CODE");
      const artist = await store.restoreArtist(body.code, clientKey);
      return jsonResponse({ ...artist, todayDhaka: getDhakaDateString() }, 200);
    }

    if (path === "/api/tiles" && method === "GET") {
      const params = url.searchParams;
      const minX = parseIntParam(params.get("minX"), "minX");
      const maxX = parseIntParam(params.get("maxX"), "maxX");
      const minY = parseIntParam(params.get("minY"), "minY");
      const maxY = parseIntParam(params.get("maxY"), "maxY");
      if (minX > maxX || minY > maxY) throw new ApiError(400, "Invalid bounds: min must be <= max", "INVALID_BOUNDS");
      const spanX = maxX - minX + 1;
      const spanY = maxY - minY + 1;
      if (spanX > MAX_QUERY_SPAN || spanY > MAX_QUERY_SPAN || spanX * spanY > MAX_QUERY_AREA) {
        throw new ApiError(400, "Requested bounds exceed maximum viewport span", "BOUNDS_TOO_LARGE");
      }
      const payload = await store.getViewportTiles({ minX, maxX, minY, maxY });
      return jsonResponse({ ...payload, wsEnabled: Boolean(getRoomStub(env?.WALL_ROOM)) }, 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/tiles/claim" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const x = parseIntCoord(body.x, "x");
      const y = parseIntCoord(body.y, "y");
      const claim = await store.claimTile(artist.id, x, y, clientKey);
      await broadcastEvent(
        env,
        { type: "tile_locked", x: claim.x, y: claim.y, lockedBy: claim.lockedBy, lockExpiresAt: claim.lockExpiresAt },
        waitUntil,
      );
      return jsonResponse(claim, 200);
    }

    if (path === "/api/tiles/preview" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const x = parseIntCoord(body.x, "x");
      const y = parseIntCoord(body.y, "y");
      const image = typeof body.image === "string" ? body.image : "";
      if (!image.startsWith("data:image/") || image.length > MAX_LIVE_PREVIEW_LEN) {
        throw new ApiError(400, "অবৈধ লাইভ প্রিভিউ ডেটা।", "INVALID_PREVIEW");
      }
      const ok = await store.setLivePreview(artist.id, x, y, image);
      if (ok) {
        await broadcastEvent(env, { type: "tile_preview", x, y, image }, waitUntil);
      }
      return jsonResponse({ ok }, 200);
    }

    if (path === "/api/tiles/cancel" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const x = parseIntCoord(body.x, "x");
      const y = parseIntCoord(body.y, "y");
      const released = await store.cancelTileLock(artist.id, x, y);
      if (released) {
        await broadcastEvent(env, { type: "tile_unlocked", x, y }, waitUntil);
      }
      return jsonResponse({ ok: true, released }, 200);
    }

    if (path === "/api/tiles/submit" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const x = parseIntCoord(body.x, "x");
      const y = parseIntCoord(body.y, "y");
      const title = typeof body.title === "string" ? body.title : undefined;
      if (typeof body.image !== "string") throw new ApiError(400, "PNG ছবির ডেটা প্রয়োজন।", "MISSING_IMAGE");

      const pngBytes = decodeBase64Png(body.image);
      const { result, stats } = await store.submitTile(artist.id, x, y, pngBytes, clientKey, undefined, title);
      await broadcastEvent(env, { type: "tile_filled", tile: result.tile, stats }, waitUntil);
      return jsonResponse(result, 201);
    }

    if (path === "/api/tiles/edit" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const drawingId = typeof body.drawing_id === "string" ? body.drawing_id : "";
      const title = typeof body.title === "string" ? body.title : undefined;
      const expectedImageUrl = typeof body.expected_image_url === "string" ? body.expected_image_url : undefined;
      if (!drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
      if (typeof body.image !== "string") throw new ApiError(400, "PNG ছবির ডেটা প্রয়োজন।", "MISSING_IMAGE");

      const pngBytes = decodeBase64Png(body.image);
      const { tile, stats } = await store.editTile(artist.id, drawingId, pngBytes, clientKey, undefined, title, expectedImageUrl);
      await broadcastEvent(env, { type: "tile_filled", tile, stats }, waitUntil);
      return jsonResponse({ ok: true, tile }, 200);
    }

    if (path === "/api/reactions" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const drawingId = typeof body.drawing_id === "string" ? body.drawing_id : "";
      if (!drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
      if (!isReactionEmoji(body.emoji)) throw new ApiError(400, "সঠিক ইমোজি দাও।", "INVALID_EMOJI");
      const outcome = await store.toggleReaction(artist.id, drawingId, body.emoji, clientKey);
      await broadcastEvent(
        env,
        { type: "tile_reacted", x: outcome.x, y: outcome.y, drawingId: outcome.drawingId, reactions: outcome.reactions, stats: outcome.stats },
        waitUntil,
      );
      return jsonResponse({ ok: true, ...outcome }, 200);
    }

    if (path === "/api/comments" && method === "GET") {
      const drawingId = url.searchParams.get("drawing_id")?.trim() ?? "";
      if (!drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
      const comments = await store.getComments(drawingId);
      return jsonResponse({ comments }, 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/comments" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const drawingId = typeof body.drawing_id === "string" ? body.drawing_id : "";
      const commentBody = typeof body.body === "string" ? body.body : "";
      if (!drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
      const outcome = await store.createComment(artist.id, drawingId, commentBody, clientKey);
      await broadcastEvent(
        env,
        {
          type: "tile_commented",
          x: outcome.x,
          y: outcome.y,
          drawingId: outcome.drawingId,
          comment: outcome.comment,
          commentCount: outcome.commentCount,
        },
        waitUntil,
      );
      return jsonResponse({ ok: true, ...outcome }, 201);
    }

    if (path === "/api/comments" && method === "PATCH") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const commentId = typeof body.comment_id === "string" ? body.comment_id.trim() : "";
      const commentBody = typeof body.body === "string" ? body.body : "";
      if (!commentId) throw new ApiError(400, "comment id প্রয়োজন।", "MISSING_COMMENT_ID");
      const outcome = await store.updateComment(artist.id, commentId, commentBody);
      if (!outcome) throw new ApiError(404, "মন্তব্যটি পাওয়া যায়নি।", "COMMENT_NOT_FOUND");
      await broadcastEvent(
        env,
        { type: "comment_updated", drawingId: outcome.drawingId, comment: outcome.comment },
        waitUntil,
      );
      return jsonResponse({ ok: true, ...outcome }, 200);
    }

    if (path === "/api/comments" && method === "DELETE") {
      const artist = await requireArtist(request, store);
      const commentId = url.searchParams.get("id")?.trim() ?? "";
      if (!commentId) throw new ApiError(400, "comment id প্রয়োজন।", "MISSING_COMMENT_ID");
      const outcome = await store.deleteComment(artist.id, commentId);
      if (!outcome) throw new ApiError(404, "মন্তব্যটি পাওয়া যায়নি।", "COMMENT_NOT_FOUND");
      await broadcastEvent(
        env,
        {
          type: "comment_deleted",
          x: outcome.x,
          y: outcome.y,
          drawingId: outcome.drawingId,
          commentId: outcome.commentId,
          commentCount: outcome.commentCount,
        },
        waitUntil,
      );
      return jsonResponse({ ok: true, ...outcome }, 200);
    }

    if (path === "/api/reports" && method === "POST") {
      const artist = await requireArtist(request, store);
      const body = await readJsonBody(request);
      const drawingId = typeof body.drawing_id === "string" ? body.drawing_id : "";
      const reason = typeof body.reason === "string" ? body.reason : "";
      if (!drawingId) throw new ApiError(400, "drawing_id প্রয়োজন।", "MISSING_DRAWING_ID");
      const outcome = await store.createReport(artist.id, drawingId, reason, clientKey);
      if (outcome.hidden) await broadcastEvent(env, { type: "tile_hidden", x: outcome.x, y: outcome.y, drawingId }, waitUntil);
      return jsonResponse({ ok: true, hidden: outcome.hidden }, 201);
    }

    if (path === "/api/avatars/move" && method === "POST") {
      const body = await readJsonBody(request);
      const rawId = typeof body.id === "string" ? body.id.trim().slice(0, 64) : "";
      if (!rawId) throw new ApiError(400, "Avatar id প্রয়োজন।", "INVALID_AVATAR");
      const nowMs = Date.now();
      const clientTs = typeof body.ts === "number" && Number.isFinite(body.ts) ? body.ts : nowMs;
      const leftAt = getAvatarLeftAtMap().get(rawId);
      if (leftAt !== undefined && clientTs <= leftAt) {
        return jsonResponse({ ok: true, ignored: true }, 200);
      }
      if (leftAt !== undefined) getAvatarLeftAtMap().delete(rawId);
      const prev = getAvatarMap().get(rawId);
      const clampNum = (val: unknown, min: number, max: number) =>
        typeof val === "number" && Number.isFinite(val) ? Math.round(Math.max(min, Math.min(max, val)) * 10) / 10 : 0;
      const name = typeof body.name === "string" && body.name.trim() ? body.name.replace(/\s+/g, " ").trim().slice(0, 24) : "শিল্পী";
      const color =
        typeof body.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(body.color)
          ? body.color
          : getPencilColorForId(rawId);
      const wave = typeof body.wave === "string" && body.wave.trim() ? body.wave.trim().slice(0, 12) : undefined;
      const rawChat = typeof body.chat === "string" ? body.chat.replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_LENGTH) : "";
      let chat: string | undefined;
      let chatAt: number | undefined;
      if (rawChat) {
        if (prev?.chat && prev.chat === rawChat && typeof prev.chatAt === "number") {
          if (nowMs - prev.chatAt <= CHAT_TTL_MS) {
            chat = prev.chat;
            chatAt = prev.chatAt;
          }
        } else if (prev?.chatAt && nowMs - prev.chatAt < CHAT_COOLDOWN_MS) {
          throw new ApiError(429, "একটু থেমে পরের মেসেজ পাঠাও (৪ সেকেন্ড বিরতি)।", "CHAT_COOLDOWN");
        } else {
          chat = rawChat;
          chatAt = nowMs;
        }
      }
      const avatar: AvatarState = {
        id: rawId,
        name,
        color,
        x: clampNum(body.x, -2_000_000, 2_000_000),
        y: clampNum(body.y, -2_000_000, 2_000_000),
        vx: clampNum(body.vx, -2000, 2000),
        vy: clampNum(body.vy, -2000, 2000),
        sprinting: Boolean(body.sprinting),
        ...(wave ? { wave } : {}),
        ...(chat && chatAt ? { chat, chatAt } : {}),
        ts: nowMs,
      };
      recordEphemeralAvatar(avatar);
      await broadcastEvent(env, { type: "avatar_state", avatar }, waitUntil);
      return jsonResponse({ ok: true, avatar }, 200);
    }

    if (path === "/api/avatars/leave" && method === "POST") {
      const body = await readJsonBody(request).catch((): Record<string, unknown> => ({}));
      const rawId = typeof body.id === "string" ? body.id.trim().slice(0, 64) : "";
      const leftAtTs = typeof body.ts === "number" && Number.isFinite(body.ts) ? body.ts : Date.now();
      if (rawId) {
        removeEphemeralAvatar(rawId, leftAtTs);
        await broadcastEvent(env, { type: "avatar_leave", id: rawId }, waitUntil);
      }
      return jsonResponse({ ok: true }, 200);
    }

    if (path === "/api/timelapse" && method === "GET") {
      return jsonResponse(await store.getTimelapse(), 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/admin/overview" && method === "GET") {
      await requireAdmin(request, env, store, clientKey);
      const overview = await store.getAdminOverview();
      return jsonResponse(overview, 200, { "Cache-Control": "no-store" });
    }

    if (path === "/api/admin/moderate" && method === "POST") {
      await requireAdmin(request, env, store, clientKey);
      const body = await readJsonBody(request);
      const action = body.action as AdminAction;
      if (!["hide", "unhide", "dismiss_reports", "delete", "unlock", "reset_all_limits", "clear_wall", "set_theme", "set_prompt", "set_limit", "set_timelapse"].includes(action)) {
        throw new ApiError(400, "অবৈধ অ্যাডমিন অ্যাকশন।", "INVALID_ACTION");
      }
      const outcome = await store.adminModerate(action, {
        drawingId: typeof body.drawing_id === "string" ? body.drawing_id : undefined,
        x: typeof body.x === "number" ? body.x : undefined,
        y: typeof body.y === "number" ? body.y : undefined,
        theme: isWallTheme(body.theme) ? body.theme : undefined,
        prompt: typeof body.prompt === "string" || body.prompt === null ? body.prompt : undefined,
        dailyLimit:
          typeof body.daily_limit === "number"
            ? body.daily_limit
            : typeof body.dailyLimit === "number"
              ? body.dailyLimit
              : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      });

      if (outcome.action === "set_timelapse" && outcome.timelapseEnabled !== undefined) {
        await broadcastEvent(env, { type: "timelapse_toggled", enabled: outcome.timelapseEnabled }, waitUntil);
      } else if (outcome.action === "set_limit" && outcome.dailyLimit !== undefined) {
        await broadcastEvent(env, { type: "limit_changed", dailyLimit: outcome.dailyLimit }, waitUntil);
      } else if (outcome.action === "set_prompt") {
        await broadcastEvent(env, { type: "prompt_changed", prompt: outcome.prompt ?? null }, waitUntil);
      } else if (outcome.action === "set_theme" && outcome.theme) {
        await broadcastEvent(env, { type: "theme_changed", theme: outcome.theme }, waitUntil);
      } else if (outcome.action === "reset_all_limits") {
        await broadcastEvent(env, { type: "daily_reset" }, waitUntil);
      } else if (outcome.action === "clear_wall") {
        await broadcastEvent(env, { type: "wall_cleared" }, waitUntil);
      } else if (outcome.action === "hide" && outcome.x !== undefined && outcome.y !== undefined && outcome.drawingId) {
        await broadcastEvent(env, { type: "tile_hidden", x: outcome.x, y: outcome.y, drawingId: outcome.drawingId }, waitUntil);
      } else if (outcome.action === "unhide" && outcome.tile) {
        await broadcastEvent(env, { type: "tile_filled", tile: outcome.tile }, waitUntil);
      } else if ((outcome.action === "delete" || outcome.action === "unlock") && outcome.x !== undefined && outcome.y !== undefined) {
        await broadcastEvent(
          env,
          { type: "tile_unlocked", x: outcome.x, y: outcome.y, ...(outcome.stats ? { stats: outcome.stats } : {}) },
          waitUntil,
        );
      }

      return jsonResponse(outcome, 200);
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (err) {
    if (err instanceof ApiError) return jsonResponse({ error: err.message, code: err.code }, err.status);
    return jsonResponse({ error: "সার্ভারে একটি সমস্যা হয়েছে।" }, 500);
  }
}
