// Shared domain, API, Cloudflare binding, Wall viewport/cache, and Studio drawing helpers.

export type TileStatus = "empty" | "filled" | "frontier" | "locked";
export type WallTheme =
  | "plaster"
  | "brick"
  | "terracotta"
  | "concrete"
  | "marble"
  | "wood"
  | "sandstone"
  | "slate"
  | "mosaic"
  | "bamboo"
  | "playful";
export const DEFAULT_WALL_THEME: WallTheme = "plaster";

export const WALL_THEME_META: readonly {
  id: WallTheme;
  label: string;
  desc: string;
  bgHex: string;
}[] = [
  { id: "plaster", label: "চুন-সুরকি প্লাস্টার", desc: "হালকা ফাটল ও ট্রাওয়েল দাগযুক্ত আসল দেয়াল", bgHex: "#EFE5D8" },
  { id: "brick", label: "সাদাটে ইটের দেয়াল", desc: "গভীর মর্টার ও হোয়াইটওয়াশ ইটের গাঁথুনি", bgHex: "#E8DDD0" },
  { id: "terracotta", label: "লাল টেরাকোটা ইট", desc: "ঢাকাই লাল মাটির পুরনো ইটের দেয়াল", bgHex: "#E6CBBF" },
  { id: "concrete", label: "রাফ কংক্রিট ওয়াল", desc: "আর্কিটেকচারাল শাটারিং ও টাই-হোল কংক্রিট", bgHex: "#DFDDD6" },
  { id: "sandstone", label: "সোনালি বেলেপাথর", desc: "কাটা পাথরের ব্লক ও উষ্ণ বালুকা টেক্সচার", bgHex: "#E9D9C0" },
  { id: "slate", label: "প্রাকৃতিক স্লেট পাথর", desc: "খোদাই করা ধূসর স্লেট পাথরের আধুনিক দেয়াল", bgHex: "#CFD4DC" },
  { id: "mosaic", label: "সিরামিক মোজাইক টাইল", desc: "গ্রাউট লাইনযুক্ত পরিচ্ছন্ন গ্যালারি মোজাইক", bgHex: "#EAE7E0" },
  { id: "bamboo", label: "বাঁশের চাটাই বেড়া", desc: "ঐতিহ্যবাহী বুনো বাঁশের বেড়ার প্রাকৃতিক রূপ", bgHex: "#E8D4B0" },
  { id: "marble", label: "মার্বেল গ্যালারি", desc: "শিরায় আঁকা স্নিগ্ধ গ্যালারি পাথরের দেয়াল", bgHex: "#F3F1EC" },
  { id: "wood", label: "সেগুন কাঠের দেয়াল", desc: "উষ্ণ প্রাকৃতিক কাঠের প্যানেল ওয়াল", bgHex: "#E7D5BE" },
  { id: "playful", label: "কার্টুন / ক্রিম", desc: "ক্লাসিক সাদামাটা ক্রিম পটভূমি", bgHex: "#FFF7E8" },
];

export function isWallTheme(value: unknown): value is WallTheme {
  return (
    value === "plaster" ||
    value === "brick" ||
    value === "terracotta" ||
    value === "concrete" ||
    value === "sandstone" ||
    value === "slate" ||
    value === "mosaic" ||
    value === "bamboo" ||
    value === "marble" ||
    value === "wood" ||
    value === "playful"
  );
}

export interface BaseTile {
  id: string; // canonical key "${x},${y}"
  x: number;
  y: number;
}

export type ReactionEmoji = "love" | "fire" | "haha";

export interface ReactionCounts {
  love: number;
  fire: number;
  haha: number;
}

export const MAX_COMMENT_LENGTH = 180;

export interface DrawingComment {
  id: string;
  drawingId: string;
  artistId: string;
  artistName: string;
  body: string;
  createdAt: string;
}

export interface FilledTile extends BaseTile {
  status: "filled";
  drawingId: string;
  artistId: string;
  imageUrl: string;
  artistName: string;
  isHidden: boolean;
  createdAt: string;
  title?: string;
  reactions?: ReactionCounts;
  commentCount?: number;
  isNew?: boolean;
}

export interface FrontierTile extends BaseTile {
  status: "frontier";
}

export interface LockedTile extends BaseTile {
  status: "locked";
  lockedBy?: string;
  lockExpiresAt?: string;
  previewImage?: string;
}

export type Tile = FilledTile | FrontierTile | LockedTile;

export interface TilesQueryBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export const CHAT_TTL_MS = 10_000;
export const CHAT_COOLDOWN_MS = 4_000;
export const MAX_CHAT_LENGTH = 60;
export const PROXIMITY_RANGE_PX = 2600;

