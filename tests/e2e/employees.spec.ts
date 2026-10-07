import { test, expect, login } from "../fixtures.ts";

test("add a new employee", async ({ page }) => {
  await login(page);
  await page.getByLabel("Full name").fill("Dana Iyer");
  await page.getByLabel("Work email").fill("dana@payflow.test");
  await page.getByLabel("Role").fill("Finance");
  await page.getByLabel("Hourly rate").fill("28.75");
  await page.getByRole("button", { name: "Add employee" }).click();

  await expect(page.getByRole("status")).toHaveText("Added Dana Iyer");
  const row = page.getByTestId("employees-table").getByRole("row", { name: /Dana Iyer/ });
  await expect(row).toContainText("$28.75");
});

test("employee with a zero rate is rejected", async ({ page }) => {
  await login(page);
  await page.getByLabel("Full name").fill("Zero Rate");
  await page.getByLabel("Work email").fill("zero@payflow.test");
  await page.getByLabel("Hourly rate").fill("0");
  await page.getByRole("button", { name: "Add employee" }).click();
  await expect(page.getByRole("alert")).toHaveText("Hourly rate must be a positive amount");
});
