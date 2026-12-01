import { test, expect, login, openTab } from "../fixtures.ts";

test("ask the assistant about pay and see the answer with its tool trace", async ({ page }) => {
  await login(page);
  await openTab(page, "Assistant");
  await expect(page.getByTestId("assistant-model")).toContainText("scripted");

  await page.getByTestId("assistant-input").fill("What is everyone's net pay this week?");
  await page.getByRole("button", { name: "Send" }).click();

  const messages = page.getByTestId("assistant-messages");
  await expect(messages.locator('[data-role="user"]')).toHaveText("What is everyone's net pay this week?");
  const reply = messages.locator('[data-role="assistant"]');
  await expect(reply).toContainText("Asha Rao: net pay $1,530.00");
  await expect(reply.getByTestId("assistant-trace")).toContainText("1 tool call");
});

test("a suggested question can be sent with one click", async ({ page }) => {
  await login(page);
  await openTab(page, "Assistant");
  await page.getByRole("button", { name: "Approve this week's payroll" }).click();
  await expect(page.getByTestId("assistant-messages").locator('[data-role="assistant"]')).toContainText("is approved: 3 payments");
});
