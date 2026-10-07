import { test, expect, login, DEMO_ADMIN } from "../fixtures.ts";

test("admin can sign in", async ({ page }) => {
  await login(page);
  await expect(page.getByRole("heading", { level: 2, name: "Employees" })).toBeVisible();
});

test("wrong password is rejected", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Email").fill(DEMO_ADMIN.email);
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("Invalid email or password");
  await expect(page.getByTestId("current-user")).toHaveCount(0);
});
