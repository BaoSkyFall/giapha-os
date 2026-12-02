import type { Locator, Page } from "@playwright/test";
import { account, expect, storageState, test } from "./helpers";

/**
 * AI advisor v2 (plan 6.3). Runs on the local stack against giapha_e2e seeded with the synthetic
 * persons of backend/test/fixtures/db/e2e-ai-persons.json and rag started with LLM_STUB=1.
 * Projects: `desktop` (1440×900) runs every flow; `mobile-390` runs the drawer/overflow checks.
 */

test.use({ storageState: storageState("member") });
test.setTimeout(240_000);

type SessionRow = { id: string; title: string | null; pinned?: boolean; archived?: boolean };
type StoredMessage = { role: string; content: string; structured?: unknown };

const input = (page: Page) => page.locator("#ai-chat-input");
const assistants = (page: Page) => page.locator('[data-role="assistant"]');

async function listSessions(page: Page, archived = false): Promise<SessionRow[]> {
  const res = await page.request.get(`/api/chat/sessions${archived ? "?archived=true" : ""}`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { sessions: SessionRow[] }).sessions;
}

async function sessionMessages(page: Page, id: string): Promise<StoredMessage[]> {
  const res = await page.request.get(`/api/chat/sessions/${id}`);
  if (res.status() === 404) return [];
  return ((await res.json()) as { session: { messages: StoredMessage[] } }).session.messages;
}

/**
 * Sends `question` and resolves with the settled answer: reveal done and actions shown, or a
 * candidate picker (disambiguation answers have no copy/regenerate actions by design).
 */
async function ask(page: Page, question: string): Promise<Locator> {
  const before = await assistants(page).count();
  await input(page).fill(question);
  await page.getByRole("button", { name: "Gửi" }).click();
  const answer = assistants(page).nth(before);
  await expect(
    answer.getByTestId("answer-actions").or(answer.getByTestId("candidate-picker")).first(),
  ).toBeVisible({ timeout: 180_000 });
  await expect(page.getByRole("button", { name: "Dừng" })).toHaveCount(0, { timeout: 30_000 });
  return answer;
}

/** Markdown hard breaks (two trailing spaces) are not kept in storage; compare line by line. */
const lines = (s: string | undefined) =>
  (s ?? "")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();

/** Id of the session whose title starts with `question` (created by the first turn). */
async function sessionIdFor(page: Page, question: string): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(async () => {
      id = (await listSessions(page)).find((s) => (s.title ?? "").startsWith(question.slice(0, 40)))?.id;
      return !!id;
    })
    .toBe(true);
  return id!;
}

async function cleanup(page: Page, ids: string[]): Promise<void> {
  for (const id of ids) await page.request.delete(`/api/chat/sessions/${id}`);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll).toBeLessThanOrEqual(client);
}

