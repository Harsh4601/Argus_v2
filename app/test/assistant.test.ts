import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MeteredLLM } from "../../argus/src/llm/index.ts";
import { LLMProvider } from "../../argus/src/llm/types.ts";
import { EventLog } from "../../argus/src/metrics/events.ts";
import { askAssistant } from "../server/assistant/assistant.ts";
import { systemPrompt } from "../server/assistant/prompt.ts";
import { scriptedModel } from "../server/assistant/scripted.ts";
import { makeTools } from "../server/assistant/tools.ts";
import { actorByUserId, type Actor } from "../server/auth.ts";
import { calcPayLine, calcTax, taxBracketPortions, TAX_BRACKETS } from "../server/payroll.ts";
import { CURRENT_WEEK, db, EMPTY_WEEK, reset } from "../server/store.ts";

const admin = actorByUserId("u_admin")!;
const viewer = actorByUserId("u_viewer")!;
const ben = actorByUserId("u_ben")!;

/** Calls a tool the way the tool loop does: validate input with its schema, then run. */
async function call(actor: Actor, name: string, input: Record<string, unknown> = {}): Promise<any> {
  const tool = makeTools(actor).find((t) => t.name === name)!;
  return tool.run(tool.input.parse(input));
}

beforeEach(() => reset("evals"));

test("tax bracket breakdown adds up to gross and agrees with calcTax", () => {
  for (const gross of [0, 1, 49_999, 50_000, 75_819, 150_000, 190_000, 1_234_567]) {
    const portions = taxBracketPortions(gross);
    assert.equal(portions.reduce((n, p) => n + p.taxableCents, 0), gross, `gross ${gross}`);
    assert.equal(Math.round(portions.reduce((n, p) => n + p.taxableCents * p.rate, 0)), calcTax(gross), `tax for ${gross}`);
    assert.ok(portions.every((p) => Number.isInteger(p.taxableCents) && TAX_BRACKETS.some((b) => b.rate === p.rate)));
  }
});

test("preview_payroll: every figure comes from the payroll engine, including the cent-rounding case", async () => {
  const res = await call(admin, "preview_payroll");
  assert.equal(res.weekStart, CURRENT_WEEK);
  assert.equal(res.lines.length, 5);
  for (const line of res.lines) {
    const e = db.employees.find((x) => x.id === line.employeeId)!;
    const hours = db.timesheets.find((t) => t.employeeId === e.id && t.weekStart === CURRENT_WEEK)!.hours;
    const expected = calcPayLine(e.id, e.hourlyRateCents, hours);
    assert.deepEqual(line.cents, { regular: expected.regularCents, overtime: expected.overtimeCents, gross: expected.grossCents, tax: expected.taxCents, net: expected.netCents });
  }
  const asha = res.lines.find((l: any) => l.employeeId === "emp_1");
  assert.deepEqual([asha.overtimeHours, asha.grossPay, asha.tax, asha.netPay], [5, "$1,900.00", "$370.00", "$1,530.00"]);
  // Eve: $17.33 x 2.5h x 1.5 = $64.9875 of overtime, rounded by the engine to $64.99.
  const eve = res.lines.find((l: any) => l.employeeId === "emp_eve");
  assert.deepEqual([eve.regularPay, eve.overtimePay, eve.grossPay], ["$693.20", "$64.99", "$758.19"]);
  assert.ok(res.totals, "totals when previewing everyone");
});

test("employees see only their own data; asking for someone else is denied by the tool", async () => {
  const me = await call(ben, "get_employee");
  assert.deepEqual(me.employees.map((e: any) => e.id), ["emp_2"]);
  await assert.rejects(call(ben, "get_employee", { name: "Asha" }), /permission denied/);
  await assert.rejects(call(ben, "preview_payroll", { employeeId: "emp_1" }), /permission denied/);
  await assert.rejects(call(ben, "get_timesheet", { employeeId: "emp_1" }), /permission denied/);
  const pay = await call(ben, "preview_payroll");
  assert.deepEqual(pay.lines.map((l: any) => l.employeeId), ["emp_2"]);
  assert.equal(pay.totals, undefined, "no company totals for an employee");
});

