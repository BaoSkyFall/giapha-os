import { expect, prepareContext, storageState, test, unique } from "./helpers";

test.use({ storageState: storageState("admin") });

test("admin writes and publishes a post, the public sees it, admin deletes it", async ({ page, browser }) => {
  const title = unique("Blog");
  const body = `Nội dung kiểm thử ${Date.now()}`;

  await page.goto("/dashboard/blog/new");
  await page.getByPlaceholder("Tiêu đề bài viết...").fill(title);
  const slug = await page.locator("xpath=//span[text()='Slug:']/following-sibling::input").inputValue();
  expect(slug).toMatch(/^e2e-blog-/);
  await page.getByPlaceholder("Viết nội dung bài viết bằng HTML...").fill(`<p>${body}</p>`);
  // The public list only shows posts with at least one category.
  await page
    .locator("div", { has: page.getByRole("heading", { name: "Danh mục" }) })
    .last()
    .getByRole("checkbox")
    .first()
    .check();
  await page.getByRole("button", { name: "Xuất bản" }).click();
  await page.waitForURL(/\/dashboard\/blog(\?|$)/);
  const row = page.locator("tr", { hasText: title });
  await expect(row).toBeVisible();

  // Anonymous visitor: public list + article page.
  const anon = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  await prepareContext(anon);
  try {
    const pub = await anon.newPage();
    await pub.goto(`/blog?search=${encodeURIComponent(title)}`);
    await expect(pub.getByText(title).first()).toBeVisible();
    await pub.goto(`/blog/${slug}`);
    await expect(pub.getByText(body)).toBeVisible();
  } finally {
    await anon.close();
  }

  await row.getByTitle("Xóa").click();
  await expect(row).toHaveCount(0);
  expect((await page.request.get(`/api/v1/blog/slug/${slug}`)).status()).toBe(404);
});
