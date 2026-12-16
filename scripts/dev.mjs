// Unified local Cloudflare Workers emulator runner:
// 1. Builds Next.js static export (`out/`)
// 2. Applies local D1 migrations when DB is configured in wrangler.toml
// 3. Starts the unified Worker (Static Assets + /api/* + WallRoom Durable Object) on :8788
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function runStep(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function hasActiveD1Config() {
  try {
    const raw = readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    return /^\s*\[\[d1_databases\]\]/m.test(raw);
  } catch {
    return false;
  }
}

function main() {
  const port = process.env.PORT || "8788";

  runStep(process.execPath, [path.join(__dirname, "build-pages.mjs")]);
  if (hasActiveD1Config()) {
    runStep("npx", ["wrangler", "d1", "migrations", "apply", "ekta-deyal-db", "--local"]);
  }

  const workerProc = spawn("npx", ["wrangler", "dev", "--port", port], {
    cwd: rootDir,
    stdio: "inherit",
  });

  const shutdown = () => {
    try { workerProc.kill("SIGTERM"); } catch {}
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  workerProc.on("exit", (code) => {
    process.exit(code ?? 0);
  });
}

main();
