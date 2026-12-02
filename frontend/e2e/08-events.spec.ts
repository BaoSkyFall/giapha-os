import { expect, prepareContext, storageState, test, unique } from "./helpers";

test.use({ storageState: storageState("admin") });

test("admin creates a published event, members see it, admin deletes it", async ({ page, browser }) => {
  const name = unique("Su Kien");
  const date = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

  await page.goto("/dashboard/events/manage");
  await page.getByRole("button", { name: "Thêm sự kiện" }).click();
  await page.getByPlaceholder("VD: Lễ Tảo Mộ Kỷ Tỵ").fill(name);
  await page.locator("input[type=date]").fill(date);
  await page.getByPlaceholder("Ghi chú thêm về sự kiện...").fill("Sự kiện kiểm thử e2e");
  await page.getByRole("button", { name: "Lưu sự kiện" }).click();
  const deleteButton = page
    .locator("div")
    .filter({ hasText: name })
    .filter({ has: page.getByRole("button", { name: "Xóa" }) })
    .last()
    .getByRole("button", { name: "Xóa" });
  await expect(deleteButton).toHaveCount(1);

  const member = await browser.newContext({ storageState: storageState("member") });
  await prepareContext(member);
  try {
    const mp = await member.newPage();
    await mp.goto("/dashboard/events");
    await expect(mp.getByText(name).first()).toBeVisible();
  } finally {
    await member.close();
  }

  await deleteButton.click();
  await expect(page.getByText(name)).toHaveCount(0);
});