export interface AvatarState {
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

export interface ClusteredAvatar {
  avatar: AvatarState;
  clusterCount: number;
  showChat: boolean;
}

/**
 * Anti-clutter & proximity crowd engine:
 * - Only renders avatars within nearby proximity range (`maxRangePx`) of focus/character.
 * - Groups crowded avatars into spatial cells so they never stack on the same pixel.
 * - Caps visible avatars near focus and limits simultaneous 10s speech bubbles to prevent "hijibiji" chaos.
 */
export function declusterRemoteAvatars(
  avatars: AvatarState[],
  focusX: number,
  focusY: number,
  nowMs: number = Date.now(),
  maxAvatars: number = 14,
  maxChats: number = 4,
  cellSize: number = 132,
  maxRangePx: number = PROXIMITY_RANGE_PX,
): ClusteredAvatar[] {
  const maxDistSq = maxRangePx * maxRangePx;
  const fresh = avatars.filter(
    (a) =>
      nowMs - a.ts <= 26_000 &&
      (a.x - focusX) ** 2 + (a.y - focusY) ** 2 <= maxDistSq,
  );
  if (fresh.length === 0) return [];

  const cells = new Map<string, { list: AvatarState[]; rep: AvatarState }>();
  const isChatLive = (a: AvatarState) =>
    Boolean(a.chat && typeof a.chatAt === "number" && nowMs - a.chatAt <= CHAT_TTL_MS);

  for (const av of fresh) {
    const cx = Math.round(av.x / cellSize);
    const cy = Math.round(av.y / cellSize);
    const key = `${cx},${cy}`;
    const bucket = cells.get(key);
    if (!bucket) {
      cells.set(key, { list: [av], rep: av });
    } else {
      bucket.list.push(av);
      const repHasChat = isChatLive(bucket.rep);
      const avHasChat = isChatLive(av);
      if ((!repHasChat && avHasChat) || (repHasChat === avHasChat && av.ts > bucket.rep.ts)) {
        bucket.rep = av;
      }
    }
  }

  const ranked = Array.from(cells.values())
    .map((b) => {
      const distSq = (b.rep.x - focusX) ** 2 + (b.rep.y - focusY) ** 2;
      const hasChat = isChatLive(b.rep);
      return {
        avatar: b.rep,
        clusterCount: b.list.length,
        hasChat,
        chatAt: b.rep.chatAt ?? 0,
        distSq,
      };
    })
    .sort((a, b) => {
      if (a.hasChat !== b.hasChat) return a.hasChat ? -1 : 1;
      return a.distSq - b.distSq;
    })
    .slice(0, maxAvatars);

  const chatOrder = ranked
    .filter((r) => r.hasChat)
    .sort((a, b) => b.chatAt - a.chatAt || a.distSq - b.distSq)
    .slice(0, maxChats);
  const allowedChatIds = new Set(chatOrder.map((c) => c.avatar.id));

  return ranked.map((r) => ({
    avatar: r.avatar,
    clusterCount: r.clusterCount,
    showChat: allowedChatIds.has(r.avatar.id),
  }));
}

export interface HallOfFameEntry {
  id: string;
  x: number;
  y: number;
  imageUrl: string;
  artistName: string;
  caption?: string | null;
  totalReactions: number;
  reactions: ReactionCounts;
  createdAt: string;
}

export interface WallStats {
  totalFilledTiles: number;
  totalFrontierTiles: number;
  totalLockedTiles: number;
  totalArtists: number;
  dailyLimit?: number;
  theme?: WallTheme;
  dailyPrompt?: string | null;
  topTile?: { x: number; y: number; totalReactions: number } | null;
  hallOfFame?: HallOfFameEntry[];
  activeCoords?: { x: number; y: number }[];
  recommendedFreeSpot?: { x: number; y: number };
  timelapseEnabled?: boolean;
}

export interface TilesApiResponse {
  bounds: TilesQueryBounds;
  tiles: Tile[];
  stats: WallStats;
  wsEnabled?: boolean;
  avatars?: AvatarState[];
}

export interface CameraState {
  panX: number;
  panY: number;
  zoom: number;
}

export interface ArtistIdentity {
  id: string;
  displayName: string;
  token: string;
  recoveryCode?: string;
  lastDrewDate: string | null;
  dailyDrawCount: number;
  dailyLimit: number;
  hasDrawnBefore: boolean;
}

export interface ClaimResponse {
  x: number;
  y: number;
  lockedBy: string;
  lockExpiresAt: string;
  expiresInSeconds: number;
}

export interface SubmitResponse {
  tile: FilledTile;
  lastDrewDate: string;
  dailyDrawCount: number;
  dailyLimit: number;
  isFirstDrawing: boolean;
}

/**
 * Finds the nearest empty coordinate directly adjacent to existing artwork
 * (preferring vertical neighbors so drawings stay centered even on narrow phones)
 * without ever overlapping an occupied tile.
 */
export function findRecommendedFreeSpot(occupied: Set<string>): { x: number; y: number } {
  if (occupied.size === 0) return { x: 0, y: 0 };

  const hasAdjacentDrawing = (cx: number, cy: number) =>
    occupied.has(`${cx},${cy + 1}`) ||
    occupied.has(`${cx},${cy - 1}`) ||
    occupied.has(`${cx + 1},${cy}`) ||
    occupied.has(`${cx - 1},${cy}`);

  // If (0,0) is free and right beside at least one drawing, stay centered at (0,0)
  if (!occupied.has("0,0") && hasAdjacentDrawing(0, 0)) {
    return { x: 0, y: 0 };
  }

  // Prefer vertical neighbors (0, ±1) first so adjacent art stays centered on narrow mobile screens
  const preferredDirs: readonly [number, number][] = [
    [0, 1],
    [0, -1],
    [1, 0],
    [-1, 0],
  ];
  for (const [dx, dy] of preferredDirs) {
    if (!occupied.has(`${dx},${dy}`) && hasAdjacentDrawing(dx, dy)) return { x: dx, y: dy };
  }

  const ringCoords = (r: number): [number, number][] => {
    const coords: [number, number][] = [];
    for (let dx = -r; dx <= r; dx++) {
      coords.push([dx, r], [dx, -r]);
    }
    for (let dy = -r + 1; dy <= r - 1; dy++) {
      coords.push([r, dy], [-r, dy]);
    }
    return coords;
  };

  // Pass 1: nearest empty tile adjacent to an existing drawing
  for (let r = 1; r <= 48; r++) {
    for (const [rawX, rawY] of ringCoords(r)) {
      const x = rawX === 0 ? 0 : rawX;
      const y = rawY === 0 ? 0 : rawY;
      if (!occupied.has(`${x},${y}`) && hasAdjacentDrawing(x, y)) {
        return { x, y };
      }
    }
  }

  // Pass 2: if all drawings are far from (0,0), land directly beside the first occupied tile
  for (const key of occupied) {
    const [oxStr, oyStr] = key.split(",");
    const ox = Number(oxStr);
    const oy = Number(oyStr);
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) continue;
    for (const [dx, dy] of preferredDirs) {
      const x = ox + dx === 0 ? 0 : ox + dx;
      const y = oy + dy === 0 ? 0 : oy + dy;
      if (!occupied.has(`${x},${y}`)) return { x, y };
    }
  }

  // Fallback: any nearest empty tile from origin
  for (let r = 1; r <= 64; r++) {
    for (const [rawX, rawY] of ringCoords(r)) {
      const x = rawX === 0 ? 0 : rawX;
      const y = rawY === 0 ? 0 : rawY;
      if (!occupied.has(`${x},${y}`)) return { x, y };
    }
  }

  return { x: 0, y: 0 };
}

export interface TimelapseItem {
  id: string;
  x: number;
  y: number;
  artistId: string;
  artistName: string;
  imageUrl: string;
  createdAt: string;
  dhakaDate: string;
}

export interface TimelapseDayGroup {
  date: string;
  items: TimelapseItem[];
}

export interface TimelapseResponse {
  days: TimelapseDayGroup[];
  totalDrawings: number;
  totalArtists: number;
  theme?: WallTheme;
  timelapseEnabled?: boolean;
}

