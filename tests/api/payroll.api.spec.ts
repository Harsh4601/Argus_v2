import { test, expect } from "../fixtures.ts";

const WEEK = "2026-10-05";

test("approve is idempotent: a replayed request never double-pays", async ({ request }) => {
  const run = await (await request.post("/api/payroll/preview", { data: { weekStart: WEEK } })).json();
  const first = await request.post(`/api/payroll/${run.id}/approve`);
  expect(first.status()).toBe(200);
  const second = await request.post(`/api/payroll/${run.id}/approve`);
  expect(second.status()).toBe(409);

  const payments = await (await request.get("/api/payments")).json();
  expect(payments).toHaveLength(3);
});

test("preview only includes timesheets from the requested week", async ({ request }) => {
  const run = await (await request.post("/api/payroll/preview", { data: { weekStart: WEEK } })).json();
  expect(run.lines).toHaveLength(3);
  const asha = run.lines.find((l: { employeeId: string }) => l.employeeId === "emp_1");
  expect(asha.hours).toBe(45);
});

test("timesheet API rejects hours outside 0-80", async ({ request }) => {
  for (const hours of [-1, 81]) {
    const res = await request.post("/api/timesheets", { data: { employeeId: "emp_2", weekStart: WEEK, hours } });
    expect(res.status(), `hours=${hours}`).toBe(400);
  }
});
