import type { Page } from "@playwright/test";
import { expect, prepareContext, storageState, test } from "./helpers";

// AC 33: anonymous + logged-in member chat through Next /ai-advisor -> /api/chat -> AI service;
// the member's session is persisted through NestJS (chat_sessions row owned by that user).
const QUESTION = "Phạm Phú Thận là ai?";

async function ask(page: Page): Promise<void> {
  await page.goto("/ai-advisor");
  await page
    .getByPlaceholder("Hỏi về bất kỳ thành viên, sự kiện hoặc lịch sử tộc Phạm Phú...")
    .fill(QUESTION);
  const chat = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/chat" && r.request().method() === "POST",
    { timeout: 180_000 },
  );
  await page.getByRole("button", { name: "Gửi" }).click();
  expect((await chat).status()).toBe(200);
  await expect(page.getByText("Đang tìm kiếm trong gia phả...")).toHaveCount(0, { timeout: 180_000 });
  const answer = page
    .locator("div.justify-start")
    .filter({ has: page.getByText("temple_buddhist", { exact: true }) })
    .last();
  await expect(answer).toBeVisible();
  const text = (await answer.innerText()).replace("temple_buddhist", "").trim();
  expect(text.length).toBeGreaterThan(20);
}

test.describe("AI chat", () => {
  test.setTimeout(240_000);

  test("anonymous visitor gets an answer (no server persistence)", async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    await prepareContext(ctx);
    try {
      const page = await ctx.newPage();
      await ask(page);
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
