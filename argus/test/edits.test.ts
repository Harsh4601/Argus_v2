import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyEdits } from "../src/edits.ts";

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-edits-"));
  fs.writeFileSync(path.join(dir, "a.ts"), "const x = 1;\nconst y = 1;\n");
  return dir;
}

test("applies a unique edit", () => {
  const dir = tmp();
  const r = applyEdits(dir, [{ file: "a.ts", find: "const x = 1;", replace: "const x = 2;" }]);
  assert.ok(r.ok);
  assert.equal(fs.readFileSync(path.join(dir, "a.ts"), "utf8"), "const x = 2;\nconst y = 1;\n");
});

test("rejects ambiguous and missing finds atomically", () => {
  const dir = tmp();
  const r = applyEdits(dir, [
    { file: "a.ts", find: "const x = 1;", replace: "const x = 2;" },
    { file: "a.ts", find: "const ", replace: "let " },
  ]);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /occurs 2 times/);
  assert.equal(fs.readFileSync(path.join(dir, "a.ts"), "utf8"), "const x = 1;\nconst y = 1;\n", "no partial writes");
});

test("refuses paths outside the repository", () => {
  const r = applyEdits(tmp(), [{ file: "../escape.ts", find: "", replace: "x" }]);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /escapes/);
});

test("treats $ in replacement text literally", () => {
  const dir = tmp();
  applyEdits(dir, [{ file: "a.ts", find: "const y = 1;", replace: 'const y = "$&$1";' }]);
  assert.match(fs.readFileSync(path.join(dir, "a.ts"), "utf8"), /"\$&\$1"/);
});