export type WallRealtimeEvent =
  | { type: "connected"; clients: number; avatars?: AvatarState[] }
  | { type: "presence_count"; clients: number }
  | { type: "tile_locked"; x: number; y: number; lockedBy: string; lockExpiresAt: string }
  | { type: "tile_unlocked"; x: number; y: number; stats?: WallStats }
  | { type: "tile_preview"; x: number; y: number; image: string; artistId?: string }
  | { type: "tile_filled"; tile: FilledTile; stats?: WallStats }
  | { type: "tile_hidden"; x: number; y: number; drawingId: string }
  | { type: "tile_reacted"; x: number; y: number; drawingId: string; reactions: ReactionCounts; stats?: WallStats }
  | { type: "tile_commented"; x: number; y: number; drawingId: string; comment: DrawingComment; commentCount: number }
  | { type: "comment_updated"; drawingId: string; comment: DrawingComment }
  | { type: "comment_deleted"; x?: number; y?: number; drawingId: string; commentId: string; commentCount: number }
  | { type: "daily_reset" }
  | { type: "wall_cleared" }
  | { type: "theme_changed"; theme: WallTheme }
  | { type: "timelapse_toggled"; enabled: boolean }
  | { type: "prompt_changed"; prompt: string | null }
  | { type: "limit_changed"; dailyLimit: number }
  | { type: "avatar_state"; avatar: AvatarState }
  | { type: "avatar_leave"; id: string }
  | { type: "batch"; events: WallRealtimeEvent[] };

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes?: number; duration?: number; last_row_id?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<unknown>;
}

export interface R2ObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  body: ReadableStream<Uint8Array>;
  httpMetadata?: { contentType?: string };
}

export interface R2Bucket {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream | string,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(key: string): Promise<void>;
}

export interface DurableObjectStub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  getByName?(name: string): DurableObjectStub;
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}

export interface AdminReportEntry {
  id: string;
  reason: string;
  reporterId: string;
  createdAt: string;
}

export interface AdminDrawingRow {
  id: string;
  x: number;
  y: number;
  artistId: string;
  artistName: string;
  imageUrl: string;
  isHidden: boolean;
  createdAt: string;
  reportCount: number;
  reports: AdminReportEntry[];
}

export interface AdminLockRow {
  x: number;
  y: number;
  lockedBy: string;
  artistName: string;
  lockExpiresAt: string;
}

export interface AdminOverviewResponse {
  theme: WallTheme;
  dailyPrompt?: string | null;
  dailyLimit: number;
  timelapseEnabled?: boolean;
  stats: {
    totalDrawings: number;
    hiddenDrawings: number;
    totalArtists: number;
    todayDrawings: number;
    activeLocks: number;
    totalReports: number;
    todayDhaka: string;
  };
  drawings: AdminDrawingRow[];
  activeLocks: AdminLockRow[];
}

export interface CloudflareEnv {
  DB?: D1Database;
  TILES_BUCKET?: R2Bucket;
  WALL_ROOM?: DurableObjectNamespace;
  R2_PUBLIC_URL?: string;
  ADMIN_SECRET?: string;
}

export interface PagesEventContext {
  request: Request;
  env: CloudflareEnv;
  waitUntil: (promise: Promise<unknown>) => void;
  params: Record<string, string | string[]>;
}

// --- Wall geometry & viewport math ---

export const TILE_SIZE = 192;
export const TILE_GAP = 0; // Flush seamless wall with zero card gaps
export const TILE_PITCH = TILE_SIZE;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
export const DEFAULT_ZOOM = 1;
export const MAX_QUERY_SPAN = 160;
export const MAX_QUERY_AREA = 25600;

const INTEGER_PATTERN = /^-?\d+$/;
const BANGLA_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];

export function toBanglaDigits(value: number | string): string {
  return String(value).replace(/\d/g, (d) => BANGLA_DIGITS[Number(d)] ?? d);
}

const PLASTER_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 220 220">
    <rect width="220" height="220" fill="none"/>
    <ellipse cx="52" cy="48" rx="34" ry="22" fill="#DECDB8" fill-opacity="0.22"/>
    <ellipse cx="164" cy="144" rx="42" ry="26" fill="#E3D3BF" fill-opacity="0.2"/>
    <path d="M18 62 Q48 54 74 64 T112 58" stroke="#A6937C" stroke-opacity="0.16" stroke-width="1" fill="none"/>
    <path d="M132 184 Q158 174 188 186" stroke="#9C8770" stroke-opacity="0.14" stroke-width="0.9" fill="none"/>
    <path d="M92 22 L95 44 L91 58" stroke="#8C7761" stroke-opacity="0.12" stroke-width="0.8" fill="none"/>
    <circle cx="28" cy="24" r="1.4" fill="#8B7963" fill-opacity="0.14"/>
    <circle cx="84" cy="14" r="1" fill="#5D4E3D" fill-opacity="0.11"/>
    <circle cx="148" cy="36" r="1.5" fill="#A49078" fill-opacity="0.13"/>
    <circle cx="38" cy="124" r="1.2" fill="#6F5E4B" fill-opacity="0.1"/>
    <circle cx="114" cy="106" r="1.7" fill="#8C7A65" fill-opacity="0.14"/>
    <circle cx="182" cy="82" r="1.1" fill="#5D4E3D" fill-opacity="0.11"/>
    <circle cx="62" cy="188" r="1.4" fill="#9E8B74" fill-opacity="0.12"/>
    <circle cx="126" cy="160" r="1.1" fill="#6E5D4B" fill-opacity="0.11"/>
  </svg>`,
)}")`;

