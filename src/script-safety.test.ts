import assert from "node:assert/strict";
import test from "node:test";
import { findBlockingDialogCall } from "./script-safety.js";

test("detects direct blocking dialog calls", () => {
  assert.equal(findBlockingDialogCall("alert ('done')"), "alert()");
  assert.equal(findBlockingDialogCall("confirm(\"Continue?\")"), "confirm()");
  assert.equal(findBlockingDialogCall("prompt('Name')"), "prompt()");
  assert.equal(findBlockingDialogCall("new Window('dialog', 'Review').show()"), 'Window("dialog")');
});

test("ignores dialog words inside comments and strings", () => {
  assert.equal(findBlockingDialogCall("// alert('x')\nvar note = \"confirm('x')\";"), undefined);
  assert.equal(findBlockingDialogCall("/* prompt('x') */ var panel = new Window('palette');"), undefined);
});

