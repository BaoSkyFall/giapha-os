import { account, expect, loginViaUi, test } from "./helpers";

test.describe("member PIN login", () => {
  test("wrong PIN is rejected and the user stays on /login", async ({ page }) => {
    const { phone, pin } = account("member");
    const wrong = pin === "000000" ? "111111" : "000000";
    await page.goto("/login");
    await page.locator("#phone-number").fill(phone);
    await page.getByRole("button", { name: "Tiếp tục" }).click();
    const login = page.waitForResponse((r) => r.url().includes("/api/v1/auth/phone/login"));
    await page.locator("#password-0").pressSequentially(wrong);
    expect((await login).status()).toBe(401);
    await expect(page.getByText("Số điện thoại hoặc mật khẩu không đúng.")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  });

  test("correct PIN signs in, sets the session cookies and reaches the dashboard", async ({ page }) => {
    await loginViaUi(page, "member");
    const cookies = await page.context().cookies();
    expect(cookies.map((c) => c.name)).toEqual(expect.arrayContaining(["gp_at", "gp_rt"]));
    const me = await page.request.get("/api/v1/auth/me");
    expect(me.status()).toBe(200);
    await page.goto("/dashboard/members");
    await expect(page).toHaveURL(/\/dashboard\/members/);
  });
});
