import { test as setup } from "@playwright/test";
import { loginViaUi, storageState, type Role } from "./helpers";

// One real PIN login per role; the other specs reuse the cookies (login rate limit: 10 / 5 min).
for (const role of ["admin", "editor", "member"] as Role[]) {
  setup(`login as ${role}`, async ({ page }) => {
    await loginViaUi(page, role);
    await page.context().storageState({ path: storageState(role) });
  });
}
