import { expect, storageState, test, unique } from "./helpers";

test.use({ storageState: storageState("editor") });

test("editor creates, edits and deletes a member through the UI", async ({ page }) => {
  const name = unique("Thanh Vien");
  const renamed = `${name} Sua`;

  await page.goto("/dashboard/members/new");
  await page.getByPlaceholder("Nhập họ và tên...").fill(name);
  await page.getByRole("button", { name: "Thêm thành viên" }).click();
  await page.waitForURL(/\/dashboard\/members\/[0-9a-f-]{36}$/);
  const id = page.url().split("/").pop()!;
  await expect(page.getByText(name).first()).toBeVisible();

  await page.goto(`/dashboard/members/${id}/edit`);
  const nameInput = page.getByPlaceholder("Nhập họ và tên...");
  await expect(nameInput).toHaveValue(name);
  await nameInput.fill(renamed);
  await page.getByRole("button", { name: "Lưu thay đổi" }).click();
  await page.waitForURL(new RegExp(`/dashboard/members/${id}$`));
  await expect(page.getByText(renamed).first()).toBeVisible();
  const fetched = await (await page.request.get(`/api/v1/persons/${id}`)).json();
  expect(JSON.stringify(fetched)).toContain(renamed);

  await page.getByRole("button", { name: "Xoá hồ sơ" }).click();
  await page.waitForURL(/\/dashboard\/members(\?|$)/);
  expect((await page.request.get(`/api/v1/persons/${id}`)).status()).toBe(404);
});
