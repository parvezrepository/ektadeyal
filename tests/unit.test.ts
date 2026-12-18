import { describe, expect, it } from "vitest";
import {
  CURATED_COLORS,
  DEFAULT_ZOOM,
  MAX_QUERY_SPAN,
  MAX_ZOOM,
  MIN_ZOOM,
  PROXIMITY_RANGE_PX,
  STUDIO_DURATION_SECONDS,
  TILE_GAP,
  TILE_PITCH,
  TILE_SIZE,
  TileCache,
  cameraForTile,
  clampZoom,
  findRecommendedFreeSpot,
  floodFillPixels,
  declusterRemoteAvatars,
  getDhakaDateString,
  getPencilColorForId,
  getWallSurfaceStyle,
  isWallTheme,
  getVisibleTileBounds,
  hexToRgba,
  parseCenterCoords,
  toBanglaDigits,
  zoomAtScreenPoint,
} from "../src/lib/wall";
import {
  LOCK_DURATION_SECONDS,
  MemoryWallStore,
  generateRecoveryCode,
  handleApiRequest,
  normalizeRecoveryCode,
  sha256Hex,
  validateAndSanitizePng,
} from "../src/lib/server";

function buildTestPng(width: number, height: number, withTextChunk = false): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const idat = new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  const chunks = [makeChunk("IHDR", ihdr)];
  if (withTextChunk) chunks.push(makeChunk("tEXt", new TextEncoder().encode("Comment\0secret")));
  chunks.push(makeChunk("IDAT", idat), makeChunk("IEND", new Uint8Array(0)));

  const magic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(magic.length + chunks.reduce((s, c) => s + c.length, 0));
  out.set(magic, 0);
  let offset = magic.length;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe("Wall viewport, flat pitch, cache & Dhaka date", () => {
  it("uses flush zero-gap flat tile geometry and computes bounds cleanly", () => {
    expect(TILE_GAP).toBe(0);
    expect(TILE_SIZE).toBe(192);
    expect(TILE_PITCH).toBe(TILE_SIZE);
    expect(toBanglaDigits("4/5")).toBe("৪/৫");
    expect(clampZoom(0.1)).toBe(MIN_ZOOM);
    expect(clampZoom(10)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(DEFAULT_ZOOM);

    expect(cameraForTile(5, -3, 1)).toEqual({ panX: -5 * TILE_PITCH, panY: 3 * TILE_PITCH, zoom: 1 });
    const zoomed = zoomAtScreenPoint({ panX: 0, panY: 0, zoom: 1 }, 2, 640, 360, 1280, 720);
    expect(zoomed).toEqual({ panX: 0, panY: 0, zoom: 2 });

    const bounds = getVisibleTileBounds({ panX: 0, panY: 0, zoom: 0.25 }, 100000, 100000, 1);
    expect(bounds.maxX - bounds.minX + 1).toBeLessThanOrEqual(MAX_QUERY_SPAN);
    expect(parseCenterCoords(new URLSearchParams("x=5&y=-3"))).toEqual({ x: 5, y: -3, hasExplicitCenter: true });
    expect(parseCenterCoords(new URLSearchParams("x=abc&y=1"))).toEqual({ x: 0, y: 0, hasExplicitCenter: false });
  });

  it("caches fetched bounds and keeps filled tiles clean without frontier plus boxes", () => {
    const cache = new TileCache();
    const bounds = { minX: -2, maxX: 2, minY: -2, maxY: 2 };
    cache.mergeResponse(bounds, {
      bounds,
      tiles: [],
      stats: { totalFilledTiles: 0, totalFrontierTiles: 0, totalLockedTiles: 0, totalArtists: 0 },
    });
    expect(cache.isBoundsCovered(bounds)).toBe(true);
    expect(cache.getUncoveredBounds(bounds)).toBeNull();

    cache.upsertTile({
      id: "0,0",
      x: 0,
      y: 0,
      status: "filled",
      drawingId: "d1",
      artistId: "a1",
      imageUrl: "/api/images/0_0.png",
      artistName: "আবির",
      isHidden: false,
      createdAt: "2026-12-16T00:00:00Z",
    });

    expect(cache.getTile(0, 0)?.status).toBe("filled");
    expect(cache.getTile(1, 0)).toBeUndefined();
    expect(cache.getTile(-1, 0)).toBeUndefined();
    expect(cache.getTile(0, 1)).toBeUndefined();
    expect(cache.getTile(0, -1)).toBeUndefined();

    // Realtime WS lock received while a viewport HTTP fetch was in flight is preserved across stale mergeResponse
    const staleReqStartedAt = Date.now() - 50;
    cache.upsertTile({
      id: "2,0",
      x: 2,
      y: 0,
      status: "locked",
      lockedBy: "artist-live",
      lockExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    cache.mergeResponse(
      bounds,
      {
        bounds,
        tiles: [],
        stats: { totalFilledTiles: 1, totalFrontierTiles: 0, totalLockedTiles: 0, totalArtists: 1 },
      },
      staleReqStartedAt,
    );
    expect(cache.getTile(2, 0)?.status).toBe("locked");
  });

  it("formats Asia/Dhaka date accurately across UTC midnight", () => {
    expect(getDhakaDateString(new Date("2026-12-16T18:30:00Z"))).toBe("2026-12-17");
    expect(getDhakaDateString(new Date("2026-12-16T17:59:59Z"))).toBe("2026-12-16");
  });

  it("lands visitors on a free spot right next to drawings without overlapping", () => {
    expect(findRecommendedFreeSpot(new Set())).toEqual({ x: 0, y: 0 });
    expect(findRecommendedFreeSpot(new Set(["0,-1"]))).toEqual({ x: 0, y: 0 });
    expect(findRecommendedFreeSpot(new Set(["0,0"]))).toEqual({ x: 0, y: 1 });
    const nearRemote = findRecommendedFreeSpot(new Set(["5,3"]));
    expect(Math.abs(nearRemote.x - 5) + Math.abs(nearRemote.y - 3)).toBe(1);
    expect(`${nearRemote.x},${nearRemote.y}`).not.toBe("5,3");
  });
});

describe("Studio helpers", () => {
  it("has 12 curated colors, 5-minute studio timer, and performs bounded flood fill", () => {
    expect(CURATED_COLORS).toHaveLength(12);
    expect(STUDIO_DURATION_SECONDS).toBe(300);
    expect(LOCK_DURATION_SECONDS).toBe(360);
    expect(hexToRgba("#FF6B4A", 255)).toEqual([255, 107, 74, 255]);

    const buf = new Uint8ClampedArray(4 * 4 * 4).fill(0); // transparent
    for (let y = 0; y < 4; y++) {
      const idx = (y * 4 + 2) * 4;
      buf[idx] = 31;
      buf[idx + 1] = 36;
      buf[idx + 2] = 48;
      buf[idx + 3] = 255;
    }

    const changed = floodFillPixels(buf, 4, 4, 0, 0, [255, 107, 74, 255]);
    expect(changed).toBe(true);
    expect(buf[0]).toBe(255);
    expect(buf[1]).toBe(107);
    expect(buf[3]).toBe(255);
    expect(buf[3 * 4 + 3]).toBe(0); // right side still transparent
  });
});

describe("Identity, PNG validation, concurrency locking, daily limit & reports", () => {
  it("generates unambiguous DEYAL-XXXX-XXXX recovery codes and validates/sanitizes PNGs", async () => {
    for (let i = 0; i < 20; i++) {
      const code = generateRecoveryCode();
      expect(code).toMatch(/^DEYAL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
      expect(code).not.toMatch(/[0O1Il]/);
      expect(normalizeRecoveryCode(`  ${code.toLowerCase()}  `)).toBe(code);
    }

    expect(await sha256Hex("DEYAL-2345-ABCD")).toHaveLength(64);
    const pngWithText = buildTestPng(512, 512, true);
    const { bytes: clean, width, height } = validateAndSanitizePng(pngWithText);
    expect(width).toBe(512);
    expect(height).toBe(512);
    expect(clean.byteLength).toBeLessThan(pngWithText.byteLength);
    expect(() => validateAndSanitizePng(buildTestPng(513, 513))).toThrow();
    expect(() => validateAndSanitizePng(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });

  it("starts clean at (0,0) and enforces race locks, daily limits, token rotation & reports", async () => {
    const store = new MemoryWallStore();
    const initial = await store.getViewportTiles({ minX: -2, maxX: 2, minY: -2, maxY: 2 });
    expect(initial.stats.totalFilledTiles).toBe(0);
    expect(initial.tiles).toHaveLength(0);

    const artistA = (await (await handleApiRequest(new Request("http://test/api/artists", { method: "POST" }), undefined, undefined, store)).json()) as { id: string; token: string; recoveryCode: string };
    const artistB = (await (await handleApiRequest(new Request("http://test/api/artists", { method: "POST" }), undefined, undefined, store)).json()) as { id: string; token: string; recoveryCode: string };

    const [claimA, claimB] = await Promise.all([
      handleApiRequest(new Request("http://test/api/tiles/claim", { method: "POST", headers: { "Content-Type": "application/json", "X-Artist-Token": artistA.token }, body: JSON.stringify({ x: 0, y: 0 }) }), undefined, undefined, store),
      handleApiRequest(new Request("http://test/api/tiles/claim", { method: "POST", headers: { "Content-Type": "application/json", "X-Artist-Token": artistB.token }, body: JSON.stringify({ x: 0, y: 0 }) }), undefined, undefined, store),
    ]);
    expect([claimA.status, claimB.status].sort()).toEqual([200, 409]);

    const winner = claimA.status === 200 ? artistA : artistB;
    const loser = claimA.status === 200 ? artistB : artistA;

    const pngBase64 = Buffer.from(buildTestPng(512, 512)).toString("base64");
    const submitRes = await handleApiRequest(
      new Request("http://test/api/tiles/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": winner.token },
        body: JSON.stringify({ x: 0, y: 0, image: `data:image/png;base64,${pngBase64}` }),
      }),
      undefined,
      undefined,
      store,
    );
    expect(submitRes.status).toBe(201);
    const submitData = (await submitRes.json()) as {
      isFirstDrawing: boolean;
      dailyDrawCount: number;
      dailyLimit: number;
      tile: { drawingId: string };
    };
    expect(submitData.isFirstDrawing).toBe(true);
    expect(submitData.dailyDrawCount).toBe(1);
    expect(submitData.dailyLimit).toBe(5);

    // Winner can draw 4 more times on the same day (max 5/day), then 6th is rejected
    for (let i = 1; i <= 4; i++) {
      await store.claimTile(winner.id, i, 0, "c-multi");
      await store.submitTile(winner.id, i, 0, buildTestPng(512, 512), "c-multi");
    }

    const sixthClaim = await handleApiRequest(
      new Request("http://test/api/tiles/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": winner.token },
        body: JSON.stringify({ x: 5, y: 0 }),
      }),
      undefined,
      undefined,
      store,
    );
    expect(sixthClaim.status).toBe(403);

    const restoreRes = await handleApiRequest(
      new Request("http://test/api/artists/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: winner.recoveryCode }),
      }),
      undefined,
      undefined,
      store,
    );
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as { id: string; token: string };
    expect(restored.id).toBe(winner.id);
    expect(restored.token).not.toBe(winner.token);

    expect(
      (await handleApiRequest(new Request("http://test/api/artists/me", { headers: { "X-Artist-Token": winner.token } }), undefined, undefined, store)).status,
    ).toBe(401);

    const overwriteAttempt = await handleApiRequest(
      new Request("http://test/api/tiles/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": loser.token },
        body: JSON.stringify({ x: 0, y: 0 }),
      }),
      undefined,
      undefined,
      store,
    );
    expect(overwriteAttempt.status).toBe(409);

    // Free-space claiming: any empty coordinate on the infinite wall can be claimed simultaneously
    const farClaim = await handleApiRequest(
      new Request("http://test/api/tiles/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": loser.token },
        body: JSON.stringify({ x: 25, y: -14 }),
      }),
      undefined,
      undefined,
      store,
    );
    expect(farClaim.status).toBe(200);

    const artistC = (await (await handleApiRequest(new Request("http://test/api/artists", { method: "POST" }), undefined, undefined, store)).json()) as { token: string };
    for (const reporter of [restored, loser, artistC]) {
      const rRes = await handleApiRequest(
        new Request("http://test/api/reports", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Artist-Token": reporter.token },
          body: JSON.stringify({ drawing_id: submitData.tile.drawingId, reason: "spam" }),
        }),
        undefined,
        undefined,
        store,
      );
      expect(rRes.status).toBe(201);
    }

    const tl = (await (await handleApiRequest(new Request("http://test/api/timelapse"), undefined, undefined, store)).json()) as { totalDrawings: number };
    expect(tl.totalDrawings).toBe(4);
  });

  it("resets daily drawing limit automatically at 00:00 Asia/Dhaka", async () => {
    const store = new MemoryWallStore();
    const day1Late = new Date("2026-12-16T17:59:50Z"); // 23:59:50 Asia/Dhaka on 2026-12-16
    const day2Midnight = new Date("2026-12-16T18:00:00Z"); // 00:00:00 Asia/Dhaka on 2026-12-17
    const artist = await store.createArtist("মিডনাইট");

    for (let i = 0; i < 5; i++) {
      await store.claimTile(artist.id, 10 + i, 10, "c1", day1Late);
      await store.submitTile(artist.id, 10 + i, 10, buildTestPng(512, 512), "c1", day1Late);
    }
    await expect(store.claimTile(artist.id, 15, 10, "c1", day1Late)).rejects.toThrow(/আজকের 5টি আঁকা হয়ে গেছে/);

    const afterMidnight = await store.claimTile(artist.id, 15, 10, "c1", day2Midnight);
    expect(afterMidnight.x).toBe(15);
  });

  it("protects /api/admin/* with ADMIN_SECRET and supports hide, unhide, unlock, and delete moderation", async () => {
    const store = new MemoryWallStore();
    const env = { ADMIN_SECRET: "super-secret-admin" };

    // Unconfigured ADMIN_SECRET fails closed with 503
    const prevSecret = process.env.ADMIN_SECRET;
    delete process.env.ADMIN_SECRET;
    try {
      const unconfigured = await handleApiRequest(
        new Request("http://test/api/admin/overview", { headers: { "X-Admin-Secret": "anything" } }),
        {},
        undefined,
        store,
      );
      expect(unconfigured.status).toBe(503);
      const unconfiguredJson = (await unconfigured.json()) as { code: string };
      expect(unconfiguredJson.code).toBe("ADMIN_NOT_CONFIGURED");
    } finally {
      if (prevSecret !== undefined) {
        process.env.ADMIN_SECRET = prevSecret;
      }
    }

    // Wrong secret rejected with 401
    const badAuth = await handleApiRequest(
      new Request("http://test/api/admin/overview", { headers: { "X-Admin-Secret": "wrong" } }),
      env,
      undefined,
      store,
    );
    expect(badAuth.status).toBe(401);

    const artist = await store.createArtist("অ্যাডমিন টেস্ট");
    await store.claimTile(artist.id, 2, 3, "c1");
    const sub = await store.submitTile(artist.id, 2, 3, buildTestPng(512, 512), "c1");
    await store.createReport(artist.id, sub.result.tile.drawingId, "test report", "c1");

    const overviewRes = await handleApiRequest(
      new Request("http://test/api/admin/overview", { headers: { "X-Admin-Secret": "super-secret-admin" } }),
      env,
      undefined,
      store,
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as { stats: { totalDrawings: number; totalReports: number } };
    expect(overview.stats.totalDrawings).toBe(1);
    expect(overview.stats.totalReports).toBe(1);

    const hideRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "hide", drawing_id: sub.result.tile.drawingId }),
      }),
      env,
      undefined,
      store,
    );
    expect(hideRes.status).toBe(200);

    const unhideRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "unhide", drawing_id: sub.result.tile.drawingId }),
      }),
      env,
      undefined,
      store,
    );
    expect(unhideRes.status).toBe(200);

    const deleteRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "delete", drawing_id: sub.result.tile.drawingId }),
      }),
      env,
      undefined,
      store,
    );
    expect(deleteRes.status).toBe(200);

    // Exhaust remaining 4 daily slots so artist hits 5/5 limit
    for (let i = 1; i <= 4; i++) {
      await store.claimTile(artist.id, 2, 3 + i, "c1");
      await store.submitTile(artist.id, 2, 3 + i, buildTestPng(512, 512), "c1");
    }

    // Same artist is now blocked by 5/day limit until admin resets all daily limits
    await expect(store.claimTile(artist.id, 4, 4, "c1")).rejects.toThrow(/আজকের 5টি আঁকা হয়ে গেছে/);
    const resetRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "reset_all_limits" }),
      }),
      env,
      undefined,
      store,
    );
    expect(resetRes.status).toBe(200);
    const claimAfterReset = await store.claimTile(artist.id, 4, 4, "c1");
    expect(claimAfterReset.x).toBe(4);

    // Admin can switch the global wall theme anytime
    const themeRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "set_theme", theme: "brick" }),
      }),
      env,
      undefined,
      store,
    );
    expect(themeRes.status).toBe(200);

    const afterDelete = await store.getAdminOverview();
    expect(afterDelete.stats.totalDrawings).toBe(4);
    expect(afterDelete.theme).toBe("brick");

    // Artist nickname update, tile caption, emoji reaction & OG endpoint
    const nameRes = await handleApiRequest(
      new Request("http://test/api/artists/name", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
        body: JSON.stringify({ displayName: "ঢাকা শিল্পী" }),
      }),
      env,
      undefined,
      store,
    );
    expect(nameRes.status).toBe(200);
    await store.claimTile(artist.id, 6, 6, "c1");
    const captioned = await store.submitTile(artist.id, 6, 6, buildTestPng(512, 512), "c1", new Date(), "আমার স্বপ্ন");
    expect(captioned.result.tile.title).toBe("আমার স্বপ্ন");
    expect(captioned.result.tile.artistName).toBe("ঢাকা শিল্পী");

    const reactRes = await handleApiRequest(
      new Request("http://test/api/reactions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": artist.token },
        body: JSON.stringify({ drawing_id: captioned.result.tile.drawingId, emoji: "fire" }),
      }),
      env,
      undefined,
      store,
    );
    expect(reactRes.status).toBe(200);
    const reactData = (await reactRes.json()) as { reactions: { fire: number }; mine: string };
    expect(reactData.reactions.fire).toBe(1);
    expect(reactData.mine).toBe("fire");

    const tilesAfterReact = await store.getViewportTiles({ minX: 6, maxX: 6, minY: 6, maxY: 6 });
    expect(tilesAfterReact.stats.topTile).toEqual({ x: 6, y: 6, totalReactions: 1 });
    expect(tilesAfterReact.stats.hallOfFame?.[0]).toMatchObject({ x: 6, y: 6, totalReactions: 1 });

    // Daily Challenge prompt + live avatar move/leave + deterministic pencil color
    expect(getPencilColorForId(artist.id)).toBe(getPencilColorForId(artist.id));
    const promptSetRes = await handleApiRequest(
      new Request("http://test/api/admin/moderate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "super-secret-admin" },
        body: JSON.stringify({ action: "set_prompt", prompt: "বৃষ্টি ও চা ☕" }),
      }),
      env,
      undefined,
      store,
    );
    expect(promptSetRes.status).toBe(200);
    const tilesWithPrompt = await store.getViewportTiles({ minX: 6, maxX: 6, minY: 6, maxY: 6 });
    expect(tilesWithPrompt.stats.dailyPrompt).toBe("বৃষ্টি ও চা ☕");

    const moveRes = await handleApiRequest(
      new Request("http://test/api/avatars/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "av-1",
          name: "পেন্সিল বন্ধু",
          color: "#FF6B4A",
          x: 140,
          y: -40,
          vx: 300,
          vy: 0,
          sprinting: true,
          wave: "👋",
          chat: "হ্যালো দেয়াল!",
        }),
      }),
      env,
      undefined,
      store,
    );
    expect(moveRes.status).toBe(200);
    const tilesWithAv = await store.getViewportTiles({ minX: 0, maxX: 1, minY: 0, maxY: 1 });
    expect(tilesWithAv.avatars?.some((a) => a.id === "av-1" && a.sprinting && a.chat === "হ্যালো দেয়াল!")).toBe(true);

    // 4-second anti-spam chat cooldown rejects rapid second chat message
    const spamRes = await handleApiRequest(
      new Request("http://test/api/avatars/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "av-1", name: "পেন্সিল বন্ধু", x: 140, y: -40, vx: 0, vy: 0, sprinting: false, chat: "স্প্যাম!" }),
      }),
      env,
      undefined,
      store,
    );
    expect(spamRes.status).toBe(429);

    // Chat message automatically disappears after 10 seconds
    const laterTiles = await store.getViewportTiles({ minX: 0, maxX: 1, minY: 0, maxY: 1 }, new Date(Date.now() + 11_000));
    expect(laterTiles.avatars?.find((a) => a.id === "av-1")?.chat).toBeUndefined();

    // Anti-clutter declusterRemoteAvatars filters by proximity range, groups crowded spots, and caps simultaneous bubbles
    const now = Date.now();
    const clustered = declusterRemoteAvatars(
      [
        { id: "c1", name: "A", color: "#111", x: 10, y: 10, vx: 0, vy: 0, sprinting: false, chat: "Hi 1", chatAt: now, ts: now },
        { id: "c2", name: "B", color: "#222", x: 20, y: 15, vx: 0, vy: 0, sprinting: false, ts: now },
        { id: "c3", name: "C", color: "#333", x: 300, y: 0, vx: 0, vy: 0, sprinting: false, chat: "Hi 2", chatAt: now - 1000, ts: now },
        { id: "far", name: "Far", color: "#444", x: PROXIMITY_RANGE_PX + 500, y: 0, vx: 0, vy: 0, sprinting: false, chat: "Too far", chatAt: now, ts: now },
      ],
      0,
      0,
      now,
      10,
      1,
      132,
      PROXIMITY_RANGE_PX,
    );
    expect(clustered).toHaveLength(2);
    expect(clustered.some((c) => c.avatar.id === "far")).toBe(false);
    expect(clustered.find((c) => c.avatar.x < 100)?.clusterCount).toBe(2);
    expect(clustered.filter((c) => c.showChat)).toHaveLength(1);

    // Local SSE realtime stream (/api/events) opens cleanly and sends initial online count when DO WebSocket is unavailable
    const controller = new AbortController();
    const sseRes = await handleApiRequest(new Request("http://test/api/events", { signal: controller.signal }), {}, undefined, store);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
    const firstChunk = await sseRes.body?.getReader().read();
    const decodedSse = firstChunk?.value ? new TextDecoder().decode(firstChunk.value) : "";
    expect(decodedSse).toContain('"type":"connected","clients":1');
    controller.abort();

    // Realistic wall themes (terracotta, marble, wood, sandstone, slate, mosaic, bamboo) are valid and generate textured backgrounds
    expect(isWallTheme("terracotta")).toBe(true);
    expect(isWallTheme("marble")).toBe(true);
    expect(isWallTheme("wood")).toBe(true);
    expect(isWallTheme("sandstone")).toBe(true);
    expect(isWallTheme("slate")).toBe(true);
    expect(isWallTheme("mosaic")).toBe(true);
    expect(isWallTheme("bamboo")).toBe(true);
    expect(getWallSurfaceStyle("terracotta", 1, 0, 0).backgroundImage).toContain("svg+xml");
    expect(getWallSurfaceStyle("bamboo", 1, 0, 0).backgroundImage).toContain("svg+xml");

    await handleApiRequest(
      new Request("http://test/api/avatars/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "av-1" }),
      }),
      env,
      undefined,
      store,
    );

    const ogRes = await handleApiRequest(new Request("http://test/api/og?x=6&y=6"), env, undefined, store);
    expect(ogRes.status).toBe(200);
    expect(ogRes.headers.get("Content-Type")).toContain("image/png");

    // Clean 1x1 claim & submit, cache-busted ?v= URL, reaction Hall of Fame update, timelapse theme, and clear_wall reset
    const soloArtist = await store.createArtist("শিল্পী ২");
    await expect(store.claimTile(soloArtist.id, 6, 6, "solo-1")).rejects.toThrow(/ইতিমধ্যে আঁকা হয়ে গেছে/);
    const soloClaim = await store.claimTile(soloArtist.id, 20, 20, "solo-1");
    expect(soloClaim.x).toBe(20);
    const pngBytes = buildTestPng(512, 512);
    const soloSub = await store.submitTile(soloArtist.id, 20, 20, pngBytes, "solo-1", new Date(), "মুরাল");
    expect(soloSub.result.dailyDrawCount).toBe(1);

    // Cache-busted image URL (?v=...), reaction updates Hall of Fame stats, timelapse inherits theme, and clear_wall resets cleanly
    expect(soloSub.result.tile.imageUrl).toContain("?v=");
    const unversionedImgRes = await handleApiRequest(new Request("http://test/api/images/20_20.png"), env, undefined, store);
    expect(unversionedImgRes.headers.get("Cache-Control")).not.toContain("immutable");
    const versionedImgRes = await handleApiRequest(
      new Request(`http://test${soloSub.result.tile.imageUrl}`),
      env,
      undefined,
      store,
    );
    expect(versionedImgRes.headers.get("Cache-Control")).toContain("immutable");

    const reactOutcome = await store.toggleReaction(soloArtist.id, soloSub.result.tile.drawingId, "love", "solo-1");
    expect((reactOutcome.stats.hallOfFame ?? []).some((e) => e.id === soloSub.result.tile.drawingId)).toBe(true);
    expect(reactOutcome.stats.topTile?.x).toBe(20);

    // Drawing comments: create, list, enforce ownership on delete, and clean up on clear_wall
    const commentRes = await handleApiRequest(
      new Request("http://test/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": soloArtist.token },
        body: JSON.stringify({ drawing_id: soloSub.result.tile.drawingId, body: "অসাধারণ এঁকেছো!" }),
      }),
      env,
      undefined,
      store,
    );
    expect(commentRes.status).toBe(201);
    const commentData = (await commentRes.json()) as { comment: { id: string; body: string }; commentCount: number };
    expect(commentData.comment.body).toBe("অসাধারণ এঁকেছো!");
    expect(commentData.commentCount).toBe(1);

    const listCommentsRes = await handleApiRequest(
      new Request(`http://test/api/comments?drawing_id=${soloSub.result.tile.drawingId}`),
      env,
      undefined,
      store,
    );
    expect(listCommentsRes.status).toBe(200);
    const listCommentsData = (await listCommentsRes.json()) as { comments: Array<{ id: string }> };
    expect(listCommentsData.comments).toHaveLength(1);

    const otherArtist = await store.createArtist("অন্য শিল্পী");
    const forbiddenDel = await handleApiRequest(
      new Request(`http://test/api/comments?id=${commentData.comment.id}`, {
        method: "DELETE",
        headers: { "X-Artist-Token": otherArtist.token },
      }),
      env,
      undefined,
      store,
    );
    expect(forbiddenDel.status).toBe(403);

    const ownDel = await handleApiRequest(
      new Request(`http://test/api/comments?id=${commentData.comment.id}`, {
        method: "DELETE",
        headers: { "X-Artist-Token": soloArtist.token },
      }),
      env,
      undefined,
      store,
    );
    expect(ownDel.status).toBe(200);
    const afterDelComments = await store.getComments(soloSub.result.tile.drawingId);
    expect(afterDelComments).toHaveLength(0);

    // Owner can edit own comment via PATCH /api/comments and edit own drawing via POST /api/tiles/edit
    const editSeedCommentRes = await handleApiRequest(
      new Request("http://test/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": soloArtist.token },
        body: JSON.stringify({ drawing_id: soloSub.result.tile.drawingId, body: "প্রথম মন্তব্য" }),
      }),
      env,
      undefined,
      store,
    );
    expect(editSeedCommentRes.status).toBe(201);
    const editSeedComment = (await editSeedCommentRes.json()) as { comment: { id: string; body: string } };

    const strangerArtist = (await (
      await handleApiRequest(new Request("http://test/api/artists", { method: "POST" }), env, undefined, store)
    ).json()) as { id: string; token: string };

    const strangerPatchComment = await handleApiRequest(
      new Request("http://test/api/comments", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Artist-Token": strangerArtist.token },
        body: JSON.stringify({ comment_id: editSeedComment.comment.id, body: "হ্যাক চেষ্টা" }),
      }),
      env,
      undefined,
      store,
    );
    expect(strangerPatchComment.status).toBe(403);

    const ownerPatchComment = await handleApiRequest(
      new Request("http://test/api/comments", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Artist-Token": soloArtist.token },
        body: JSON.stringify({ comment_id: editSeedComment.comment.id, body: "আপডেটেড মন্তব্য!" }),
      }),
      env,
      undefined,
      store,
    );
    expect(ownerPatchComment.status).toBe(200);
    const ownerPatchedData = (await ownerPatchComment.json()) as { comment: { id: string; body: string } };
    expect(ownerPatchedData.comment.body).toBe("আপডেটেড মন্তব্য!");

    await handleApiRequest(
      new Request("http://test/api/reactions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": strangerArtist.token },
        body: JSON.stringify({ drawing_id: soloSub.result.tile.drawingId, type: "love" }),
      }),
      env,
      undefined,
      store,
    );

    const editPngDataUrl = `data:image/png;base64,${Buffer.from(buildTestPng(512, 512)).toString("base64")}`;
    const strangerEditTile = await handleApiRequest(
      new Request("http://test/api/tiles/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": strangerArtist.token },
        body: JSON.stringify({ drawing_id: soloSub.result.tile.drawingId, image: editPngDataUrl, title: "অন্যের ছবি" }),
      }),
      env,
      undefined,
      store,
    );
    expect(strangerEditTile.status).toBe(403);

    const ownerEditTile = await handleApiRequest(
      new Request("http://test/api/tiles/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": soloArtist.token },
        body: JSON.stringify({ drawing_id: soloSub.result.tile.drawingId, image: editPngDataUrl, title: "আপডেটেড টাইটেল" }),
      }),
      env,
      undefined,
      store,
    );
    expect(ownerEditTile.status).toBe(200);
    const editedTileData = (await ownerEditTile.json()) as {
      tile: { title: string; reactions: { love: number } };
    };
    expect(editedTileData.tile.title).toBe("আপডেটেড টাইটেল");
    expect(editedTileData.tile.reactions.love).toBe(1);
    const meAfterEdit = (await (
      await handleApiRequest(
        new Request("http://test/api/artists/me", { headers: { "X-Artist-Token": soloArtist.token } }),
        env,
        undefined,
        store,
      )
    ).json()) as { dailyDrawCount: number };
    expect(meAfterEdit.dailyDrawCount).toBe(soloSub.result.dailyDrawCount);
    const preservedComments = await store.getComments(soloSub.result.tile.drawingId);
    expect(preservedComments).toHaveLength(1);
    expect(preservedComments[0].body).toBe("আপডেটেড মন্তব্য!");

    // Stale expected_image_url on concurrent multi-tab edit is rejected with 409 EDIT_CONFLICT
    const staleEditRes = await handleApiRequest(
      new Request("http://test/api/tiles/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Artist-Token": soloArtist.token },
        body: JSON.stringify({
          drawing_id: soloSub.result.tile.drawingId,
          image: editPngDataUrl,
          title: "পুরোনো ট্যাব থেকে ওভাররাইট",
          expected_image_url: soloSub.result.tile.imageUrl,
        }),
      }),
      env,
      undefined,
      store,
    );
    expect(staleEditRes.status).toBe(409);

    // Admin can hide and re-enable Timelapse cleanly
    await store.adminModerate("set_timelapse", { enabled: false });
    const tlHidden = await store.getTimelapse();
    expect(tlHidden.timelapseEnabled).toBe(false);
    expect(tlHidden.totalDrawings).toBe(0);
    await store.adminModerate("set_timelapse", { enabled: true });

    await store.adminModerate("set_theme", { theme: "bamboo" });
    const tlAfterTheme = await store.getTimelapse();
    expect(tlAfterTheme.timelapseEnabled).toBe(true);
    expect(tlAfterTheme.theme).toBe("bamboo");

    expect(reactOutcome.stats.recommendedFreeSpot).toBeDefined();

    // Admin can dynamically raise or lower the daily drawing limit and enforce it
    const limitOutcome = await store.adminModerate("set_limit", { dailyLimit: 2 });
    expect(limitOutcome.dailyLimit).toBe(2);
    await expect(store.adminModerate("set_limit", { dailyLimit: 0 })).rejects.toThrow(/দৈনিক সীমা/);
    const limitedArtist = await store.createArtist("লিমিট টেস্ট");
    expect(limitedArtist.dailyLimit).toBe(2);
    for (const cx of [30, 31]) {
      await store.claimTile(limitedArtist.id, cx, 0, "limit-ip");
      await store.submitTile(limitedArtist.id, cx, 0, pngBytes, "limit-ip");
    }
    await expect(store.claimTile(limitedArtist.id, 32, 0, "limit-ip")).rejects.toThrow(/আজকের 2টি আঁকা হয়ে গেছে/);
    await store.adminModerate("set_limit", { dailyLimit: 5 });

    await store.adminModerate("clear_wall", {});
    const afterClear = await store.getViewportTiles({ minX: -5, maxX: 25, minY: -5, maxY: 25 });
    expect(afterClear.tiles).toHaveLength(0);
    expect(afterClear.stats.totalFilledTiles).toBe(0);
    expect(afterClear.stats.recommendedFreeSpot).toEqual({ x: 0, y: 0 });
  });
});
