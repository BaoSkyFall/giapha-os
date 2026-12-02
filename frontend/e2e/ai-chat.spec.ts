import type { Page } from "@playwright/test";
import { expect, prepareContext, storageState, test } from "./helpers";

// AC 33: logged-in member chat through Next /ai-advisor -> /api/chat -> AI service; the
// member's session is persisted through NestJS (chat_sessions row owned by that user).
// The assistant is members-only: anonymous visitors get the login prompt.
const QUESTION = "Phạm Phú Thận là ai?";

async function ask(page: Page): Promise<void> {
  await page.goto("/ai-advisor");
  await page.locator("#ai-chat-input").fill(QUESTION);
  const chat = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/chat" && r.request().method() === "POST",
    { timeout: 180_000 },
  );
  await page.getByRole("button", { name: "Gửi" }).click();
  expect((await chat).status()).toBe(200);
  await expect(page.locator('[data-role="thinking"]')).toHaveCount(0, { timeout: 180_000 });
  const answer = page.locator('[data-role="assistant"]').last();
  await expect(answer).toBeVisible();
  await expect(answer.getByTestId("answer-actions")).toBeVisible({ timeout: 30_000 });
  expect((await answer.innerText()).trim().length).toBeGreaterThan(20);
}

test.describe("AI chat", () => {
  test.setTimeout(240_000);

  test("anonymous visitor gets the members-only login prompt", async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    await prepareContext(ctx);
    try {
      const page = await ctx.newPage();
      await page.goto("/ai-advisor");
      await expect(page.getByRole("heading", { name: "Bạn cần đăng nhập" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Đăng nhập", exact: true })).toHaveAttribute("href", "/login?next=/ai-advisor");
      expect((await page.request.get("/api/v1/chat-sessions")).status()).toBe(401);
    } finally {
      await ctx.close();
    }
  });

  test.describe("member", () => {
    test.use({ storageState: storageState("member") });

    test("member gets an answer and the session is persisted via NestJS", async ({ page }) => {
      const list = async () =>
        ((await (await page.request.get("/api/v1/chat-sessions")).json()) as { sessions: Array<{ id: string }> })
          .sessions;
      const before = await list();
      await ask(page);
      let created: { id: string } | undefined;
      await expect
        .poll(async () => {
          created = (await list()).find((s) => !before.some((b) => b.id === s.id));
          return !!created;
        })
        .toBe(true);
      // GET /v1/chat-sessions/:id is scoped to user_id = the member (foreign ids -> 404).
      const res = await page.request.get(`/api/v1/chat-sessions/${created!.id}`);
      expect(res.status()).toBe(200);
      expect(await res.text()).toContain(QUESTION);
      expect((await page.request.delete(`/api/v1/chat-sessions/${created!.id}`)).status()).toBeLessThan(300);
    });
  });
});
