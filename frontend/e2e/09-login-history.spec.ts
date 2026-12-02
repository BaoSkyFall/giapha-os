import { adminActionText } from "../lib/login-history-format";
import { describeUserAgent } from "../lib/user-agent";
import { account, expect, loginViaUi, storageState, test } from "./helpers";

test.describe("login history formatting (pure)", () => {
  const user = { fullName: "Nguyễn Văn B", phone: "0919000003" };
  const actor = { fullName: "E2E Admin" };

  test("adminActionText covers the 4 admin types and audit_dropped", () => {
    expect(adminActionText({ eventType: "admin_revoke_session", actor, user })).toBe(
      "Admin E2E Admin đã thu hồi phiên của Nguyễn Văn B",
    );
    expect(adminActionText({ eventType: "admin_revoke_all", actor, user })).toBe(
      "Admin E2E Admin đã đăng xuất mọi thiết bị của Nguyễn Văn B",
    );
    expect(adminActionText({ eventType: "admin_lock", actor, user })).toBe(
      "Admin E2E Admin đã khóa tài khoản Nguyễn Văn B",
    );
    expect(adminActionText({ eventType: "admin_unlock", actor, user })).toBe(
      "Admin E2E Admin đã mở khóa tài khoản Nguyễn Văn B",
    );
    expect(adminActionText({ eventType: "audit_dropped", droppedCount: 7 })).toBe(
      "Mất 7 bản ghi nhật ký",
    );
    expect(adminActionText({ eventType: "login_success" })).toBeNull();
  });

  test("describeUserAgent summarises browser and OS", () => {
    expect(
      describeUserAgent(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("Chrome · Android");
    expect(describeUserAgent(null)).toBe("Không rõ thiết bị");
  });
});

test.describe("admin login history (UI)", () => {
  test.use({ storageState: storageState("admin") });

  test("admin sees login rows, opens an account and the lock button is absent on self", async ({
    page,
  }) => {
    const { phone, fullName } = account("admin");
    await page.goto("/dashboard/login-history");
    await expect(page.getByRole("heading", { name: "Lịch sử đăng nhập" })).toBeVisible();

    await page.getByPlaceholder("Tìm theo tên hoặc số điện thoại...").fill(phone.slice(-6));
    const row = page.locator("tr", { hasText: fullName }).first();
    await expect(row).toBeVisible();
    await row.getByRole("button").first().click();

    await expect(page.getByText("Phiên của bạn").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Khóa tài khoản" })).toHaveCount(0);
  });

  test("detail panel is full screen with a back button on mobile", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { fullName } = account("admin");
    await page.goto("/dashboard/login-history");
    await page.getByText(fullName).first().click();
    await expect(page.getByRole("button", { name: "Quay lại" })).toBeVisible();
    await page.getByRole("button", { name: "Quay lại" }).click();
    await expect(page.getByRole("button", { name: "Quay lại" })).toHaveCount(0);
  });
});

test.describe("member access", () => {
  test.use({ storageState: storageState("member") });

  test("non-admins are redirected to /dashboard", async ({ page }) => {
    await page.goto("/dashboard/login-history");
    await expect(page).toHaveURL(/\/dashboard$/);
  });
});

test("member wrong PIN then login shows up for the admin, revoke is audited", async ({
  browser,
}) => {
  const member = account("member");
  const wrong = member.pin === "000000" ? "111111" : "000000";

  const memberCtx = await browser.newContext({ locale: "vi-VN" });
  const memberPage = await memberCtx.newPage();
  await memberPage.goto("/login");
  await memberPage.locator("#phone-number").fill(member.phone);
  await memberPage.getByRole("button", { name: "Tiếp tục" }).click();
  await memberPage.locator("#password-0").pressSequentially(wrong);
  await expect(memberPage.getByText("Số điện thoại hoặc mật khẩu không đúng.")).toBeVisible();
  await loginViaUi(memberPage, "member");

  const adminCtx = await browser.newContext({
    locale: "vi-VN",
    storageState: storageState("admin"),
  });
  const adminPage = await adminCtx.newPage();
  adminPage.on("dialog", (d) => void d.accept().catch(() => undefined));
  await adminPage.goto("/dashboard/login-history");
  await adminPage.getByPlaceholder("Tìm theo tên hoặc số điện thoại...").fill(member.phone.slice(-6));
  await expect(adminPage.getByText("Sai mật khẩu").first()).toBeVisible();

  await adminPage.locator("tr", { hasText: member.fullName }).first().getByRole("button").first().click();
  await adminPage.getByRole("button", { name: "Thu hồi" }).first().click();
  await adminPage.getByRole("dialog").getByRole("button", { name: "Thu hồi" }).click();
  await expect(adminPage.getByText(/đã thu hồi phiên của/).first()).toBeVisible();

  await memberPage.goto("/dashboard/members");
  await expect(memberPage).toHaveURL(/\/login/);

  await memberCtx.close();
  await adminCtx.close();
});