const BRICK_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="90" viewBox="0 0 180 90">
    <rect width="180" height="90" fill="#CFC1AE"/>
    <g>
      <rect x="2" y="2" width="85" height="40" rx="2" fill="#EEE2D3"/>
      <path d="M2 41 H87 M86 2 V42" stroke="#BDAE99" stroke-width="1.5"/>
      <path d="M2 3 H86" stroke="#FAF4EC" stroke-opacity="0.8" stroke-width="1"/>
      <rect x="92" y="2" width="85" height="40" rx="2" fill="#E6D8C6"/>
      <path d="M92 41 H177 M176 2 V42" stroke="#BDAE99" stroke-width="1.5"/>
      <path d="M92 3 H176" stroke="#FAF4EC" stroke-opacity="0.7" stroke-width="1"/>
      <rect x="-43" y="47" width="85" height="40" rx="2" fill="#E9DCCB"/>
      <rect x="47" y="47" width="85" height="40" rx="2" fill="#F0E5D7"/>
      <path d="M47 86 H132 M131 47 V87" stroke="#BDAE99" stroke-width="1.5"/>
      <path d="M47 48 H131" stroke="#FAF4EC" stroke-opacity="0.75" stroke-width="1"/>
      <rect x="137" y="47" width="85" height="40" rx="2" fill="#E5D7C5"/>
    </g>
    <circle cx="28" cy="18" r="1.3" fill="#8C745D" fill-opacity="0.18"/>
    <circle cx="132" cy="24" r="1.5" fill="#78604B" fill-opacity="0.15"/>
    <circle cx="88" cy="64" r="1.4" fill="#8C745D" fill-opacity="0.16"/>
  </svg>`,
)}")`;

const TERRACOTTA_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="90" viewBox="0 0 180 90">
    <rect width="180" height="90" fill="#B59F8E"/>
    <rect x="2.5" y="2.5" width="84" height="39" rx="2" fill="#D59A84"/>
    <rect x="92.5" y="2.5" width="84" height="39" rx="2" fill="#CC8E77"/>
    <rect x="-42.5" y="47.5" width="84" height="39" rx="2" fill="#CE927B"/>
    <rect x="47.5" y="47.5" width="84" height="39" rx="2" fill="#D9A18B"/>
    <rect x="137.5" y="47.5" width="84" height="39" rx="2" fill="#C98972"/>
    <path d="M2.5 40 H86.5 M92.5 40 H176.5 M47.5 85 H131.5" stroke="#8F5744" stroke-opacity="0.4" stroke-width="1.4"/>
    <path d="M2.5 3.5 H85.5 M92.5 3.5 H175.5 M47.5 48.5 H130.5" stroke="#ECC6B5" stroke-opacity="0.45" stroke-width="1"/>
    <ellipse cx="42" cy="20" rx="14" ry="5" fill="#F2E2D5" fill-opacity="0.16"/>
    <ellipse cx="144" cy="68" rx="12" ry="4" fill="#6E3B2B" fill-opacity="0.1"/>
  </svg>`,
)}")`;

const CONCRETE_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160">
    <rect width="240" height="160" fill="#DFDDD6"/>
    <path d="M0 159 H240 M239 0 V160" stroke="#BEB9AE" stroke-width="1.5"/>
    <path d="M0 1 H240" stroke="#EFECE6" stroke-width="1"/>
    <circle cx="32" cy="32" r="4" fill="#B8B3A7" stroke="#9E998D" stroke-width="0.8"/>
    <circle cx="208" cy="32" r="4" fill="#B8B3A7" stroke="#9E998D" stroke-width="0.8"/>
    <circle cx="32" cy="128" r="4" fill="#B8B3A7" stroke="#9E998D" stroke-width="0.8"/>
    <circle cx="208" cy="128" r="4" fill="#B8B3A7" stroke="#9E998D" stroke-width="0.8"/>
    <ellipse cx="110" cy="76" rx="46" ry="22" fill="#CFCBC2" fill-opacity="0.28"/>
    <circle cx="72" cy="48" r="1.4" fill="#6B6A66" fill-opacity="0.14"/>
    <circle cx="144" cy="104" r="1.5" fill="#52514E" fill-opacity="0.12"/>
    <circle cx="176" cy="54" r="1.1" fill="#6B6A66" fill-opacity="0.14"/>
  </svg>`,
)}")`;

const MARBLE_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">
    <rect width="240" height="240" fill="#F3F1EC"/>
    <path d="M0 239 H240 M239 0 V240" stroke="#DCD7CE" stroke-width="1.2"/>
    <path d="M-10 42 Q58 68 112 38 T250 74" stroke="#C9C1B4" stroke-opacity="0.45" stroke-width="1.3" fill="none"/>
    <path d="M18 190 Q96 144 166 172 T248 128" stroke="#D3CBC0" stroke-opacity="0.5" stroke-width="1" fill="none"/>
    <path d="M84 12 Q122 86 96 154 T142 246" stroke="#C2B9AC" stroke-opacity="0.3" stroke-width="0.9" fill="none"/>
  </svg>`,
)}")`;

const WOOD_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200" viewBox="0 0 160 200">
    <rect width="160" height="200" fill="#DFC8AA"/>
    <rect x="1" y="0" width="51" height="200" fill="#E6D2B8"/>
    <rect x="54" y="0" width="51" height="200" fill="#DFC7A9"/>
    <rect x="107" y="0" width="52" height="200" fill="#E8D6BE"/>
    <path d="M52.5 0 V200 M105.5 0 V200 M159 0 V200" stroke="#B79A77" stroke-width="1.6"/>
    <path d="M16 0 Q24 80 14 200 M36 0 Q29 100 38 200" stroke="#BD9E7A" stroke-opacity="0.35" stroke-width="1" fill="none"/>
    <path d="M72 0 Q82 95 69 200 M92 0 Q86 110 95 200" stroke="#B2916C" stroke-opacity="0.32" stroke-width="1" fill="none"/>
    <path d="M124 0 Q134 75 122 200 M144 0 Q139 125 147 200" stroke="#BD9E7A" stroke-opacity="0.35" stroke-width="1" fill="none"/>
  </svg>`,
)}")`;

const SANDSTONE_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120">
    <rect width="240" height="120" fill="#D5C1A1"/>
    <rect x="2" y="2" width="116" height="55" rx="2" fill="#ECDEC7"/>
    <rect x="122" y="2" width="116" height="55" rx="2" fill="#E5D5BA"/>
    <rect x="-58" y="62" width="116" height="55" rx="2" fill="#E8D8BE"/>
    <rect x="62" y="62" width="116" height="55" rx="2" fill="#EFE2CE"/>
    <rect x="182" y="62" width="116" height="55" rx="2" fill="#E4D2B5"/>
    <path d="M2 56 H118 M122 56 H238 M62 116 H178" stroke="#BBA483" stroke-width="1.4"/>
    <path d="M2 3 H118 M122 3 H238 M62 63 H178" stroke="#F8F1E5" stroke-opacity="0.7" stroke-width="1"/>
    <circle cx="38" cy="24" r="1.4" fill="#A08560" fill-opacity="0.22"/>
    <circle cx="168" cy="34" r="1.5" fill="#8C714E" fill-opacity="0.2"/>
    <circle cx="104" cy="92" r="1.6" fill="#A08560" fill-opacity="0.2"/>
  </svg>`,
)}")`;

