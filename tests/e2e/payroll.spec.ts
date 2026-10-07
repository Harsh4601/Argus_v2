import { test, expect, login, openTab } from "../fixtures.ts";

// Seed for week 2026-10-05: Asha 45h @ $40, Ben 38h @ $25, Chen 40h @ $32.50.
// Asha: 40h regular ($1,600) + 5h overtime at 1.5x ($300) = $1,900 gross.

test("payroll preview computes overtime, tax and totals", async ({ page }) => {
  await login(page);
  await openTab(page, "Payroll");
  await page.getByTestId("run-payroll").click();

  const asha = page.getByTestId("payroll-lines").getByRole("row", { name: /Asha Rao/ });
  await expect(asha).toContainText("$1,600.00");
  await expect(asha).toContainText("$300.00");
  await expect(asha).toContainText("$1,900.00");

  await expect(page.getByTestId("total-gross")).toHaveText("$4,150.00");
  await expect(page.getByTestId("total-tax")).toHaveText("$720.00");
  await expect(page.getByTestId("total-net")).toHaveText("$3,430.00");
});

test("approving payroll issues one payment per employee", async ({ page }) => {
  await login(page);
  await openTab(page, "Payroll");
  await page.getByTestId("run-payroll").click();
  await page.getByRole("button", { name: "Approve & pay" }).click();
  await expect(page.getByTestId("run-status")).toHaveText("approved");

  await openTab(page, "Payments");
  await expect(page.getByTestId("payments-table").getByRole("row")).toHaveCount(4); // header + 3
  await expect(page.getByTestId("total-paid")).toHaveText("$3,430.00");
});

test("fractional cents are rounded, not truncated", async ({ page, request }) => {
  // $17.33/h for 42.5h: gross $758.19, tax $101.638 -> $101.64
  const emp = await (
    await request.post("/api/employees", {
      data: { name: "Eve Fraction", email: "eve@payflow.test", role: "Ops", hourlyRateCents: 1733 },
    })
  ).json();
  await request.post("/api/timesheets", { data: { employeeId: emp.id, weekStart: "2026-10-05", hours: 42.5 } });

  await login(page);
  await openTab(page, "Payroll");
  await page.getByTestId("run-payroll").click();
  const eve = page.getByTestId("payroll-lines").getByRole("row", { name: /Eve Fraction/ });
  await expect(eve).toContainText("$758.19");
  await expect(eve).toContainText("$101.64");
  await expect(eve).toContainText("$656.55");
});
