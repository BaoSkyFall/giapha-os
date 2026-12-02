import {
  test as base,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

export type Role = "admin" | "editor" | "member";

/**
 * Every context: confirm()/prompt() dialogs are accepted and the AI widget's auto-open bubble
 * (fixed bottom-right, overlaps action buttons) is suppressed for the session.
 */
export async function prepareContext(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    try {
      window.sessionStorage.setItem("ai-widget-shown", "1");
    } catch {
      // storage unavailable: the bubble may show, tests still work with explicit waits
    }
  });
  context.on("page", (p) => p.on("dialog", (d) => void d.accept().catch(() => undefined)));
}

export const test = base.extend<{ prepared: void }>({
  prepared: [
    async ({ context }, use) => {
      await prepareContext(context);
      await use();
    },
    { auto: true },
  ],
});
export { expect };

interface FixtureUser {
  role: Role;
  pin: string;
  phone: string | null;
  full_name: string;
}

// Synthetic accounts seeded into giapha_e2e by `npm --prefix backend run db:seed-e2e`.
const FIXTURE = path.resolve(__dirname, "..", "..", "backend", "test", "fixtures", "db", "e2e-users.json");
const users = (JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { users: FixtureUser[] }).users;

export function account(role: Role): { phone: string; pin: string; fullName: string } {
  const u = users.find((x) => x.role === role);
  if (!u?.phone) throw new Error(`e2e fixture has no ${role} with a phone`);
  // The login form takes the local format (the "+84" prefix is rendered next to the input).
  return { phone: u.phone.replace(/^\+84/, "0"), pin: u.pin, fullName: u.full_name };
}

export const storageState = (role: Role) => path.join(__dirname, ".auth", `${role}.json`);

export const unique = (label: string) => `E2E ${label} ${Date.now().toString(36)}`;

/** PIN login through the real /login UI; resolves once the dashboard is reached. */
export async function loginViaUi(page: Page, role: Role): Promise<void> {
  const { phone, pin } = account(role);
  await page.goto("/login");
  await page.locator("#phone-number").fill(phone);
  await page.getByRole("button", { name: "Tiếp tục" }).click();
  await page.locator("#password-0").waitFor();
  await page.locator("#password-0").pressSequentially(pin);
  await page.waitForURL(/\/(dashboard|complete-profile)/, { timeout: 60_000 });
  if (page.url().includes("/complete-profile")) {
    // First login of the freshly seeded member: the onboarding form is part of the flow.
    await page.getByPlaceholder("Năm *").fill("1990");
    const selects = page.getByRole("combobox");
    await selects.nth(0).selectOption({ index: 1 });
    await selects.nth(1).selectOption({ index: 5 });
    await page.getByRole("button", { name: "Lưu và tiếp tục" }).click();
    await page.waitForURL(/\/dashboard/, { timeout: 60_000 });
  }
}

/** JSON call to the NestJS API through the frontend /api/v1 rewrite with the page's cookies. */
export async function api<T = unknown>(
  request: APIRequestContext,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  urlPath: string,
  data?: unknown,
): Promise<T> {
  const res = await request.fetch(`/api/v1${urlPath}`, { method, data });
  expect(res.status(), `${method} ${urlPath}`).toBeLessThan(300);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export async function createPerson(
  request: APIRequestContext,
  fullName: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const body = await api<{ id?: string; person?: { id: string } }>(request, "POST", "/persons", {
    full_name: fullName,
    gender: "male",
    ...extra,
  });
  const id = body.id ?? body.person?.id;
  if (!id) throw new Error("createPerson: no id in response");
  return id;
}

export async function deletePerson(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.fetch(`/api/v1/persons/${id}`, { method: "DELETE" });
  expect([200, 204, 404]).toContain(res.status());
}