const SLATE_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="140" viewBox="0 0 220 140">
    <rect width="220" height="140" fill="#B5BCC6"/>
    <rect x="2" y="2" width="106" height="42" rx="1.5" fill="#D3D8E0"/>
    <rect x="112" y="2" width="106" height="42" rx="1.5" fill="#C9CFD8"/>
    <rect x="-34" y="48" width="90" height="42" rx="1.5" fill="#CDD3DC"/>
    <rect x="60" y="48" width="110" height="42" rx="1.5" fill="#D7DCE4"/>
    <rect x="174" y="48" width="80" height="42" rx="1.5" fill="#C6CCD5"/>
    <rect x="2" y="94" width="136" height="42" rx="1.5" fill="#CED4DD"/>
    <rect x="142" y="94" width="76" height="42" rx="1.5" fill="#D5DAE2"/>
    <path d="M12 18 L92 14 M124 28 L202 22 M76 74 L156 68 M18 118 L124 114" stroke="#F4F6F9" stroke-opacity="0.38" stroke-width="1"/>
    <path d="M16 32 L98 29 M132 14 L208 11 M68 62 L148 58" stroke="#8C95A3" stroke-opacity="0.32" stroke-width="1"/>
  </svg>`,
)}")`;

const MOSAIC_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
    <rect width="144" height="144" fill="#CFCAC0"/>
    <rect x="2" y="2" width="68" height="68" rx="3" fill="#F2EFE8"/>
    <rect x="74" y="2" width="68" height="68" rx="3" fill="#EBE7DF"/>
    <rect x="2" y="74" width="68" height="68" rx="3" fill="#ECE9E1"/>
    <rect x="74" y="74" width="68" height="68" rx="3" fill="#F4F1EB"/>
    <path d="M4 4 H68 M76 4 H140 M4 76 H68 M76 76 H140" stroke="#FFFFFF" stroke-opacity="0.82" stroke-width="1.3"/>
    <path d="M4 68 H68 M76 68 H140 M4 140 H68 M76 140 H140" stroke="#BDB7AC" stroke-opacity="0.7" stroke-width="1.2"/>
  </svg>`,
)}")`;

const BAMBOO_SVG_URI = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
    <rect width="128" height="128" fill="#C9AD7E"/>
    <g stroke="#9D7E4E" stroke-width="1.2">
      <rect x="2" y="2" width="60" height="28" rx="3" fill="#EBD7B4"/>
      <rect x="66" y="2" width="28" height="60" rx="3" fill="#E1C99F"/>
      <rect x="98" y="2" width="28" height="60" rx="3" fill="#EAD6B3"/>
      <rect x="2" y="34" width="60" height="28" rx="3" fill="#E3CB9F"/>
      <rect x="2" y="66" width="28" height="60" rx="3" fill="#EBD7B4"/>
      <rect x="34" y="66" width="28" height="60" rx="3" fill="#E2CAA0"/>
      <rect x="66" y="66" width="60" height="28" rx="3" fill="#EDD9B7"/>
      <rect x="66" y="98" width="60" height="28" rx="3" fill="#E3CBA2"/>
    </g>
    <path d="M6 12 H58 M6 44 H58 M70 76 H122 M70 108 H122" stroke="#F8ECD4" stroke-opacity="0.55" stroke-width="1"/>
  </svg>`,
)}")`;

interface WallSurfaceSpec {
  backgroundColor: string;
  patternImage: string;
  vignetteImage: string | null;
  baseW: number;
  baseH: number;
  minStep?: number;
  roundSteps?: boolean;
}

const WALL_SURFACE_SPECS: Record<WallTheme, WallSurfaceSpec> = {
  brick: {
    backgroundColor: "#E8DDD0",
    patternImage: BRICK_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 25%, rgba(255,255,255,0.22), rgba(31,36,48,0.06) 80%)",
    baseW: 180,
    baseH: 90,
    roundSteps: true,
  },
  terracotta: {
    backgroundColor: "#E6CBBF",
    patternImage: TERRACOTTA_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 20%, rgba(255,244,230,0.22), rgba(56,28,18,0.12) 85%)",
    baseW: 180,
    baseH: 90,
    roundSteps: true,
  },
  concrete: {
    backgroundColor: "#DFDDD6",
    patternImage: CONCRETE_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 25%, rgba(255,255,255,0.24), rgba(31,36,48,0.08) 85%)",
    baseW: 240,
    baseH: 160,
    roundSteps: true,
  },
  marble: {
    backgroundColor: "#F3F1EC",
    patternImage: MARBLE_SVG_URI,
    vignetteImage: "radial-gradient(circle at 45% 20%, rgba(255,255,255,0.45), rgba(31,36,48,0.04) 85%)",
    baseW: 240,
    baseH: 240,
    roundSteps: true,
  },
  wood: {
    backgroundColor: "#E7D5BE",
    patternImage: WOOD_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 22%, rgba(255,248,236,0.25), rgba(62,40,18,0.1) 85%)",
    baseW: 160,
    baseH: 200,
    roundSteps: true,
  },
  sandstone: {
    backgroundColor: "#E9D9C0",
    patternImage: SANDSTONE_SVG_URI,
    vignetteImage: "radial-gradient(circle at 46% 24%, rgba(255,250,238,0.28), rgba(74,54,28,0.08) 85%)",
    baseW: 240,
    baseH: 120,
    roundSteps: true,
  },
  slate: {
    backgroundColor: "#CFD4DC",
    patternImage: SLATE_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 24%, rgba(255,255,255,0.22), rgba(24,30,40,0.12) 85%)",
    baseW: 220,
    baseH: 140,
    roundSteps: true,
  },
  mosaic: {
    backgroundColor: "#EAE7E0",
    patternImage: MOSAIC_SVG_URI,
    vignetteImage: "radial-gradient(circle at 48% 20%, rgba(255,255,255,0.34), rgba(31,36,48,0.05) 85%)",
    baseW: 144,
    baseH: 144,
    roundSteps: true,
  },
  bamboo: {
    backgroundColor: "#E8D4B0",
    patternImage: BAMBOO_SVG_URI,
    vignetteImage: "radial-gradient(circle at 50% 22%, rgba(255,248,230,0.26), rgba(72,52,22,0.1) 85%)",
    baseW: 128,
    baseH: 128,
    roundSteps: true,
  },
  playful: {
    backgroundColor: "#FFF7E8",
    patternImage: "radial-gradient(circle, rgba(31,36,48,0.08) 1.25px, transparent 1.25px)",
    vignetteImage: null,
    baseW: 32,
    baseH: 32,
    minStep: 16,
  },
  plaster: {
    backgroundColor: "#EFE5D8",
    patternImage: PLASTER_SVG_URI,
    vignetteImage: "radial-gradient(circle at 38% 18%, rgba(255,255,255,0.38), rgba(65,48,30,0.06) 80%)",
    baseW: 220,
    baseH: 220,
    minStep: 110,
    roundSteps: true,
  },
};

