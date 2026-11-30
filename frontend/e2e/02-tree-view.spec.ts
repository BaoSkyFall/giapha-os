import { expect, storageState, test } from "./helpers";

test.use({ storageState: storageState("member") });

// Phạm Phú Thận (gen 6): a well-connected ancestor from the retrieval baseline fixtures.
const ROOT_ID = "7abfebcc-7ef9-4c23-a5b9-d24c77e3f496";

test("member sees the family tree view", async ({ page }) => {
  await page.goto("/dashboard/members?view=tree");
  await expect(page.getByText("Vui lòng chọn Gốc hiển thị để hiển thị gia phả.")).toBeVisible();
  await page.goto(`/dashboard/members?view=tree&rootId=${ROOT_ID}`);
  await expect(page.locator("[title='Phạm Phú Thận']").first()).toBeVisible({ timeout: 60_000 });
  // Tree nodes carry the person's full name in their title attribute (FamilyNodeCard).
  const nodes = page.locator("[title^='Phạm']");
  await expect(nodes.first()).toBeVisible({ timeout: 60_000 });
  expect(await nodes.count()).toBeGreaterThan(5);
});

test("member sees the paginated member list with search", async ({ page }) => {
  await page.goto("/dashboard/members?view=list&listSearch=Pham%20Phu%20Thu");
  await expect(page.getByText("Phạm Phú Thứ").first()).toBeVisible({ timeout: 60_000 });
});
