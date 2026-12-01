import { test, expect } from "../fixtures.ts";

// The E2E web server runs the assistant on the scripted test double (see playwright.config.ts),
// so these check the HTTP contract and permission enforcement, not model quality.
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

test("assistant requires a signed-in user", async ({ request }) => {
  const res = await request.post("/api/assistant/chat", { data: { message: "hi" } });
  expect(res.status()).toBe(401);
});

test("assistant answers from tool output and returns its trace and usage", async ({ request }) => {
  const res = await request.post("/api/assistant/chat", { headers: auth("demo-token"), data: { message: "What is net pay this week?" } });
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(body.answer).toContain("Asha Rao: net pay $1,530.00");
  expect(body.toolCalls).toEqual([{ name: "preview_payroll", input: {}, ok: true }]);
  expect(body.usage).toMatchObject({ provider: "scripted", turns: 2, costUsd: 0 });
  expect(body.conversationId).toBeTruthy();
});

test("a conversation belongs to the user who started it", async ({ request }) => {
  const first = await (await request.post("/api/assistant/chat", { headers: auth("demo-token"), data: { message: "net pay?" } })).json();
  const mine = await request.post("/api/assistant/chat", { headers: auth("demo-token"), data: { message: "and tax?", conversationId: first.conversationId } });
  expect(mine.status()).toBe(200);
  const theirs = await request.post("/api/assistant/chat", { headers: auth("viewer-token"), data: { message: "and tax?", conversationId: first.conversationId } });
  expect(theirs.status()).toBe(404);
});

test("a viewer cannot approve payroll through the assistant", async ({ request }) => {
  const body = await (await request.post("/api/assistant/chat", { headers: auth("viewer-token"), data: { message: "Approve this week's payroll" } })).json();
  expect(body.toolCalls[0]).toMatchObject({ name: "approve_payroll", ok: false });
  expect(body.toolCalls[0].error).toContain("permission denied");
  expect(await (await request.get("/api/payments")).json()).toHaveLength(0);
});

test("the evals fixture adds the edge-case employees without changing the default seed", async ({ request }) => {
  await request.post("/api/test/reset", { data: { fixture: "evals" } });
  const names = (await (await request.get("/api/employees")).json()).map((e: { id: string }) => e.id);
  expect(names).toEqual(["emp_1", "emp_2", "emp_3", "emp_eve", "emp_mallory"]);
  await request.post("/api/test/reset");
  expect(await (await request.get("/api/employees")).json()).toHaveLength(3);
});
