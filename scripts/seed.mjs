// Generates deterministic seed SQL for 50 artists and 1,024+ tiles and executes it against D1.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const SEED = 20261216;
const TARGET_FILLED = 1024;
const ARTIST_NAMES = [
  "আবির", "Nadia K.", "তানভীর", "Rafiul", "মিথিলা", "Sadia", "অর্ণব", "Tarek",
  "নুসরাত", "Zayan", "ফারহান", "Anika R.", "সাবা", "Imran", "রিদওয়ান", "Tasnim",
  "মাহির", "Shafin", "তাসফিয়া", "Nabil", "কাব্য", "Maliha", "রাফি", "Jarin",
  "ইফতেখার", "Samira", "সোহেল", "Arafat", "প্রিয়াঙ্কা", "Dihan", "শ্রেয়া", "Fahim",
  "রাইসা", "Zahed", "অদিতি", "Mushfiq", "লামিয়া", "Tariq", "মেহেদী", "Roshni",
  "সাদমান", "Ishrat", "পার্থ", "Kazi M.", "নিশাত", "Ashfaq", "অপর্ণা", "Siam",
  "তুলি", "Farzana",
];
const PALETTES = [
  { bg: "#FFFDF8", accent: "#FF6B4A", secondary: "#FFC53D" },
  { bg: "#FFF3D6", accent: "#0E9594", secondary: "#FF6B4A" },
  { bg: "#FFEAE3", accent: "#FF6B4A", secondary: "#0E9594" },
  { bg: "#E6F7F5", accent: "#0E9594", secondary: "#FFC53D" },
];

function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sqlEscape(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function buildDoodleDataUrl(x, y) {
  const h = Math.abs(Math.imul(x, 374761393) + Math.imul(y, 668265263) + SEED) >>> 0;
  const p = PALETTES[h % PALETTES.length];
  const r = 18 + (h % 14);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">` +
    `<rect width="128" height="128" fill="${p.bg}"/>` +
    `<circle cx="64" cy="64" r="${r}" fill="${p.accent}" stroke="#1F2430" stroke-width="4"/>` +
    `<circle cx="64" cy="64" r="${Math.max(6, r - 10)}" fill="${p.secondary}" stroke="#1F2430" stroke-width="3"/>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function generateSql() {
  const rng = createRng(SEED);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const spine = [
    [0, 0], [1, 0], [2, 0], [3, 0], [3, -1], [4, -1], [4, -2], [4, -3], [5, -3],
    [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];
  const reservedCoves = new Set([
    "2,1", "3,1", "3,2", "2,2",
    "-2,-1", "-3,-1", "-3,-2", "-2,-2",
    "-1,2", "-2,2", "-2,1",
    "1,-2", "2,-2", "3,-2",
  ]);
  const filledCoords = [];
  const filledSet = new Set();
  const candidates = new Map();
  const candidateKeys = [];

  const markFilled = (x, y) => {
    const k = `${x},${y}`;
    if (filledSet.has(k)) return;
    filledSet.add(k);
    filledCoords.push([x, y]);
    for (const [dx, dy] of dirs) {
      const nk = `${x + dx},${y + dy}`;
      if (!filledSet.has(nk) && !reservedCoves.has(nk) && !candidates.has(nk)) {
        candidates.set(nk, [x + dx, y + dy]);
        candidateKeys.push(nk);
      }
    }
  };

  for (const [x, y] of spine) markFilled(x, y);

  while (filledCoords.length < TARGET_FILLED && candidateKeys.length > 0) {
    let bestIdx = -1;
    let bestScore = Infinity;
    const sampleCount = Math.min(16, candidateKeys.length);
    for (let s = 0; s < sampleCount; s++) {
      const idx = Math.floor(rng() * candidateKeys.length);
      const coord = candidates.get(candidateKeys[idx]);
      if (!coord) continue;
      const dist = Math.hypot(coord[0], coord[1]) + rng() * 3.0;
      if (dist < bestScore) {
        bestScore = dist;
        bestIdx = idx;
      }
    }
    if (bestIdx === -1) break;
    const chosenKey = candidateKeys[bestIdx];
    candidateKeys[bestIdx] = candidateKeys[candidateKeys.length - 1];
    candidateKeys.pop();
    const coord = candidates.get(chosenKey);
    candidates.delete(chosenKey);
    if (coord) markFilled(coord[0], coord[1]);
  }

  const lines = [];
  for (let i = 0; i < ARTIST_NAMES.length; i++) {
    const id = `seed-artist-${String(i + 1).padStart(2, "0")}`;
    lines.push(
      `INSERT OR IGNORE INTO artists (id, display_name, recovery_code_hash, token_hash, last_drew_date, created_at) VALUES (${sqlEscape(id)}, ${sqlEscape(ARTIST_NAMES[i])}, ${sqlEscape(`seed-code-${id}`)}, ${sqlEscape(`seed-token-${id}`)}, NULL, '2026-12-01T00:00:00Z');`,
    );
  }

  for (let i = 0; i < filledCoords.length; i++) {
    const [x, y] = filledCoords[i];
    const artistIdx = i < ARTIST_NAMES.length ? i : Math.floor(rng() * ARTIST_NAMES.length);
    const artistId = `seed-artist-${String(artistIdx + 1).padStart(2, "0")}`;
    const day = 1 + Math.floor((i / filledCoords.length) * 15);
    const hr = i === 0 ? 6 : Math.floor((i % 24));
    const min = (i * 7) % 60;
    const createdAt = `2026-12-${String(day).padStart(2, "0")}T${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}:00Z`;
    const imageUrl = buildDoodleDataUrl(x, y);
    const drawingId = `seed-drawing-${i + 1}`;

    lines.push(
      `INSERT OR IGNORE INTO tiles (x, y, status, locked_by, lock_expires_at) VALUES (${x}, ${y}, 'filled', NULL, NULL);`,
    );
    lines.push(
      `INSERT OR IGNORE INTO drawings (id, tile_x, tile_y, artist_id, image_url, is_hidden, created_at) VALUES (${sqlEscape(drawingId)}, ${x}, ${y}, ${sqlEscape(artistId)}, ${sqlEscape(imageUrl)}, 0, ${sqlEscape(createdAt)});`,
    );
  }

  // Add a couple of active demo locked tiles in the outer cove so "কেউ আঁকছে…" is visible
  lines.push(
    `INSERT OR IGNORE INTO tiles (x, y, status, locked_by, lock_expires_at) VALUES (3, 1, 'locked', 'seed-artist-01', '2099-12-31T23:59:59.000Z');`,
    `INSERT OR IGNORE INTO tiles (x, y, status, locked_by, lock_expires_at) VALUES (-3, -1, 'locked', 'seed-artist-02', '2099-12-31T23:59:59.000Z');`,
  );

  return lines.join("\n");
}

function main() {
  const isRemote = process.argv.includes("--remote");
  const targetFlag = isRemote ? "--remote" : "--local";

  const tmpDir = path.join(rootDir, ".wrangler");
  mkdirSync(tmpDir, { recursive: true });
  const sqlFile = path.join(tmpDir, "seed.sql");
  writeFileSync(sqlFile, generateSql(), "utf8");

  try {
    const res = spawnSync(
      "npx",
      ["wrangler", "d1", "execute", "ekta-deyal-db", targetFlag, "--file", sqlFile],
      { cwd: rootDir, stdio: "inherit" },
    );
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  } finally {
    rmSync(sqlFile, { force: true });
  }
}

main();
