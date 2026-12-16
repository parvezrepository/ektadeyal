// Unified local Cloudflare emulator runner:
// 1. Builds Next.js static export (`out/`)
// 2. Applies local D1 migrations (`0001_init.sql`)
// 3. Starts companion WallRoom DO Worker on :8789 and Pages Dev on :8788
import { spawn, spawnSync } from "node:child_process";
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

function main() {
  const port = process.env.PORT || "8788";
  const doPort = process.env.DO_PORT || "8789";

  runStep(process.execPath, [path.join(__dirname, "build-pages.mjs")]);
  runStep("npx", ["wrangler", "d1", "migrations", "apply", "ekta-deyal-db", "--local"]);

  const doProc = spawn(
    "npx",
    ["wrangler", "dev", "-c", "worker/wrangler.toml", "--port", doPort],
    { cwd: rootDir, stdio: "inherit" },
  );

  const pagesProc = spawn(
    "npx",
    ["wrangler", "pages", "dev", "out", "--port", port, "--do", "WALL_ROOM=WallRoom@ekta-deyal-room"],
    { cwd: rootDir, stdio: "inherit" },
  );

  const shutdown = () => {
    try { pagesProc.kill("SIGTERM"); } catch {}
    try { doProc.kill("SIGTERM"); } catch {}
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  pagesProc.on("exit", (code) => {
    try { doProc.kill("SIGTERM"); } catch {}
    process.exit(code ?? 0);
  });
}

main();