export function getWallPatternMetrics(
  theme: WallTheme,
  zoom: number = 1,
): {
  backgroundColor: string;
  patternImage: string;
  vignetteImage: string | null;
  repeatW: number;
  repeatH: number;
} {
  const z = clampZoom(zoom);
  const spec = WALL_SURFACE_SPECS[theme] ?? WALL_SURFACE_SPECS.plaster;
  const rawW = spec.roundSteps ? Math.round(spec.baseW * z) : spec.baseW * z;
  const rawH = spec.roundSteps ? Math.round(spec.baseH * z) : spec.baseH * z;
  const repeatW = spec.minStep ? Math.max(spec.minStep, rawW) : Math.max(8, rawW);
  const repeatH = spec.minStep ? Math.max(spec.minStep, rawH) : Math.max(8, rawH);
  return {
    backgroundColor: spec.backgroundColor,
    patternImage: spec.patternImage,
    vignetteImage: spec.vignetteImage,
    repeatW,
    repeatH,
  };
}

export function getWallSurfaceStyle(
  theme: WallTheme,
  zoom: number = 1,
  panX: number = 0,
  panY: number = 0,
): {
  backgroundColor: string;
  backgroundImage: string;
  backgroundSize: string;
  backgroundPosition: string;
} {
  const metrics = getWallPatternMetrics(theme, zoom);
  const pos = `calc(50% + ${panX}px) calc(50% + ${panY}px)`;
  if (!metrics.vignetteImage) {
    return {
      backgroundColor: metrics.backgroundColor,
      backgroundImage: metrics.patternImage,
      backgroundSize: `${metrics.repeatW}px ${metrics.repeatH}px`,
      backgroundPosition: pos,
    };
  }
  return {
    backgroundColor: metrics.backgroundColor,
    backgroundImage: `${metrics.patternImage}, ${metrics.vignetteImage}`,
    backgroundSize: `${metrics.repeatW}px ${metrics.repeatH}px, 100% 100%`,
    backgroundPosition: `${pos}, 0 0`,
  };
}

function normZero(n: number): number {
  return n === 0 ? 0 : n;
}

const DHAKA_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Dhaka",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function getDhakaDateString(date: Date = new Date()): string {
  return DHAKA_DATE_FORMATTER.format(date);
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function cameraForTile(tx: number, ty: number, zoom: number = DEFAULT_ZOOM): CameraState {
  const z = clampZoom(zoom);
  return {
    panX: normZero(-tx * TILE_PITCH * z),
    panY: normZero(-ty * TILE_PITCH * z),
    zoom: z,
  };
}

export function zoomAtScreenPoint(
  camera: CameraState,
  nextZoom: number,
  pointX: number,
  pointY: number,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  const prevZoom = clampZoom(camera.zoom);
  const z = clampZoom(nextZoom);
  const worldX = (pointX - viewportWidth / 2 - camera.panX) / prevZoom;
  const worldY = (pointY - viewportHeight / 2 - camera.panY) / prevZoom;
  return {
    panX: normZero(pointX - viewportWidth / 2 - worldX * z),
    panY: normZero(pointY - viewportHeight / 2 - worldY * z),
    zoom: z,
  };
}

function clampSpan(minVal: number, maxVal: number): [number, number] {
  if (maxVal - minVal + 1 <= MAX_QUERY_SPAN) return [normZero(minVal), normZero(maxVal)];
  const mid = Math.round((minVal + maxVal) / 2);
  const min = mid - Math.floor((MAX_QUERY_SPAN - 1) / 2);
  return [normZero(min), normZero(min + MAX_QUERY_SPAN - 1)];
}

export function getVisibleTileBounds(
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number,
  overscan: number = 1,
): TilesQueryBounds {
  const z = clampZoom(camera.zoom);
  const w = Math.max(0, viewportWidth);
  const h = Math.max(0, viewportHeight);
  const pad = Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : 1;

  const worldMinX = (-w / 2 - camera.panX) / z;
  const worldMaxX = (w / 2 - camera.panX) / z;
  const worldMinY = (-h / 2 - camera.panY) / z;
  const worldMaxY = (h / 2 - camera.panY) / z;

  const [minX, maxX] = clampSpan(
    Math.floor((worldMinX + TILE_SIZE / 2) / TILE_PITCH) - pad,
    Math.floor((worldMaxX + TILE_SIZE / 2) / TILE_PITCH) + pad,
  );
  const [minY, maxY] = clampSpan(
    Math.floor((worldMinY + TILE_SIZE / 2) / TILE_PITCH) - pad,
    Math.floor((worldMaxY + TILE_SIZE / 2) / TILE_PITCH) + pad,
  );

  return { minX, maxX, minY, maxY };
}

export function parseCenterCoords(
  params: URLSearchParams | { x?: string | null; y?: string | null },
): { x: number; y: number; hasExplicitCenter: boolean } {
  const isSearchParams = typeof (params as URLSearchParams).get === "function";
  const rawX = isSearchParams ? (params as URLSearchParams).get("x") : (params as { x?: string | null }).x ?? null;
  const rawY = isSearchParams ? (params as URLSearchParams).get("y") : (params as { y?: string | null }).y ?? null;

  if (typeof rawX !== "string" || typeof rawY !== "string" || !INTEGER_PATTERN.test(rawX) || !INTEGER_PATTERN.test(rawY)) {
    return { x: 0, y: 0, hasExplicitCenter: false };
  }
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    return { x: 0, y: 0, hasExplicitCenter: false };
  }
  return { x: normZero(x), y: normZero(y), hasExplicitCenter: true };
}

