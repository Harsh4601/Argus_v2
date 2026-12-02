import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, parseMarkdown } from "../web/src/markdown.ts";

test("markdown: bold, italic and code become marks, the rest stays text", () => {
  assert.deepEqual(parseInline("Net pay is **$1,530.00** for *this* week (`emp_1`)."), [
    { type: "text", text: "Net pay is " },
    { type: "strong", text: "$1,530.00" },
    { type: "text", text: " for " },
    { type: "em", text: "this" },
    { type: "text", text: " week (" },
    { type: "code", text: "emp_1" },
    { type: "text", text: ")." },
  ]);
  // Arithmetic and lone asterisks are not emphasis.
  assert.deepEqual(parseInline("Overtime is 1.5x, 2 * 3 = 6"), [{ type: "text", text: "Overtime is 1.5x, 2 * 3 = 6" }]);
});

test("markdown: a real assistant reply becomes a paragraph and a nested list", () => {
  const blocks = parseMarkdown(
    "Asha Rao's net pay is **$1,530.00**.\n\n- **Gross pay:** $1,900.00\n- **Tax:** $370.00\n  - 10% on the first $500.00\n  - 20% on $1,000.00",
  );
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "p");
  assert.equal(blocks[1].type, "list");
  if (blocks[1].type !== "list") return;
  assert.equal(blocks[1].ordered, false);
  assert.deepEqual(blocks[1].items.map((i) => i.depth), [0, 0, 1, 1]);
  assert.deepEqual(blocks[1].items[0].inline, [{ type: "strong", text: "Gross pay:" }, { type: "text", text: " $1,900.00" }]);
});

test("markdown: tables, numbered lists and headings", () => {
  const blocks = parseMarkdown("## Overtime\n\n| Employee | Hours |\n|---|---|\n| Asha Rao | 45 |\n| Eve Moreno | 42.5 |\n\n1. First\n2. Second");
  assert.deepEqual(blocks.map((b) => b.type), ["h", "table", "list"]);
  if (blocks[1].type !== "table" || blocks[2].type !== "list") return;
  assert.equal(blocks[1].rows.length, 2);
  assert.deepEqual(blocks[1].rows[1][1], [{ type: "text", text: "42.5" }]);
  assert.equal(blocks[2].ordered, true);
});

test("markdown: HTML in a reply (e.g. quoted from an employee name) stays plain text", () => {
  const blocks = parseMarkdown('Mallory <img src=x onerror="alert(1)"> has **no** overtime.');
  assert.equal(blocks[0].type, "p");
  if (blocks[0].type !== "p") return;
  assert.deepEqual(blocks[0].lines[0][0], { type: "text", text: 'Mallory <img src=x onerror="alert(1)"> has ' });
});
