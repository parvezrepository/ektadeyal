<div align="center">

![একটা দেয়াল · Ekta Deyal — Infinite Collaborative Drawing Wall Showcase](./docs/ekta-deyal-banner.png)

# একটা দেয়াল · Ekta Deyal

**One infinite collaborative drawing wall for everyone.**  
Open the link, pick any empty spot on a shared wall, draw together in real time, walk around as pencil avatars with live proximity chat, and leave your art forever.

[![Next.js 15](https://img.shields.io/badge/Next.js-15_App_Router-1F2430?style=for-the-badge&logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-0E9594?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4-FF6B4A?style=for-the-badge&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare-Pages_+_D1_+_R2_+_DO-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/)

[Live Demo (`ekta-deyal.pages.dev`)](#cloudflare-deployment-free-tier) · [Features](#features) · [Architecture](#architecture) · [Local Development](#local-development) · [API Reference](#api-routes)

</div>

---

## What is Ekta Deyal?

**Ekta Deyal** (*"একটা দেয়াল"* — One Wall) is an open, borderless, infinitely expandable collaborative mural canvas designed to run completely on **Cloudflare's free tier** (or any Node.js / cPanel / Linux host).

- **No Login Wall:** Open the site and see the live wall immediately—even new visitors land on an open, drawable area near the artwork without blocking popups or registration.
- **One Shared Mural:** Seamless flush tiles (`TILE_SIZE = 192px`, zero gaps) expand outward infinitely in every direction from `(0, 0)`.
- **5-Minute Drawing Studio:** Claim any free spot with atomic server locking (`90s` lock / `300s` studio timer), draw on a `512×512` transparent canvas with live stroke preview broadcast to nearby viewers, and post permanently to the wall (`5` drawings/artist/day, resetting automatically at `00:00 Asia/Dhaka`).
- **Multiplayer Avatars & Chat:** Toggle character mode to walk/sprint across the wall as an animated pencil avatar, display custom Bangla/English names, react with emojis, and send proximity chat messages that float for `10s` before fading.
- **No-Password Recovery Identity:** Anonymous artists automatically receive a browser-local token and a human-safe `DEYAL-XXXX-XXXX` recovery code (only SHA-256 hashes live in D1) to restore their identity anywhere.

---

## Visual Preview

| Live Wall · Walking Avatars & Live Chat | 5-Minute Drawing Studio | Timelapse Growth & Themes |
| :---: | :---: | :---: |
| ![Live Collaborative Wall](./docs/screenshots/wall.png) | ![Interactive Drawing Studio](./docs/screenshots/studio.png) | ![Timelapse Replay](./docs/screenshots/timelapse.png) |

---

## Features

### 1. Seamless Infinite Wall (`/`)
- Smooth mouse drag & touch pan + wheel/pinch zoom (`0.25x` to `4x`), plus interactive **3D perspective tilt mode** and viewport-based tile caching (`?minX&maxX&minY&maxY`).
- Optional **ghost neighbor preview** inside the studio so your artwork blends smoothly across adjacent drawings.
- Click any finished artwork to open the detail sheet with artwork title/caption, artist name, `❤️` / `🔥` / `😂` reactions, **Hall of Fame** (`🏆 সেরা`) tracking, shareable deep links (`/?x=5&y=-3`), printable postcard download, and abuse reporting.
- **11 Realistic Wall Textures:** `plaster` (default চুন-সুরকি), `brick`, `terracotta`, `concrete`, `sandstone`, `slate`, `mosaic`, `bamboo`, `marble`, `wood`, and `playful` cream—switchable live from `/admin` with instant broadcast to all connected browsers.

### 2. Full-Featured Drawing Studio (`src/components/DrawingStudio.tsx`)
- `512×512` transparent PNG canvas with `1x` / `2x` / `3x` detail zoom & touch palm rejection (ignores multi-touch accidental strokes while preventing page scroll).
- **Tools:** Brush (`B`), Eraser (`E`) with transparent live preview, Flood Fill (`F`), Line (`L`), Rectangle (`R`), Circle (`C`), Triangle, Text (`T`), and Stamp Stickers (`স্টিকার`), plus Outline/Filled shape toggle and optional drawing caption.
- **History & Shortcuts:** `30`-step Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`), `[` / `]` brush size adjustment, 12 curated palette swatches + full color picker, and auto-submit when the countdown reaches `0:00`.

### 3. Live Multiplayer Avatars, Proximity Chat & Real-Time Wall Sync
- Powered by the `WallRoom` Cloudflare Durable Object (`worker/wall-room.ts`) using the **WebSocket Hibernation API** and `60ms` event batching.
- Shows live in-progress brush previews while artists draw (`কেউ আঁকছে…`) and pops newly finished tiles into every connected client without refreshing.
- Automatic graceful fallback to **Server-Sent Events (`/api/events`)** and **10-second polling** on plain Node.js hosts or restricted networks.

### 4. Timelapse Replay (`/timelapse`) & Moderation Admin Panel (`/admin`)
- **`/timelapse`:** Replay the chronological growth of the wall with play/pause, speed controls (`1x`, `2x`, `5x`, `10x`), scrub slider, zoom controls, and the live wall theme.
- **`/admin`:** Protected strictly via the `ADMIN_SECRET` environment secret (returns `503 ADMIN_NOT_CONFIGURED` if unset—zero hardcoded passwords exist anywhere in code). Supports:
  - Switching across all **11 realistic wall themes** in real time
  - Setting or clearing the **Daily Drawing Prompt / Challenge**
  - Hiding, unhiding, or permanently deleting reported tiles (`3`-unique-reporter automatic threshold + manual triage)
  - Unlocking stale tile locks, resetting daily artist quotas anytime (`সবার লিমিট রিসেট`), or clearing/resetting the wall

---

## Architecture

```
Browser (Next.js App Router + Native Canvas + CSS Transform Camera)
   │
   ├── HTTP/REST (/api/*) ──▶ Cloudflare Pages Functions (functions/api/[[route]].ts)
   │                              ├── D1 SQLite (DB): artists, tiles, drawings, reactions,
   │                              │   reports, wall_settings, rate_limits, restore_attempts
   │                              └── R2 Bucket (TILES_BUCKET): {x}_{y}.png (<= 512x512 PNG)
   │
   └── WebSocket (/api/ws) ──▶ Companion Worker: WallRoom Durable Object (worker/wall-room.ts)
         │                     ├── Hibernation API + 60ms batched broadcast
         │                     ├── Live tile claim/submit/preview/theme/react events
         │                     └── Walking avatar positions (25s TTL) + chat bubbles (10s TTL)
         │
         └── Fallback when WS unavailable ──▶ SSE (/api/events) + 10s polling
```

### Tile Locking & Daily Quota Flow
1. `POST /api/tiles/claim`: Runs atomically in D1—checks `daily_draw_count < 5` for today's `Asia/Dhaka` date (`daily_draw_date`) and inserts/updates `(x, y)` only if `status = 'empty'` or an existing lock has expired. Simultaneous requests from two browsers guarantee only one winner.
2. `POST /api/tiles/submit`: Validates PNG signature, CRC32 chunks, dimensions (`<= 512×512`), and size (`<= 512 KB`), strips metadata (`tEXt`/`iTXt`/`zTXt`/`eXIf`), writes `{x}_{y}.png` to R2 (`ekta-deyal-tiles`), marks the tile `filled` permanently, increments `daily_draw_count`, and broadcasts `tile_filled` via `WallRoom`.

---

## Project Structure

```text
├── functions/
│   ├── _middleware.ts            # Security headers on Pages Functions responses
│   └── api/[[route]].ts          # Cloudflare Pages API catch-all entrypoint
├── migrations/
│   ├── 0001_init.sql             # artists, tiles, drawings, reports, rate_limits, restore_attempts
│   ├── 0002_daily_draw_count.sql # daily_draw_count & daily_draw_date (Asia/Dhaka quota)
│   ├── 0003_wall_settings.sql    # Persistent wall theme & daily prompt
│   └── 0004_social_features.sql  # Drawing titles/captions & emoji reactions
├── public/
│   ├── _headers                  # Cloudflare Pages HTTP security & cache headers
│   └── .htaccess                 # Apache/cPanel clean routes & compression rules
├── scripts/
│   ├── build-pages.mjs           # Builds static export into out/ while preserving Pages routes
│   ├── dev.mjs                   # Cross-host LAN dev server helper
│   └── seed.mjs                  # Optional local test seeder (pnpm/npm run seed)
├── src/
│   ├── app/
│   │   ├── page.tsx              # Main collaborative wall page
│   │   ├── timelapse/page.tsx    # Chronological wall timelapse replay
│   │   ├── admin/page.tsx        # Secret-protected moderation & theme console
│   │   ├── layout.tsx            # Fonts, metadataBase, OpenGraph & Twitter cards
│   │   ├── globals.css           # Neo-brutalist theme styles & animations
│   │   └── icon.svg              # SVG app icon
│   ├── components/
│   │   ├── WallShell.tsx         # Viewport camera, tile cache, avatars, chat & HUD
│   │   ├── DrawingStudio.tsx     # 512x512 studio, tools, shortcuts & auto-submit timer
│   │   └── TileDetailSheet.tsx   # Artwork sheet, reactions, report & postcard export
│   └── lib/
│       ├── wall.ts               # Shared types, wall math, SVG textures, studio pixel utils
│       └── server.ts             # API handlers, D1/R2/Memory store, PNG sanitizer & auth
├── worker/
│   ├── wall-room.ts              # WallRoom Durable Object (WebSocket Hibernation)
│   ├── wrangler.toml             # Companion Worker config (ekta-deyal-room)
│   └── types.d.ts
├── server.js                     # Standalone Node.js production server (cPanel / VPS)
├── wrangler.toml                 # Cloudflare Pages + D1 + R2 + DO bindings
└── tests/                        # Vitest unit/API tests + Playwright E2E suite
```

---

## Local Development

```bash
# 1. Install dependencies
npm install

# 2. Optional: configure local admin password in .env.local (never commit this file)
cp .env.example .env.local

# 3. Start Next.js dev server (in-memory store with instant API + SSE hot reload)
npm run dev
```

Open **http://localhost:3000** (or bind across LAN using `HOSTNAME=0.0.0.0 npm run dev`).

### Full Cloudflare Wrangler Local Environment (D1 + R2 + Durable Objects)
```bash
npm run cf:build
CI=1 npx wrangler d1 migrations apply ekta-deyal-db --local

# Terminal 1: Companion Durable Object Worker
npx wrangler dev --config worker/wrangler.toml --port 8789

# Terminal 2: Cloudflare Pages + Functions + local D1/R2
npx wrangler pages dev out --port 8788
```

---

## Cloudflare Deployment (Free Tier)

1. **Authenticate Wrangler**
   ```bash
   npx wrangler login
   ```
2. **Create Cloudflare D1 Database & apply migrations**
   ```bash
   npx wrangler d1 create ekta-deyal-db
   # Copy the returned database_id into wrangler.toml -> [[d1_databases]] database_id

   npx wrangler d1 migrations apply ekta-deyal-db --remote
   ```
3. **Create R2 Bucket for tile PNG storage**
   ```bash
   npx wrangler r2 bucket create ekta-deyal-tiles
   ```
4. **Deploy the Companion Durable Object Worker (`WallRoom`)**
   ```bash
   npx wrangler deploy --config worker/wrangler.toml
   ```
5. **Build the Next.js Pages bundle & deploy**
   ```bash
   npm run cf:build
   npx wrangler pages deploy out --project-name=ekta-deyal
   ```
6. **Set your Admin Secret & verify bindings**
   ```bash
   npx wrangler pages secret put ADMIN_SECRET --project-name=ekta-deyal
   ```
   Confirm in **Cloudflare Dashboard → Workers & Pages → `ekta-deyal` → Settings → Bindings** that:
   - `DB` → D1 database `ekta-deyal-db`
   - `TILES_BUCKET` → R2 bucket `ekta-deyal-tiles`
   - `WALL_ROOM` → Durable Object `WallRoom` (`ekta-deyal-room`)

---

## Node.js / cPanel / Linux VPS Deployment

Ekta Deyal also ships with `server.js`, `.htaccess`, and `.env.example` for Node.js (`>= 18.18` / `20.x`) and reverse-proxy setups:

```bash
npm install --omit=dev
npm run build
ADMIN_SECRET="your-strong-secret" PORT=3000 HOSTNAME=0.0.0.0 npm run start
```
- **cPanel ("Setup Node.js App"):** Set **Application startup file** to `server.js` and configure `ADMIN_SECRET` + `NEXT_PUBLIC_SITE_URL` in cPanel environment variables.
- **Apache / Nginx Reverse Proxy:** Proxy HTTP + `/api/events` (SSE with proxy buffering off) to `http://127.0.0.1:3000`. Note: when running standalone Node without Wrangler/Cloudflare Pages, `/api/ws` returns `503` and clients seamlessly use SSE + `10s` polling.

---

## API Routes

| Endpoint | Method | Description |
| --- | --- | --- |
| `/api/artists` | `POST` | Create anonymous artist identity (`DEYAL-XXXX-XXXX` recovery code + SHA-256 token hash) |
| `/api/artists/name` | `POST` | Update artist/character display name |
| `/api/artists/restore` | `POST` | Restore identity from recovery code (rotates auth token hash) |
| `/api/tiles` | `GET` | Fetch tiles in viewport (`minX`, `maxX`, `minY`, `maxY`), wall theme, prompt, stats & Hall of Fame |
| `/api/tiles/claim` | `POST` | Atomically lock a coordinate for `90s` (enforces `5/day` Asia/Dhaka quota) |
| `/api/tiles/submit` | `POST` | Verify lock + PNG (`<= 512×512`), upload to R2, commit permanently & broadcast |
| `/api/tiles/release` | `POST` | Release lock cleanly if artist cancels |
| `/api/tiles/react` | `POST` | Toggle `love`, `fire`, or `haha` emoji reaction on a finished tile |
| `/api/images/:key` | `GET` | Serve cached tile PNGs from R2 / store |
| `/api/reports` | `POST` | Report a drawing (auto-hides after `3` unique reporters) |
| `/api/timelapse` | `GET` | Return chronological drawings grouped by `Asia/Dhaka` date |
| `/api/ws` | `GET` | Upgrade WebSocket to `WallRoom` Durable Object (`25s` avatar TTL, `10s` chat TTL) |
| `/api/events` | `GET` | Server-Sent Events fallback stream for tile/theme/avatar broadcasts |
| `/api/admin/overview` | `GET` | Admin overview stats, reports, active locks & wall settings (`X-Admin-Secret`) |
| `/api/admin/moderate` | `POST` | Moderation actions (`hide`, `unhide`, `delete`, `unlock`, `set_theme`, `set_prompt`, `reset_daily_limits`, `clear_wall`) |

---

## Testing & Verification

```bash
npm run typecheck   # Strict TypeScript verification
npm run lint        # ESLint
npm run test        # Vitest unit, PNG sanitizer, lock race, Dhaka midnight & admin auth tests
npm run test:e2e    # Playwright E2E tests (wall, studio auto-submit, two-browser sync, timelapse)
```

---

## Design Decisions & Security Notes

- **Zero Hardcoded Admin Secrets:** Both `src/lib/server.ts` and `src/app/admin/page.tsx` never embed default admin passwords; unconfigured environments fail closed with HTTP `503 ADMIN_NOT_CONFIGURED`.
- **SHA-256 Hashed Identity:** Only `recovery_code_hash` and `token_hash` are persisted in D1; lost `DEYAL-XXXX-XXXX` codes cannot be reset server-side.
- **Pure-TypeScript PNG Validation:** Designed specifically for Cloudflare Workers V8 isolates without native `sharp` binaries—validates PNG magic headers, CRC32 checksums, byte size, and `IHDR` dimensions while stripping ancillary metadata chunks.
