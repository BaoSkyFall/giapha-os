import { expect, storageState, test } from "./helpers";

test.use({ storageState: storageState("admin") });

interface AdminUser {
  id: string;
  role: string;
  is_active: boolean;
  phone_number?: string | null;
}

test("admin creates a user, changes its role, deactivates and deletes it", async ({ page }) => {
  const local = `0918${String(Date.now()).slice(-6)}`;
  const findUser = async () => {
    const list = (await (await page.request.get("/api/v1/users")).json()) as AdminUser[];
    return list.find((u) => (u.phone_number ?? "").endsWith(local.slice(1)));
  };

  await page.goto("/dashboard/users");
  await page.getByRole("button", { name: "Thêm người dùng" }).click();
  await page.getByPlaceholder("Ví dụ: 0912345678 hoặc +84912345678").fill(local);
  await page.getByRole("button", { name: "Tạo người dùng" }).click();
  await expect.poll(async () => (await findUser())?.role).toBe("member");

  await page.getByPlaceholder("Tìm theo tên hoặc số điện thoại...").fill(local.slice(-6));
  const row = page.locator("tr", { hasText: local.slice(-6) });
  await expect(row).toHaveCount(1);

  await row.getByRole("combobox").selectOption("editor");
  await expect.poll(async () => (await findUser())?.role).toBe("editor");

  await row.getByRole("button", { name: "Ban / Deactive" }).click();
  await expect.poll(async () => (await findUser())?.is_active).toBe(false);

  await row.getByTitle("Xóa người dùng").click();
  await expect.poll(async () => await findUser()).toBeUndefined();
});