test.describe("desktop", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "desktop", "desktop-only flow");
  });

  test("welcome greets the member by first name; /tra-cuu-ai redirects", async ({ page }) => {
    await page.goto("/tra-cuu-ai");
    await expect(page).toHaveURL(/\/ai-advisor$/);
    const name = account("member").fullName.trim();
    const tokens = name.split(/\s+/);
    const first = /^phạm phú /i.test(name) && tokens.length > 2 ? tokens.slice(2).join(" ") : tokens.at(-1)!;
    await expect(page.getByRole("heading", { level: 1 })).toContainText(`Chào ${first}`);
    await expect(page.getByRole("radio", { name: "Tra cứu gia phả" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "Lịch âm" })).toBeVisible();
    for (const t of ["Tra cứu thành viên", "Quan hệ xưng hô", "Ngày giỗ & lễ", "Lịch sử dòng họ"]) {
      await expect(page.getByRole("button", { name: new RegExp(t) })).toBeVisible();
    }
    await expect(page.getByText("Phiên bản thử nghiệm")).toBeVisible();
  });

  test("person card: Thần chủ, Mộ phần, giỗ, profile link; reopen shows the same card", async ({ page }) => {
    const q = "Phạm Phú Thần Chủ Mẫu là ai?";
    await page.goto("/ai-advisor");
    const answer = await ask(page, q);
    const card = answer.getByTestId("person-card");
    await expect(card).toBeVisible();
    await expect(card.locator('[data-fact="than_chu"]')).toContainText("Đệ cửu thế");
    await expect(card.locator('[data-fact="mo_phan"]')).toContainText("Gò Mả");
    await expect(card.locator('[data-fact="gio"]')).toContainText("24/11 Âm lịch");
    await expect(card.getByRole("link", { name: /Xem hồ sơ/ })).toHaveAttribute(
      "href",
      /^\/dashboard\/members\/e2e00000-/,
    );
    const snapshot = (await card.textContent()) ?? "";

    const id = await sessionIdFor(page, q);
    await page.reload();
    await page.locator(`[data-session-id="${id}"] button`).first().click();
    await expect(assistants(page).first().getByTestId("person-card")).toHaveText(snapshot);
    await cleanup(page, [id]);
  });

  test("disambiguation → pick marks the selection and answers about that person", async ({ page }) => {
    const q = "Phạm Phú Trùng Danh là ai";
    await page.goto("/ai-advisor");
    const answer = await ask(page, q);
    const options = answer.getByTestId("candidate-picker").getByRole("button");
    await expect(options).toHaveCount(2);
    await options.first().click();
    await expect(options.first()).toHaveAttribute("aria-pressed", "true");
    const next = assistants(page).nth(1);
    await expect(next.getByTestId("answer-actions")).toBeVisible({ timeout: 180_000 });
    await expect(next.getByTestId("person-card")).toBeVisible();
    await cleanup(page, [await sessionIdFor(page, q)]);
  });

  test("relationship: path with 3 people and a 2-row xưng hô table", async ({ page }) => {
    const q = "Phạm Phú Kiểm A và Phạm Phú Kiểm B có quan hệ gì";
    await page.goto("/ai-advisor");
    const answer = await ask(page, q);
    const rel = answer.getByTestId("relationship-card");
    await expect(rel.getByTestId("path-node")).toHaveCount(2);
    await expect(rel.getByTestId("path-label")).toContainText("Phạm Phú Kiểm Cha");
    await expect(rel.getByTestId("xung-ho-table").locator("tbody tr")).toHaveCount(2);
    await cleanup(page, [await sessionIdFor(page, q)]);
  });

  test("Lịch âm mode lists upcoming giỗ without living members", async ({ page }) => {
    const q = "tháng này có giỗ ai";
    await page.goto("/ai-advisor");
    await page.getByRole("radio", { name: "Lịch âm" }).click();
    const answer = await ask(page, q);
    const lunar = answer.getByTestId("lunar-card");
    await expect(lunar).toContainText("Phạm Phú Giỗ Thử");
    await expect(lunar).not.toContainText("Còn Sống");
    await cleanup(page, [await sessionIdFor(page, q)]);
  });

  test("copy puts the answer markdown on the clipboard; regenerate replaces the last answer", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const q = "Phạm Phú Thần Chủ Mẫu là ai?";
    await page.goto("/ai-advisor");
    const answer = await ask(page, q);
    await answer.getByRole("button", { name: "Sao chép" }).click();
    await expect(answer.getByRole("button", { name: "Đã sao chép" })).toBeVisible();
    const id = await sessionIdFor(page, q);
    const stored = await sessionMessages(page, id);
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(lines(clip)).toBe(lines(stored.at(-1)?.content));

    await answer.getByRole("button", { name: "Tạo lại câu trả lời" }).click();
    await expect(assistants(page)).toHaveCount(1);
    await expect(assistants(page).first().getByTestId("answer-actions")).toBeVisible({ timeout: 180_000 });
    await expect.poll(async () => (await sessionMessages(page, id)).length).toBe(2);
    await page.reload();
    await page.locator(`[data-session-id="${id}"] button`).first().click();
    await expect(page.locator('[data-role="user"]')).toHaveCount(1);
    await expect(assistants(page)).toHaveCount(1);
    await cleanup(page, [id]);
  });

  test("Stop mid-request keeps the turn marked “Đã dừng” and persists nothing", async ({ page }) => {
    const q = `Câu hỏi bị dừng ${Date.now().toString(36)}`;
    await page.route("**/api/chat", async (route) => {
      await new Promise((r) => setTimeout(r, 5_000));
      await route.continue().catch(() => undefined);
    });
    await page.goto("/ai-advisor");
    await input(page).fill(q);
    await page.getByRole("button", { name: "Gửi" }).click();
    await expect(page.locator('[data-role="thinking"]')).toBeVisible();
    await page.getByRole("button", { name: "Dừng" }).click();
    await expect(page.getByTestId("stopped")).toBeVisible();
    await page.unroute("**/api/chat");
    await page.waitForTimeout(6_000);
    const row = (await listSessions(page)).find((s) => (s.title ?? "").startsWith(q));
    if (row) {
      expect((await sessionMessages(page, row.id)).some((m) => m.role === "assistant")).toBe(false);
      await cleanup(page, [row.id]);
    }
  });

  test("session menu: pin, rename, archive, unarchive, delete — no Chia sẻ", async ({ page }) => {
    const q = `Phạm Phú Trùng Danh thuộc đời thứ mấy? ${Date.now().toString(36)}`;
    await page.goto("/ai-advisor");
    await ask(page, q);
    const id = await sessionIdFor(page, q);
    const row = page.locator(`[data-session-id="${id}"]`);
    const openMenu = async () => {
      await row.hover();
      await row.getByRole("button", { name: /Tùy chọn cho/ }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect(page.getByRole("menu")).not.toContainText("Chia sẻ");
    };

    await openMenu();
    await page.getByRole("menuitem", { name: "Ghim lên đầu" }).click();
    await expect(page.getByRole("region", { name: "Đã ghim" }).locator(`[data-session-id="${id}"]`)).toBeVisible();
    await expect.poll(async () => (await listSessions(page)).find((s) => s.id === id)?.pinned).toBe(true);

    await openMenu();
    await page.getByRole("menuitem", { name: "Đổi tên" }).click();
    const renamed = `Đã đổi tên ${Date.now().toString(36)}`;
    await page.getByRole("textbox", { name: "Tên cuộc trò chuyện" }).fill(renamed);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await listSessions(page)).find((s) => s.id === id)?.title).toBe(renamed);

    await openMenu();
    await page.getByRole("menuitem", { name: "Lưu trữ" }).click();
    await expect(row).toHaveCount(0);
    await expect.poll(async () => (await listSessions(page, true)).some((s) => s.id === id)).toBe(true);

    await page.getByRole("button", { name: "Đã lưu trữ" }).click();
    await expect(row).toBeVisible();
    await openMenu();
    await page.getByRole("menuitem", { name: "Bỏ lưu trữ" }).click();
    await expect.poll(async () => (await listSessions(page)).some((s) => s.id === id)).toBe(true);
    await page.getByRole("button", { name: "Đã lưu trữ" }).click(); // back to the active list

    await openMenu();
    await page.getByRole("menuitem", { name: "Xóa cuộc trò chuyện" }).click();
    await page.getByRole("menuitem", { name: "Xóa", exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect.poll(async () => (await listSessions(page)).some((s) => s.id === id)).toBe(false);
  });

  test("Ctrl+K focuses search and typing filters the list", async ({ page }) => {
    const q = `Tìm kiếm thử ${Date.now().toString(36)}`;
    await page.goto("/ai-advisor");
    await ask(page, q);
    const id = await sessionIdFor(page, q);
    await page.locator("body").click();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("searchbox", { name: "Tìm cuộc trò chuyện" });
    await expect(search).toBeFocused();
    await search.fill("khong-co-cuoc-tro-chuyen-nao-nhu-vay");
    await expect(page.locator(`[data-session-id="${id}"]`)).toHaveCount(0);
    await search.fill(q.slice(0, 20));
    await expect(page.locator(`[data-session-id="${id}"]`)).toBeVisible();
    await cleanup(page, [id]);
  });
});

test.describe("mobile-390", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "mobile-390", "mobile-only checks");
  });

  test("sidebar is a drawer, composer is visible, nothing overflows horizontally", async ({ page }) => {
    await page.goto("/ai-advisor");
    await expect(input(page)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Lịch sử trò chuyện" })).toBeHidden();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("button", { name: "Mở lịch sử trò chuyện" }).click();
    const drawer = page.getByRole("dialog", { name: "Lịch sử trò chuyện" });
    await expect(drawer).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    const q = "Phạm Phú Kiểm A và Phạm Phú Kiểm B có quan hệ gì";
    const answer = await ask(page, q);
    await expect(answer.getByTestId("relationship-card")).toBeVisible();
    await expect(input(page)).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await cleanup(page, [await sessionIdFor(page, q)]);
  });
});