export class TileCache {
  private tiles = new Map<string, Tile>();
  private tileTouchTimes = new Map<string, number>();
  private fetchedBounds: TilesQueryBounds[] = [];
  private _stats: WallStats | null = null;

  get stats(): WallStats | null {
    return this._stats;
  }

  isBoundsCovered(bounds: TilesQueryBounds): boolean {
    return this.fetchedBounds.some(
      (b) => b.minX <= bounds.minX && b.maxX >= bounds.maxX && b.minY <= bounds.minY && b.maxY >= bounds.maxY,
    );
  }

  getUncoveredBounds(bounds: TilesQueryBounds): TilesQueryBounds | null {
    if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY) return null;
    if (this.isBoundsCovered(bounds)) return null;
    return bounds;
  }

  mergeResponse(requestedBounds: TilesQueryBounds, response: TilesApiResponse, requestStartedAt = 0): void {
    const incomingKeys = new Set<string>();
    for (const tile of response.tiles) {
      const key = `${tile.x},${tile.y}`;
      incomingKeys.add(key);
      const existing = this.tiles.get(key);
      const touchedAfterRequest = requestStartedAt > 0 && (this.tileTouchTimes.get(key) ?? 0) > requestStartedAt;
      if (touchedAfterRequest && existing) {
        if (existing.status === "filled" && tile.status !== "filled") {
          continue;
        }
        if (existing.status === "locked" && tile.status === "locked") {
          this.tiles.set(key, {
            ...tile,
            previewImage: existing.previewImage ?? tile.previewImage,
          });
          continue;
        }
      }
      if (tile.status === "locked" && !tile.previewImage) {
        if (existing?.status === "locked" && existing.previewImage) {
          this.tiles.set(key, { ...tile, previewImage: existing.previewImage });
          continue;
        }
      }
      this.tiles.set(key, tile);
    }

    for (const [key, tile] of this.tiles.entries()) {
      if (
        tile.x >= requestedBounds.minX &&
        tile.x <= requestedBounds.maxX &&
        tile.y >= requestedBounds.minY &&
        tile.y <= requestedBounds.maxY &&
        !incomingKeys.has(key)
      ) {
        // Keep tiles locked/filled via WebSocket while an older viewport HTTP fetch was in flight
        if (requestStartedAt > 0 && (this.tileTouchTimes.get(key) ?? 0) > requestStartedAt) {
          continue;
        }
        this.tiles.delete(key);
      }
    }

    this._stats = response.stats;

    if (!this.isBoundsCovered(requestedBounds)) {
      this.fetchedBounds = this.fetchedBounds.filter(
        (b) =>
          !(
            requestedBounds.minX <= b.minX &&
            requestedBounds.maxX >= b.maxX &&
            requestedBounds.minY <= b.minY &&
            requestedBounds.maxY >= b.maxY
          ),
      );
      this.fetchedBounds.push(requestedBounds);
      if (this.fetchedBounds.length > 64) {
        this.fetchedBounds.shift();
      }
    }
  }

  upsertTile(tile: Tile): void {
    const key = `${tile.x},${tile.y}`;
    this.tileTouchTimes.set(key, Date.now());
    if (tile.status === "locked" && !tile.previewImage) {
      const existing = this.tiles.get(key);
      if (existing?.status === "locked" && existing.previewImage) {
        this.tiles.set(key, { ...tile, previewImage: existing.previewImage });
        return;
      }
    }
    this.tiles.set(key, tile);
  }

  updateLockedPreview(x: number, y: number, image: string): void {
    const key = `${x},${y}`;
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") return;
    this.tileTouchTimes.set(key, Date.now());
    if (existing?.status === "locked") {
      this.tiles.set(key, { ...existing, previewImage: image });
    } else {
      this.tiles.set(key, { id: key, x, y, status: "locked", previewImage: image });
    }
  }

  removeTile(x: number, y: number): void {
    const key = `${x},${y}`;
    this.tileTouchTimes.set(key, Date.now());
    this.tiles.delete(key);
  }

  markTileHidden(x: number, y: number): void {
    const key = `${x},${y}`;
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") {
      this.tiles.set(key, { ...existing, isHidden: true });
    }
  }

  updateTileReactions(x: number, y: number, reactions: ReactionCounts): void {
    const key = `${x},${y}`;
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") {
      this.tiles.set(key, { ...existing, reactions });
    }
  }

  updateTileCommentCount(x: number, y: number, commentCount: number): void {
    const key = `${x},${y}`;
    const existing = this.tiles.get(key);
    if (existing?.status === "filled") {
      this.tiles.set(key, { ...existing, commentCount });
    }
  }

  private isExpiredLock(tile: Tile, nowMs: number): boolean {
    if (tile.status !== "locked" || !tile.lockExpiresAt) return false;
    const exp = Date.parse(tile.lockExpiresAt);
    return Number.isFinite(exp) && exp <= nowMs;
  }

  pruneExpiredLocks(nowMs: number = Date.now()): boolean {
    let changed = false;
    for (const [key, tile] of this.tiles.entries()) {
      if (this.isExpiredLock(tile, nowMs)) {
        this.tiles.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  updateArtistName(artistId: string, displayName: string): number {
    let updated = 0;
    for (const [key, tile] of this.tiles.entries()) {
      if (tile.status === "filled" && tile.artistId === artistId && tile.artistName !== displayName) {
        this.tiles.set(key, { ...tile, artistName: displayName });
        updated++;
      }
    }
    return updated;
  }

  getTile(x: number, y: number): Tile | undefined {
    const key = `${x},${y}`;
    const tile = this.tiles.get(key);
    if (tile && this.isExpiredLock(tile, Date.now())) {
      this.tiles.delete(key);
      return undefined;
    }
    return tile;
  }

  getTilesInBounds(bounds: TilesQueryBounds): Tile[] {
    if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY) return [];
    const nowMs = Date.now();
    const result: Tile[] = [];
    for (const [key, tile] of this.tiles.entries()) {
      if (this.isExpiredLock(tile, nowMs)) {
        this.tiles.delete(key);
        continue;
      }
      if (tile.x >= bounds.minX && tile.x <= bounds.maxX && tile.y >= bounds.minY && tile.y <= bounds.maxY) {
        result.push(tile);
      }
    }
    return result;
  }

  clear(): void {
    this.tiles.clear();
    this.tileTouchTimes.clear();
    this.fetchedBounds = [];
    this._stats = null;
  }
}

// --- Studio drawing helpers ---

export type StudioTool = "brush" | "eraser" | "fill" | "eyedropper" | "line" | "rect" | "circle" | "triangle" | "text" | "stamp";

export const FUN_STAMPS: readonly string[] = ["❤️", "⭐", "🌸", "🔥", "😂", "✨", "☀️", "🎨"];

export const CANVAS_SIZE = 512;
export const MAX_HISTORY_STEPS = 40;
export const STUDIO_DURATION_SECONDS = 300; // 5 minutes to draw freely

export const CURATED_COLORS: readonly { hex: string; label: string }[] = [
  { hex: "#1F2430", label: "কালি কালো" },
  { hex: "#FFFFFF", label: "সাদা" },
  { hex: "#FF6B4A", label: "কোরাল" },
  { hex: "#FFC53D", label: "হলুদ" },
  { hex: "#0E9594", label: "টিল" },
  { hex: "#2A9D8F", label: "সবুজ" },
  { hex: "#3B82F6", label: "আকাশী" },
  { hex: "#7C6CF0", label: "বেগুনি" },
  { hex: "#EC4899", label: "গোলাপি" },
  { hex: "#B45309", label: "মাটি বাদামি" },
  { hex: "#F97316", label: "কমলা" },
  { hex: "#94A3B8", label: "ধূসর" },
];

export function hexToRgba(hex: string, alpha255: number = 255): [number, number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((ch) => ch + ch)
          .join("")
      : clean.padEnd(6, "0").slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return [r, g, b, Math.max(0, Math.min(255, Math.round(alpha255)))];
}

export function floodFillPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  startX: number,
  startY: number,
  fillRgba: [number, number, number, number],
  tolerance: number = 28,
): boolean {
  const sx = Math.floor(startX);
  const sy = Math.floor(startY);
  if (sx < 0 || sx >= width || sy < 0 || sy >= height) return false;

  const startIdx = (sy * width + sx) * 4;
  const targetR = data[startIdx];
  const targetG = data[startIdx + 1];
  const targetB = data[startIdx + 2];
  const targetA = data[startIdx + 3];

  const [fillR, fillG, fillB, fillA] = fillRgba;
  if (
    Math.abs(targetR - fillR) <= 2 &&
    Math.abs(targetG - fillG) <= 2 &&
    Math.abs(targetB - fillB) <= 2 &&
    Math.abs(targetA - fillA) <= 2
  ) {
    return false;
  }

  const matchesTarget = (idx: number) =>
    Math.abs(data[idx] - targetR) <= tolerance &&
    Math.abs(data[idx + 1] - targetG) <= tolerance &&
    Math.abs(data[idx + 2] - targetB) <= tolerance &&
    Math.abs(data[idx + 3] - targetA) <= tolerance;

  const setPixel = (idx: number) => {
    data[idx] = fillR;
    data[idx + 1] = fillG;
    data[idx + 2] = fillB;
    data[idx + 3] = fillA;
  };

  const visited = new Uint8Array(width * height);
  const stack: number[] = [sx, sy];
  let changed = false;

  while (stack.length > 0) {
    const y = stack.pop()!;
    const x = stack.pop()!;

    let lx = x;
    while (lx >= 0 && !visited[y * width + lx] && matchesTarget((y * width + lx) * 4)) {
      lx--;
    }
    lx++;

    let rx = x;
    while (rx < width && !visited[y * width + rx] && matchesTarget((y * width + rx) * 4)) {
      rx++;
    }
    rx--;

    let spanAbove = false;
    let spanBelow = false;

    for (let cx = lx; cx <= rx; cx++) {
      const pIdx = y * width + cx;
      visited[pIdx] = 1;
      setPixel(pIdx * 4);
      changed = true;

      if (y > 0) {
        const upP = (y - 1) * width + cx;
        const upMatch = !visited[upP] && matchesTarget(upP * 4);
        if (!spanAbove && upMatch) {
          stack.push(cx, y - 1);
          spanAbove = true;
        } else if (spanAbove && !upMatch) {
          spanAbove = false;
        }
      }

      if (y < height - 1) {
        const downP = (y + 1) * width + cx;
        const downMatch = !visited[downP] && matchesTarget(downP * 4);
        if (!spanBelow && downMatch) {
          stack.push(cx, y + 1);
          spanBelow = true;
        } else if (spanBelow && !downMatch) {
          spanBelow = false;
        }
      }
    }
  }

  return changed;
}