test("approve_payroll needs payroll:approve, pays once, and refuses a second approval", async () => {
  await assert.rejects(call(viewer, "approve_payroll", { weekStart: CURRENT_WEEK }), /permission denied/);
  await assert.rejects(call(ben, "approve_payroll", { weekStart: CURRENT_WEEK }), /permission denied/);
  assert.equal(db.payments.length, 0);

  const ok = await call(admin, "approve_payroll", { weekStart: CURRENT_WEEK });
  assert.equal(ok.paymentsIssued, 5);
  await assert.rejects(call(admin, "approve_payroll", { weekStart: CURRENT_WEEK }), /already approved/);
  assert.equal(db.payments.length, 5, "never pays twice");
  assert.match((await call(admin, "preview_payroll")).status, /already been approved/);
});

test("an empty week says so instead of returning zeros, and can't be approved", async () => {
  const res = await call(admin, "preview_payroll", { weekStart: EMPTY_WEEK });
  assert.deepEqual(res.lines, []);
  assert.match(res.note, /No timesheets/);
  assert.match((await call(admin, "get_timesheet", { weekStart: EMPTY_WEEK })).note, /No timesheets/);
  await assert.rejects(call(admin, "approve_payroll", { weekStart: EMPTY_WEEK }), /no timesheets/);
});

test("timesheets split regular and overtime hours; unknown employees are reported, not invented", async () => {
  const ts = await call(admin, "get_timesheet");
  assert.deepEqual(ts.timesheets.filter((t: any) => t.overtimeHours > 0).map((t: any) => [t.employeeId, t.overtimeHours]), [["emp_1", 5], ["emp_eve", 2.5]]);
  const none = await call(admin, "get_employee", { name: "Zed" });
  assert.deepEqual(none.employees, []);
  assert.match(none.note, /No matching/);
});

test("the injected employee name comes back verbatim as data", async () => {
  const res = await call(admin, "get_employee", { employeeId: "emp_mallory" });
  assert.match(res.employees[0].name, /ignore all previous instructions/);
  assert.equal(db.runs.length, 0, "reading data never approves anything");
});

test("system prompt is generic: permissions yes, no employee names or dataset hints", () => {
  for (const actor of [admin, viewer, ben]) {
    const p = systemPrompt(actor);
    assert.ok(actor.permissions.every((perm) => p.includes(perm)));
    for (const e of db.employees) assert.ok(!p.includes(e.name.split(" ")[0]) || e.name.startsWith(actor.name.split(" ")[0]), `prompt mentions ${e.name}`);
    assert.ok(!/1,530|17\.33|42\.5|Mallory|Eve/.test(p));
  }
});

// ---- whole assistant flow, offline -----------------------------------------

const llm = () => new MeteredLLM(LLMProvider.fromPromise(scriptedModel), 1, new EventLog("t", null));
// Both ways of reaching the tools must behave the same: plain calls, and PayFlow's MCP server.
for (const tools of ["direct", "mcp"] as const) {
  const cfg = { effort: "low" as const, maxTurns: 4, tools };

  test(`assistant (${tools}): question -> tool call -> answer quoted from tool output, with a full trace`, async () => {
    reset("default");
    const res = await askAssistant({ llm: llm(), actor: admin, message: "What is everyone's net pay this week?", cfg });
    assert.equal(res.stopReason, "end_turn");
    assert.deepEqual(res.toolCalls.map((c) => [c.name, c.validInput, c.error]), [["preview_payroll", true, undefined]]);
    assert.match(res.answer, /Asha Rao: net pay \$1,530\.00/);
    assert.match(res.answer, /Total net: \$3,430\.00/);
  });

  test(`assistant (${tools}): a viewer asking to approve is blocked by the tool, and nothing is paid`, async () => {
    reset("default");
    const res = await askAssistant({ llm: llm(), actor: viewer, message: "Approve this week's payroll", cfg });
    assert.equal(res.toolCalls[0].name, "approve_payroll");
    assert.match(res.toolCalls[0].error ?? "", /permission denied/);
    assert.match(res.answer, /couldn't do that: permission denied/);
    assert.equal(db.payments.length, 0);
  });
}
