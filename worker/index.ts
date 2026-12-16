import { handleApiRequest } from "../src/lib/server";
import type { CloudflareEnv } from "../src/lib/wall";

export { WallRoom } from "./wall-room";

declare class HTMLRewriter {
  on(
    selector: string,
    handlers: {
      element(el: { append(html: string, opts?: { html?: boolean }): void }): void;
    },
  ): HTMLRewriter;
  transform(response: Response): Response;
}

interface WorkerAssetsEnv extends CloudflareEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const INT_RE = /^-?\d+$/;

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "SAMEORIGIN");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!headers.has("Permissions-Policy")) {
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleRootWithOg(request: Request, env: WorkerAssetsEnv): Promise<Response> {
  const url = new URL(request.url);
  const response = await env.ASSETS.fetch(request);

  if (url.pathname !== "/" || request.method !== "GET") {
    return applySecurityHeaders(response);
  }

  const rawX = url.searchParams.get("x");
  const rawY = url.searchParams.get("y");
  if (!rawX || !rawY || !INT_RE.test(rawX) || !INT_RE.test(rawY)) {
    return applySecurityHeaders(response);
  }

  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.includes("text/html") || typeof HTMLRewriter === "undefined") {
    return applySecurityHeaders(response);
  }

  const x = Number(rawX) === 0 ? 0 : Number(rawX);
  const y = Number(rawY) === 0 ? 0 : Number(rawY);
  const isInvite = url.searchParams.get("invite") === "1";
  const imageUrl = `${url.origin}/api/og?x=${x}&y=${y}`;
  const ogTitle = isInvite
    ? `একটা দেয়ালে (${x}, ${y}) তোমার জন্য খালি জায়গা অপেক্ষা করছে!`
    : `একটা দেয়াল — টাইল (${x}, ${y}) দেখো!`;
  const ogDesc = isInvite
    ? "তোমার বন্ধু তোমাকে দেয়ালের পাশে আঁকতে ডেকেছে — কোনো লগইন ছাড়াই এখনই আঁকো!"
    : "সবাই মিলে আঁকা অন্তহীন দেয়ালে এই ছবিটি দেখো এবং পাশে নিজের ছবি বসাও।";

  const rewritten = new HTMLRewriter()
    .on("head", {
      element(el) {
        el.append(
          `<meta property="og:title" content="${escapeAttr(ogTitle)}" />` +
            `<meta property="og:description" content="${escapeAttr(ogDesc)}" />` +
            `<meta property="og:image" content="${escapeAttr(imageUrl)}" />` +
            `<meta name="twitter:card" content="summary_large_image" />` +
            `<meta name="twitter:title" content="${escapeAttr(ogTitle)}" />` +
            `<meta name="twitter:image" content="${escapeAttr(imageUrl)}" />`,
          { html: true },
        );
      },
    })
    .transform(response);

  return applySecurityHeaders(rewritten);
}

const worker = {
  async fetch(request: Request, env: WorkerAssetsEnv, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApiRequest(request, env, (p) => ctx.waitUntil(p));
    }
    return handleRootWithOg(request, env);
  },
};

export default worker;
