import path from "node:path";
import type { NextConfig } from "next";

const isPagesExport = process.env.CF_PAGES_BUILD === "1";

const nextConfig: NextConfig = {
  distDir: isPagesExport ? ".next-cf" : ".next",
  output: isPagesExport ? "export" : undefined,
  outputFileTracingRoot: path.resolve(__dirname),
  turbopack: {
    root: path.resolve(__dirname),
  },
  allowedDevOrigins: ["192.168.*.*", "10.*.*.*", "127.0.0.1", "localhost"],
  poweredByHeader: false,
  compress: true,
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
