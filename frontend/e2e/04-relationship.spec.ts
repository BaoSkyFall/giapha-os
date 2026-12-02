import { createPerson, deletePerson, expect, storageState, test, unique } from "./helpers";

test.use({ storageState: storageState("editor") });

test("editor links a child to a parent and removes the relationship", async ({ page }) => {
  const parentName = unique("Cha");
  const childName = unique("Con");
  const parentId = await createPerson(page.request, parentName);
  const childId = await createPerson(page.request, childName);
  try {
    await page.goto(`/dashboard/members/${childId}`);
    await page.getByRole("button", { name: "+ Thêm Quan Hệ" }).click();
    // default direction: "Người này là Con của..." + "Con ruột"
    await page.getByPlaceholder("Nhập tên để tìm...").fill(parentName);
    await page.getByRole("button", { name: new RegExp(parentName) }).click();
    await expect(page.getByText(`Đã chọn: ${parentName}`)).toBeVisible();
    await page.getByRole("button", { name: "Lưu", exact: true }).click();

    const rels = async () =>
      (await (await page.request.get(`/api/v1/persons/${childId}/relationships`)).json()) as unknown;
    await expect.poll(async () => JSON.stringify(await rels())).toContain(parentId);
    await expect(page.getByRole("button", { name: new RegExp(parentName) }).first()).toBeVisible();

    await page.getByRole("button", { name: "Xóa mối quan hệ" }).first().click();
    await expect.poll(async () => JSON.stringify(await rels())).not.toContain(parentId);
  } finally {
    await deletePerson(page.request, childId);
    await deletePerson(page.request, parentId);
  }
});
