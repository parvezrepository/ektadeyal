// Cloudflare Pages middleware: injects dynamic OpenGraph / Twitter preview metadata
// when sharing deep links like /?x=5&y=-3 or invite links /?x=5&y=-3&invite=1.
declare class HTMLRewriter {
  on(selector: string, handlers: { element(el: { append(html: string, opts?: { html?: boolean }): void }): void }): HTMLRewriter;
  transform(response: Response): Response;
}

interface PagesAssetsEnv {
  ASSETS: { fetch(req: Request): Promise<Response> };
}

interface MiddlewareContext {
  request: Request;
  env: PagesAssetsEnv;
  next: () => Promise<Response>;
}

const INT_RE = /^-?\d+$/;

function escapeAttr(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const onRequest = async (context: MiddlewareContext): Promise<Response> => {
  const url = new URL(context.request.url);
  if (url.pathname !== "/" || context.request.method !== "GET") {
    return context.next();
  }

  const rawX = url.searchParams.get("x");
  const rawY = url.searchParams.get("y");
  if (!rawX || !rawY || !INT_RE.test(rawX) || !INT_RE.test(rawY)) {
    return context.next();
  }

  const response = await context.next();
  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.includes("text/html") || typeof HTMLRewriter === "undefined") {
    return response;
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

  return new HTMLRewriter()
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
};
