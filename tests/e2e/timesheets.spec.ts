import { test, expect, login, openTab } from "../fixtures.ts";

test("log hours for an employee", async ({ page }) => {
  await login(page);
  await openTab(page, "Timesheets");
  await page.getByLabel("Employee").selectOption({ label: "Ben Carter" });
  await page.getByLabel("Hours worked").fill("42.5");
  await page.getByRole("button", { name: "Save timesheet" }).click();

  await expect(page.getByRole("status")).toHaveText("Timesheet saved");
  await expect(page.getByTestId("timesheets-table").getByRole("row", { name: /Ben Carter/ })).toContainText("42.5");
});

test("negative hours are rejected", async ({ page }) => {
  await login(page);
  await openTab(page, "Timesheets");
  await page.getByLabel("Employee").selectOption({ label: "Chen Wei" });
  await page.getByLabel("Hours worked").fill("-5");
  await page.getByRole("button", { name: "Save timesheet" }).click();
  await expect(page.getByRole("alert")).toHaveText("Hours must be between 0 and 80");
});
