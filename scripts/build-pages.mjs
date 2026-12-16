import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");

const nextDir = path.join(rootDir, ".next-cf");
const outDir = path.join(rootDir, "out");
const apiDir = path.join(rootDir, "src", "app", "api");
const backupRootDir = path.join(rootDir, ".pages-build-backup");
const backupApiDir = path.join(backupRootDir, "api");

// Move src/app/api out of the way so Next.js static export (`output: 'export'`)
// succeeds while Cloudflare Pages Functions (`functions/api/*`) handle /api/*.
function main() {
  let hasBackupToRestore = false;

  if (existsSync(backupApiDir)) {
    if (existsSync(apiDir)) {
      // Stale backup from a prior interrupted run alongside an active src/app/api
      rmSync(backupApiDir, { recursive: true, force: true });
    } else {
      // Interrupted run left src/app/api inside backup; keep it backed up during build and restore in finally
      hasBackupToRestore = true;
    }
  }

  try {
    if (existsSync(apiDir)) {
      mkdirSync(backupRootDir, { recursive: true });
      renameSync(apiDir, backupApiDir);
      hasBackupToRestore = true;
    }

    // Clean stale .next-cf, out, and incremental tsbuildinfo before isolated export build
    if (existsSync(nextDir)) {
      rmSync(nextDir, { recursive: true, force: true });
    }
    if (existsSync(outDir)) {
      rmSync(outDir, { recursive: true, force: true });
    }
    rmSync(path.join(rootDir, "tsconfig.tsbuildinfo"), { force: true });

    const result = spawnSync(process.execPath, [nextBin, "build"], {
      cwd: rootDir,
      env: {
        ...process.env,
        CF_PAGES_BUILD: "1",
      },
      stdio: "inherit",
      shell: false,
    });

    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      return;
    }

    // With custom distDir (".next-cf") + output: "export", Next.js 15 writes static files into nextDir
    if (!existsSync(outDir) && existsSync(nextDir)) {
      renameSync(nextDir, outDir);
    }

    if (!existsSync(outDir)) {
      throw new Error(
        `Expected static export output directory at "${outDir}", but it was not created.`,
      );
    }
  } finally {
    if (hasBackupToRestore && existsSync(backupApiDir)) {
      if (!existsSync(apiDir)) {
        mkdirSync(path.dirname(apiDir), { recursive: true });
        renameSync(backupApiDir, apiDir);
      } else {
        rmSync(backupApiDir, { recursive: true, force: true });
      }
    }

    if (existsSync(backupRootDir) && readdirSync(backupRootDir).length === 0) {
      rmSync(backupRootDir, { recursive: true, force: true });
    }
  }
}

main();