export function drawShapeOnContext(
  ctx: CanvasRenderingContext2D,
  shape: "line" | "rect" | "circle" | "triangle",
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  options: { color: string; lineWidth: number; opacity: number; filled: boolean },
): void {
  ctx.save();
  ctx.globalAlpha = options.opacity;
  ctx.strokeStyle = options.color;
  ctx.fillStyle = options.color;
  ctx.lineWidth = options.lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const minX = Math.min(x0, x1);
  const minY = Math.min(y0, y1);
  const w = Math.abs(x1 - x0);
  const h = Math.abs(y1 - y0);

  if (shape === "line") {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  } else if (shape === "rect") {
    if (options.filled) {
      ctx.fillRect(minX, minY, w, h);
    } else {
      ctx.strokeRect(minX, minY, w, h);
    }
  } else if (shape === "circle") {
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const rx = Math.max(1, w / 2);
    const ry = Math.max(1, h / 2);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    if (options.filled) {
      ctx.fill();
    } else {
      ctx.stroke();
    }
  } else if (shape === "triangle") {
    const topX = (x0 + x1) / 2;
    const topY = minY;
    const bottomY = minY + h;
    ctx.beginPath();
    ctx.moveTo(topX, topY);
    ctx.lineTo(minX + w, bottomY);
    ctx.lineTo(minX, bottomY);
    ctx.closePath();
    if (options.filled) {
      ctx.fill();
    } else {
      ctx.stroke();
    }
  }

  ctx.restore();
}

const PENCIL_CHARACTER_COLORS = [
  "#FF6B4A",
  "#0E9594",
  "#E09F1F",
  "#6C5CE7",
  "#E84393",
  "#2D7FF9",
  "#00A878",
  "#D63031",
];

/**
 * Deterministic playful pencil color derived from artist id.
 */
export function getPencilColorForId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return PENCIL_CHARACTER_COLORS[hash % PENCIL_CHARACTER_COLORS.length]!;
}
