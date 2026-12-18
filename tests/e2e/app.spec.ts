import { expect, test, type Page } from "@playwright/test";

async function waitForWallReady(page: Page) {
  await expect(page.getByRole("heading", { name: "একটা দেয়াল", exact: true })).toBeVisible();
  await expect(page.getByText(/এখন পর্যন্ত \d+টা ছবি, \d+ জন শিল্পী/)).toBeVisible({
    timeout: 15_000,
  });
}

test.describe("Ekta Deyal (একটা দেয়াল) Clean Flat Wall E2E (Phases 1–5)", () => {
  test("Phase 1: starts clean at (0,0) with zero console errors, flat wall, and pan/zoom", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");
    await waitForWallReady(page);

    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.getByText(/google|sign in|log in/i)).toHaveCount(0);
    await expect(page.getByText("আজ আঁকা বাকি")).toBeVisible();
    await expect(page.getByRole("button", { name: /কেন্দ্রে ফিরো/ })).toBeVisible();
    await expect(page.getByTestId("online-count-badge")).toContainText("১", { timeout: 8_000 });

    // First-visitor light guide + skip & sound mute toggle (default muted)
    const guide = page.getByTestId("first-visitor-guide");
    await expect(guide).toBeVisible();
    await page.getByTestId("onboarding-next-btn").click();
    await expect(guide).toContainText("২/৩");
    await page.getByTestId("onboarding-skip-btn").click();
    await expect(guide).toHaveCount(0);

    const soundBtn = page.getByTestId("toggle-sound-btn");
    await expect(soundBtn).toHaveAttribute("aria-pressed", "false");
    await expect(soundBtn).toContainText("মিউট");
    await soundBtn.click();
    await expect(soundBtn).toHaveAttribute("aria-pressed", "true");
    await expect(soundBtn).toContainText("সাউন্ড");
    await soundBtn.click();
    await expect(soundBtn).toHaveAttribute("aria-pressed", "false");

    // Clean start: soft floating invite at (0,0) and zero boxy "+" frontier tiles
    const originInvite = page.getByTestId("origin-invite-btn");
    await expect(originInvite).toBeVisible();
    await expect(page.locator('[data-tile-status="frontier"]')).toHaveCount(0);

    // 3D Gallery Wall mode toggles cleanly
    await expect(page.getByTestId("wall-canvas")).toHaveAttribute("data-3d-mode", "false");
    await page.getByTestId("toggle-3d-btn").click();
    await expect(page.getByTestId("wall-canvas")).toHaveAttribute("data-3d-mode", "true");
    await page.getByTestId("toggle-3d-btn").click();
    await expect(page.getByTestId("wall-canvas")).toHaveAttribute("data-3d-mode", "false");

    // Character mode is OFF by default; clicking character icon button reveals 3D character + control bar
    const myPencil = page.getByTestId("my-pencil-avatar");
    await expect(myPencil).toHaveCount(0);
    await page.getByTestId("toggle-avatar-btn").click();
    await expect(myPencil).toBeVisible();
    await expect(page.getByTestId("avatar-control-bar")).toBeVisible();

    const startBox = (await myPencil.boundingBox())!;
    await page.keyboard.down("Shift");
    await page.keyboard.down("ArrowRight");
    await page.waitForTimeout(320);
    await expect(myPencil).toHaveAttribute("data-sprinting", "true");
    await page.keyboard.up("ArrowRight");
    await page.keyboard.up("Shift");
    const movedBox = (await myPencil.boundingBox())!;
    expect(movedBox.x).toBeGreaterThan(startBox.x + 20);

    // Rename character + send 10s ephemeral chat message
    await page.getByTestId("avatar-name-input").fill("রঙতুলি");
    await page.getByTestId("avatar-name-save-btn").click();
    await expect(myPencil).toContainText("রঙতুলি");

    await page.getByTestId("avatar-chat-input").fill("হ্যালো বন্ধুরা!");
    await page.getByTestId("avatar-chat-send").click();
    await expect(page.getByTestId("my-chat-bubble")).toContainText("হ্যালো বন্ধুরা!");

    // Anti-clutter focus toggle + toggling Character button OFF hides character cleanly
    await page.getByTestId("toggle-focus-mode-btn").click();
    await expect(page.getByTestId("toggle-focus-mode-btn")).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("toggle-focus-mode-btn").click();
    await page.getByTestId("toggle-avatar-btn").click();
    await expect(myPencil).toHaveCount(0);

    await page.getByRole("button", { name: /কেন্দ্রে ফিরো/ }).click();
    await page.waitForTimeout(420);

    const viewport = page.viewportSize()!;
    const box = (await originInvite.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(80);
    expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(80);

    // Community Wall Rules modal opens cleanly and closes
    await page.getByTestId("rules-btn").click();
    await expect(page.getByTestId("rules-modal")).toBeVisible();
    await page.getByRole("button", { name: "বুঝেছি, চলো আঁকি!" }).click();
    await expect(page.getByTestId("rules-modal")).toHaveCount(0);

    // Zero console errors (e.g. no failing WS / favicon 404)
    expect(consoleErrors).toEqual([]);
  });

  test("Phase 2 (mobile 390x844): claims (0,0), uses Studio tools without countdown, submits, and shows recovery card", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await waitForWallReady(page);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(2);

    // Verify mobile chat bar stacks above bottom controls with zero overlap, stays >= 16px, and enters compact keyboard mode
    await page.getByTestId("toggle-avatar-btn").click();
    const controlBarBox = (await page.getByTestId("avatar-control-bar").boundingBox())!;
    const bottomAsideBox = (await page.getByLabel("দেয়াল তথ্য ও নিয়ন্ত্রণ").boundingBox())!;
    expect(controlBarBox.y + controlBarBox.height).toBeLessThanOrEqual(bottomAsideBox.y + 2);

    await page.getByTestId("toggle-name-edit-btn").click();
    await expect(page.getByTestId("avatar-name-input")).toBeVisible();
    await page.getByTestId("toggle-name-edit-btn").click();

    const chatInput = page.getByTestId("avatar-chat-input");
    const chatFontSize = await chatInput.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(chatFontSize).toBeGreaterThanOrEqual(16);

    await chatInput.focus();
    await expect(page.getByTestId("close-chat-keyboard-btn")).toBeVisible();
    await expect(page.getByLabel("দেয়াল তথ্য ও নিয়ন্ত্রণ")).toBeHidden();
    await chatInput.fill("মোবাইল থেকে দারুণ আড্ডা চলছে বন্ধুদের সাথে!");
    await page.getByTestId("avatar-chat-send").click();
    await expect(page.getByTestId("my-chat-bubble")).toContainText("মোবাইল থেকে দারুণ আড্ডা চলছে বন্ধুদের সাথে!");
    await page.getByTestId("close-chat-keyboard-btn").click();
    await expect(page.getByLabel("দেয়াল তথ্য ও নিয়ন্ত্রণ")).toBeVisible();
    await page.getByTestId("toggle-avatar-btn").click();

    const originInvite = page.getByTestId("origin-invite-btn");
    await expect(originInvite).toBeVisible();
    await originInvite.click();

    const studio = page.getByTestId("drawing-studio");
    await expect(studio).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("studio-rules-banner")).toBeVisible();
    await expect(page.getByTestId("studio-timer")).toHaveCount(0);

    // Check 1x zoom reset pill on Studio 2x zoom and small 360x667 overflow
    await page.getByRole("button", { name: "2x" }).click();
    await expect(page.getByTestId("studio-zoom-reset-btn")).toBeVisible();
    await page.getByTestId("studio-zoom-reset-btn").click();
    await expect(page.getByTestId("studio-zoom-reset-btn")).toHaveCount(0);
    await page.setViewportSize({ width: 360, height: 667 });
    const smallOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(smallOverflow).toBeLessThanOrEqual(2);
    await page.setViewportSize({ width: 390, height: 844 });

    const preview = page.getByTestId("studio-preview-canvas");
    const box = (await preview.boundingBox())!;

    // Pick Coral + Teal strokes + Rect + Undo/Redo + Clear confirm
    await page.getByRole("button", { name: "কোরাল" }).click();
    await page.mouse.move(box.x + 60, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 150, box.y + 130, { steps: 5 });
    await page.mouse.up();

    await page.getByRole("button", { name: "টিল" }).click();
    await page.getByTestId("tool-rect").click();
    await page.getByTestId("shape-fill-toggle").click();
    await page.mouse.move(box.x + 50, box.y + 140);
    await page.mouse.down();
    await page.mouse.move(box.x + 110, box.y + 200, { steps: 4 });
    await page.mouse.up();

    await page.getByTestId("studio-undo").click();
    await page.getByTestId("studio-redo").click();

    await page.getByTestId("studio-clear").click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByTestId("confirm-clear-btn").click();
    await page.getByTestId("studio-undo").click();

    // Eyedropper picks color from drawn canvas and auto-switches back to Brush
    await page.getByTestId("tool-eyedropper").click();
    await page.mouse.click(box.x + 80, box.y + 170);
    await expect(page.getByTestId("eyedropper-hint")).toBeVisible();
    await expect(page.getByTestId("tool-brush")).toHaveAttribute("aria-pressed", "true");

    // Sticker stamp, draggable text preview + inline text tool & optional caption
    await page.getByTestId("tool-stamp").click();
    await page.getByTestId("stamp-⭐").click();
    await page.mouse.click(box.x + 120, box.y + 90);
    await page.getByTestId("tool-text").click();
    await page.mouse.click(box.x + 100, box.y + 110);
    await expect(page.getByTestId("studio-text-prompt")).toBeVisible();
    await page.getByPlaceholder("বাংলা বা ইংরেজিতে লিখো…").fill("হ্যালো");
    await page.getByTestId("text-drag-preview-btn").click();
    const floatingTextEl = page.getByTestId("floating-text-overlay");
    await expect(floatingTextEl).toBeVisible();
    const ftBox = (await floatingTextEl.boundingBox())!;
    await page.mouse.move(ftBox.x + ftBox.width / 2, ftBox.y + ftBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(ftBox.x + ftBox.width / 2 + 24, ftBox.y + ftBox.height / 2 + 16, { steps: 3 });
    await page.mouse.up();
    await page.getByTestId("floating-text-commit-btn").click();
    await expect(floatingTextEl).toHaveCount(0);

    await page.getByTestId("tool-text").click();
    await page.mouse.click(box.x + 140, box.y + 160);
    await expect(page.getByTestId("studio-text-prompt")).toBeVisible();
    await page.getByPlaceholder("বাংলা বা ইংরেজিতে লিখো…").fill("একটা দেয়াল");
    await page.getByRole("button", { name: "লেখা বসাও" }).click();
    await page.getByTestId("studio-title-input").fill("রঙিন সকাল");

    await page.getByRole("button", { name: "দেয়ালে বসাও" }).click();
    await expect(studio).toHaveCount(0, { timeout: 10_000 });

    const firstCard = page.getByTestId("first-draw-recovery-card");
    await expect(firstCard).toBeVisible({ timeout: 10_000 });
    await expect(firstCard.getByText("তোমার code screenshot নিয়ে রাখো")).toBeVisible();
    await expect(page.getByTestId("copy-invite-btn")).toBeVisible();
    await expect(page.getByTestId("post-submit-postcard-btn")).toBeVisible();
    await firstCard.getByRole("button", { name: "ঠিক আছে" }).click();

    await expect(page.getByTestId("daily-status-pill")).toContainText("আজ আঁকা বাকি (৪/৫)");
    await expect(page.locator('[data-tile-id="0,0"]')).toHaveAttribute("data-tile-status", "filled");
    await expect(page.locator('[data-tile-status="frontier"]')).toHaveCount(0);
  });

  test("Phase 3, 4 & 5: two-browser sync, detail sheet, share link, report, recovery restore & timelapse", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    await pageA.goto("/");
    await pageB.goto("/");
    await waitForWallReady(pageA);
    await waitForWallReady(pageB);

    // New visitor landing automatically picks clean free space (not overlapping already-filled (0,0))
    await expect(pageA.getByTestId("origin-invite-btn")).toHaveCount(0);

    // Navigate explicitly to (0,0) neighborhood so Browser A can draw right beside (0,0) on (1,0)
    await pageA.goto("/?x=0&y=0");
    await pageB.goto("/?x=0&y=0");
    await waitForWallReady(pageA);
    await waitForWallReady(pageB);

    // Live online badge tracks concurrent visitors across two browsers
    await expect(pageA.getByTestId("online-count-badge")).toContainText("২", { timeout: 8_000 });
    await expect(pageB.getByTestId("online-count-badge")).toContainText("২", { timeout: 8_000 });

    // Realtime multiplayer characters & 10s live speech bubble sync across two browsers without reload
    await pageA.getByTestId("toggle-avatar-btn").click();
    await pageB.getByTestId("toggle-avatar-btn").click();
    await expect(pageB.locator('[data-testid^="other-pencil-avatar-"]').first()).toBeVisible({ timeout: 8_000 });
    await pageA.getByTestId("avatar-chat-input").fill("এসো একসাথে আঁকি!");
    await pageA.getByTestId("avatar-chat-send").click();
    await expect(pageB.getByTestId("other-chat-bubble")).toContainText("এসো একসাথে আঁকি!", { timeout: 8_000 });

    // Zooming out & panning (triggering /api/tiles fetch) keeps remote character visible without wiping
    await pageB.getByRole("button", { name: "জুম কমাও" }).click();
    await pageB.getByRole("button", { name: "জুম কমাও" }).click();
    await pageB.mouse.move(pageB.viewportSize()!.width / 2, pageB.viewportSize()!.height / 2);
    await pageB.mouse.down();
    await pageB.mouse.move(pageB.viewportSize()!.width / 2 + 120, pageB.viewportSize()!.height / 2, { steps: 3 });
    await pageB.mouse.up();
    await pageB.waitForTimeout(300);
    await expect(pageB.locator('[data-testid^="other-pencil-avatar-"]').first()).toBeVisible({ timeout: 8_000 });

    await pageA.getByTestId("toggle-avatar-btn").click();
    await expect(pageB.locator('[data-testid^="other-pencil-avatar-"]')).toHaveCount(0, { timeout: 8_000 });
    await pageB.getByTestId("toggle-avatar-btn").click();

    // Quick-draw button opens an open spot on the wall immediately
    await expect(pageA.getByTestId("quick-draw-btn")).toBeVisible();
    // Clicking anywhere on empty wall space or frontier opens Studio
    const emptyClickX = pageA.viewportSize()!.width / 2 + 260;
    const emptyClickY = pageA.viewportSize()!.height / 2 - 130;
    await pageA.mouse.click(emptyClickX, emptyClickY);
    await expect(pageA.getByTestId("drawing-studio")).toBeVisible({ timeout: 10_000 });
    await pageA.getByRole("button", { name: "বাতিল" }).click();
    await expect(pageA.getByTestId("drawing-studio")).toHaveCount(0);

    // Click exact tile (1,0) on the open wall right beside (0,0) (TILE_PITCH = 192px east of center at 1x zoom)
    await pageA.mouse.click(pageA.viewportSize()!.width / 2 + 192, pageA.viewportSize()!.height / 2);
    await expect(pageA.getByTestId("drawing-studio")).toBeVisible({ timeout: 10_000 });
    // Neighboring drawing (0,0) is seamlessly glued right next to (1,0) inside the studio!
    await expect(pageA.getByTestId("studio-neighbor-0-0")).toBeVisible();

    const preview = pageA.getByTestId("studio-preview-canvas");
    const box = (await preview.boundingBox())!;
    await pageA.getByRole("button", { name: "কোরাল" }).click();
    await pageA.mouse.move(box.x + 80, box.y + 80);
    await pageA.mouse.down();
    await pageA.mouse.move(box.x + 190, box.y + 190, { steps: 5 });
    await pageA.mouse.up();

    // Browser B watches Browser A's strokes live on (1,0) BEFORE submit, and cannot enter/overwrite it!
    await expect(pageB.getByTestId("live-preview-1-0")).toBeVisible({ timeout: 8_000 });
    await pageB.locator('[data-tile-id="1,0"]').click();
    await expect(pageB.getByTestId("drawing-studio")).toHaveCount(0);
    await expect(pageB.getByText(/\(1, 0\) — কেউ এখন লাইভ আঁকছে/)).toBeVisible();

    await pageA.getByTestId("studio-title-input").fill("বন্ধুদের দেয়াল");
    await pageA.getByRole("button", { name: "দেয়ালে বসাও" }).click();

    const firstCard = pageA.getByTestId("first-draw-recovery-card");
    await expect(firstCard).toBeVisible({ timeout: 10_000 });
    const recoveryCode = await pageA.getByTestId("first-draw-code-value").innerText();
    await firstCard.getByRole("button", { name: "ঠিক আছে" }).click();

    // Browser B sees (1,0) filled live without reload
    const tileInB = pageB.locator('[data-tile-id="1,0"]');
    await expect(tileInB).toHaveAttribute("data-tile-status", "filled", { timeout: 13_000 });

    // Open Detail Sheet, verify caption, react ❤️, copy share link & report
    await tileInB.click();
    await expect(pageB.getByRole("dialog")).toBeVisible();
    await expect(pageB.getByText("বন্ধুদের দেয়াল")).toBeVisible();
    await pageB.getByTestId("react-love").click();
    await expect(pageB.getByTestId("react-love")).toContainText("১");
    await expect(pageB.getByTestId("comments-section")).toBeVisible();
    await pageB.getByTestId("comment-input").fill("দারুণ এঁকেছো বন্ধু!");
    await pageB.getByTestId("comment-submit-btn").click();
    await expect(pageB.getByTestId("comments-section")).toContainText("দারুণ এঁকেছো বন্ধু!", { timeout: 10_000 });
    await expect(pageB.getByTestId("comments-section")).toContainText("মন্তব্য (১)");
    await pageB.getByTestId("edit-comment-btn").click();
    await pageB.getByTestId("edit-comment-input").fill("দারুণ এঁকেছো প্রিয়!");
    await pageB.getByTestId("save-comment-edit-btn").click();
    await expect(pageB.getByTestId("comments-section")).toContainText("দারুণ এঁকেছো প্রিয়!", { timeout: 10_000 });
    await pageB.getByTestId("delete-comment-btn").click();
    await expect(pageB.getByTestId("comments-section")).toContainText("মন্তব্য (০)", { timeout: 10_000 });
    await expect(pageB.getByTestId("edit-tile-btn")).toHaveCount(0);
    await expect(pageB.getByText(/টাইল \(1, 0\)/)).toBeVisible();

    // Owner (pageA) edits own drawing in place while keeping existing reactions
    await pageA.locator('[data-tile-id="1,0"]').click();
    await expect(pageA.getByTestId("edit-tile-btn")).toBeVisible({ timeout: 10_000 });
    await pageA.getByTestId("edit-tile-btn").click();
    const editStudio = pageA.getByTestId("drawing-studio");
    await expect(editStudio).toBeVisible({ timeout: 10_000 });
    await expect(pageA.getByTestId("studio-title-input")).toHaveValue("বন্ধুদের দেয়াল");
    await pageA.getByTestId("studio-title-input").fill("আপডেটেড দেয়াল");
    await pageA.getByRole("button", { name: "আপডেট সেভ করো" }).click();
    await expect(editStudio).toHaveCount(0, { timeout: 10_000 });
    await pageA.locator('[data-tile-id="1,0"]').click();
    await expect(pageA.getByText("আপডেটেড দেয়াল")).toBeVisible({ timeout: 10_000 });
    await expect(pageA.getByTestId("react-love")).toContainText("১");
    await pageA.keyboard.press("Escape");
    await expect(pageB.getByTestId("tile-native-share-btn")).toBeVisible();
    await pageB.getByRole("button", { name: "কপি করো" }).click();
    await pageB.getByRole("button", { name: "রিপোর্ট করো" }).click();
    await pageB.getByRole("button", { name: "রিপোর্ট পাঠাও" }).click();
    await expect(pageB.getByText("রিপোর্ট গ্রহণ করা হয়েছে")).toBeVisible({ timeout: 10_000 });
    await pageB.getByRole("button", { name: "বন্ধ করো" }).click();

    // Hall of Fame shows (1,0) ranked after ❤️ reaction
    await pageB.getByTestId("hall-of-fame-btn").click();
    await expect(pageB.getByTestId("hall-item-1-0")).toBeVisible({ timeout: 10_000 });
    await pageB.getByRole("button", { name: "সেরা আঁকা বন্ধ করো" }).click();

    // Invite link /?x=2&y=0&invite=1 highlights spot for friend
    await pageB.goto("/?x=2&y=0&invite=1");
    await waitForWallReady(pageB);
    await expect(pageB.getByTestId("invited-spot-btn")).toBeVisible();

    // Share link /?x=1&y=0 centres (1,0)
    await pageB.goto("/?x=1&y=0");
    await waitForWallReady(pageB);
    const sharedBox = (await pageB.locator('[data-tile-id="1,0"]').boundingBox())!;
    const vpB = pageB.viewportSize()!;
    expect(Math.abs(sharedBox.x + sharedBox.width / 2 - vpB.width / 2)).toBeLessThan(110);

    // Restore Browser A's code in Browser C
    const contextC = await browser.newContext();
    const pageC = await contextC.newPage();
    await pageC.goto("/");
    await waitForWallReady(pageC);
    await pageC.getByRole("button", { name: "রিকভারি কোড" }).click();
    await pageC.getByLabel("পুরনো রিকভারি কোড দিয়ে পরিচয় ফিরিয়ে আনো").fill(recoveryCode);
    await pageC.getByRole("button", { name: "ফিরিয়ে আনো" }).click();
    await expect(pageC.getByText(/তোমার পরিচয় ফিরে এসেছে/)).toBeVisible({ timeout: 10_000 });
    await expect(pageC.getByRole("button", { name: "বন্ধ করো" })).toBeVisible();
    await pageC.getByRole("button", { name: "বন্ধ করো" }).click();
    await expect(pageC.getByTestId("daily-status-pill")).toContainText("আজ আঁকা বাকি (৪/৫)");

    // Timelapse plays the drawings
    await pageC.goto("/timelapse");
    await expect(pageC.getByText("একটা দেয়াল — টাইমল্যাপ্স")).toBeVisible();
    const counter = pageC.getByTestId("timelapse-counter");
    const playBtn = pageC.getByTestId("timelapse-play");
    await expect(counter).toContainText(/টা ছবি/, { timeout: 15_000 });
    await expect(playBtn).toBeEnabled();
    await playBtn.click();
    await pageC.waitForTimeout(400);
    await expect(counter).toContainText(/2টা ছবি/);

    // Admin Panel (/admin): log in, review reported tile (1,0), hide it, reset daily limits, and verify on /
    await pageC.goto("/admin");
    await expect(pageC.getByText("অ্যাডমিন প্যানেল")).toBeVisible();
    await pageC.getByLabel("Admin Secret (ADMIN_SECRET)").fill(
      process.env.PLAYWRIGHT_ADMIN_SECRET || process.env.ADMIN_SECRET || "e2e-verify-secret",
    );
    await pageC.getByRole("button", { name: "প্রবেশ করো" }).click();
    const reportedCard = pageC.getByTestId("admin-drawing-1-0");
    await expect(reportedCard).toBeVisible({ timeout: 10_000 });
    await reportedCard.getByRole("button", { name: "লুকাও" }).click();
    await expect(reportedCard.getByText("লুকানো", { exact: true })).toBeVisible({ timeout: 10_000 });

    // One-click global daily limit reset + Admin vertical scroll check + realistic Bamboo wall theme switcher + Daily Challenge prompt
    await pageC.getByTestId("admin-reset-limits-btn").click();
    await expect(pageC.getByText(/ডেইলি লিমিট রিসেট হয়েছে/)).toBeVisible({ timeout: 10_000 });
    const adminScrolled = await pageC.evaluate(() => {
      const m = document.querySelector("main")!;
      m.scrollTop = 200;
      return { scrollHeight: m.scrollHeight, clientHeight: m.clientHeight, scrollTop: m.scrollTop };
    });
    expect(adminScrolled.scrollHeight).toBeGreaterThanOrEqual(adminScrolled.clientHeight);
    await pageC.getByTestId("admin-theme-bamboo").click();
    await expect(pageC.getByTestId("admin-theme-bamboo")).toHaveAttribute("aria-pressed", "true");
    await pageC.getByTestId("admin-prompt-input").fill("বৃষ্টি ও চা ☕");
    await pageC.getByTestId("admin-save-prompt-btn").click();
    await expect(pageC.getByText(/চ্যালেঞ্জ প্রম্পট দেয়ালে লাইভ সেট হয়েছে/)).toBeVisible({ timeout: 10_000 });

    // Admin toggles Timelapse visibility OFF -> hidden on wall header & /timelapse shows disabled notice; then restores it
    await pageC.getByTestId("admin-toggle-timelapse-btn").click();
    await expect(pageC.getByTestId("admin-timelapse-status")).toContainText("লুকানো আছে", { timeout: 10_000 });

    await pageC.goto("/?x=1&y=0");
    await waitForWallReady(pageC);
    await expect(pageC.locator("main")).toHaveAttribute("data-wall-theme", "bamboo");
    await expect(pageC.locator('[data-tile-id="1,0"]')).toHaveAttribute("data-tile-hidden", "true");
    await expect(pageC.getByTestId("daily-status-pill")).toContainText("আজ আঁকা বাকি (৫/৫)");
    await expect(pageC.getByTestId("daily-prompt-banner")).toContainText("বৃষ্টি ও চা ☕");
    await expect(pageC.getByTestId("timelapse-link")).toHaveCount(0);

    await pageC.goto("/timelapse");
    await expect(pageC.getByTestId("timelapse-disabled-notice")).toBeVisible({ timeout: 10_000 });

    await pageC.goto("/admin");
    await expect(pageC.getByTestId("admin-toggle-timelapse-btn")).toBeVisible({ timeout: 10_000 });
    await pageC.getByTestId("admin-toggle-timelapse-btn").click();
    await expect(pageC.getByTestId("admin-timelapse-status")).toContainText("চালু আছে", { timeout: 10_000 });

    // Timelapse inherits Admin-set bamboo theme when enabled
    await pageC.goto("/timelapse");
    await expect(pageC.locator("main")).toHaveAttribute("data-wall-theme", "bamboo");
    await pageC.goto("/?x=1&y=0");
    await waitForWallReady(pageC);
    await expect(pageC.getByTestId("timelapse-link")).toBeVisible();

    // Smooth trackpad pan & zoom on wall canvas
    await pageC.mouse.move(pageC.viewportSize()!.width / 2, pageC.viewportSize()!.height / 2);
    await pageC.mouse.wheel(30, 15);
    await pageC.mouse.wheel(0, -120);

    // Hall of Fame button opens modal and shows reacted art leaderboard (note 1,0 was hidden, test modal opens cleanly)
    await pageC.getByTestId("hall-of-fame-btn").click();
    await expect(pageC.getByTestId("hall-of-fame-modal")).toBeVisible();
    await pageC.getByRole("button", { name: "সেরা আঁকা বন্ধ করো" }).click();

    // 2x2 big space mode is removed; 1x1 quick-draw + Studio Daily Challenge prompt works cleanly
    await expect(pageC.getByTestId("draw-size-2")).toHaveCount(0);
    await pageC.getByTestId("quick-draw-btn").click();
    await expect(pageC.getByTestId("studio-daily-prompt")).toContainText("বৃষ্টি ও চা ☕", { timeout: 10_000 });
    const singlePreview = pageC.getByTestId("studio-preview-canvas");
    const singleBox = (await singlePreview.boundingBox())!;
    await pageC.mouse.move(singleBox.x + 60, singleBox.y + 60);
    await pageC.mouse.down();
    await pageC.mouse.move(singleBox.x + singleBox.width - 60, singleBox.y + singleBox.height - 60, { steps: 4 });
    await pageC.mouse.up();
    await pageC.getByRole("button", { name: "দেয়ালে বসাও" }).click();
    await pageC.getByTestId("share-draw-card").getByRole("button", { name: "ঠিক আছে" }).click({ timeout: 10_000 });
    await expect(pageC.getByTestId("daily-status-pill")).toContainText("আজ আঁকা বাকি (৪/৫)");

    // Admin Full Wall Reset wipes drawings cleanly and broadcasts to live clients
    await pageC.goto("/admin");
    await pageC.getByTestId("admin-clear-wall-btn").click();
    await pageC.getByTestId("admin-clear-wall-confirm").click();
    await expect(pageC.getByText(/পুরো দেয়াল পরিষ্কার ও রিসেট হয়েছে/)).toBeVisible({ timeout: 10_000 });
    await pageC.goto("/");
    await waitForWallReady(pageC);
    await expect(pageC.getByText("এখন পর্যন্ত 0টা ছবি, 0 জন শিল্পী")).toBeVisible({ timeout: 10_000 });

    await contextA.close();
    await contextB.close();
    await contextC.close();
  });
});
