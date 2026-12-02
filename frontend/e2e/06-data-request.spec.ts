import { createPerson, deletePerson, expect, prepareContext, storageState, test, unique } from "./helpers";

// Member submits an additional-data request; an EDITOR (not only admins, plan OQ-2) approves it.
test("member submits a data request and an editor approves it", async ({ browser }) => {
  const editor = await browser.newContext({ storageState: storageState("editor") });
  await prepareContext(editor);
  const member = await browser.newContext({ storageState: storageState("member") });
  await prepareContext(member);
  const editorPage = await editor.newPage();
  const name = unique("Yeu Cau");
  const note = `Ghi chú đề xuất ${Date.now()}`;
  const personId = await createPerson(editorPage.request, name);
  try {
    const page = await member.newPage();
    await page.goto(`/dashboard/members?listSearch=${encodeURIComponent(name)}`);
    // The card opens the member modal once the list has hydrated (dev server: retry the click).
    const requestButton = page.getByRole("button", { name: "Đề xuất bổ sung" });
    await expect(async () => {
      await page.getByRole("button", { name: new RegExp(name) }).first().click();
      await expect(requestButton).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await requestButton.click();
    await page.locator("label", { hasText: "Ghi chú" }).locator("textarea").first().fill(note);
    await page.getByRole("button", { name: "Gửi yêu cầu" }).click();
    await expect(page.getByRole("button", { name: "Gửi yêu cầu" })).toHaveCount(0, { timeout: 30_000 });

    // Editor: sidebar shows only the requests entry; the admin-only SMS test is hidden.
    await editorPage.goto("/dashboard/additional-data-requests");
    await expect(editorPage).toHaveURL(/additional-data-requests/);
    await expect(editorPage.getByRole("link", { name: "Yêu cầu bổ sung" })).toBeVisible();
    await expect(editorPage.getByRole("link", { name: "Quản lý người dùng" })).toHaveCount(0);
    await expect(editorPage.getByRole("button", { name: "Gửi SMS thử nghiệm" })).toHaveCount(0);

    const approve = editorPage
      .locator("div, article, li")
      .filter({ hasText: name })
      .filter({ has: editorPage.getByRole("button", { name: "Phê duyệt" }) })
      .last()
      .getByRole("button", { name: "Phê duyệt" });
    await expect(approve).toHaveCount(1);
    await approve.click();
    await expect
      .poll(async () =>
        JSON.stringify(await (await editorPage.request.get(`/api/v1/persons/${personId}`)).json()),
      )
      .toContain(note);
  } finally {
    await deletePerson(editorPage.request, personId);
    await editor.close();
    await member.close();
  }
});
