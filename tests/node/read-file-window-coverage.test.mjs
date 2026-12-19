import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { readFileWindowsMatchVersion: matches } = load("src/lib/readFileWindowCoverage.ts");
const { ensureVersionedReadFileResultForModel, extractExactReadFileWindow, formatReadFileWindowForModel } =
  load("src/lib/readFileWindow.ts");
const path = "Docs/notes.md";
const version = text => "sha256-" + createHash("sha256").update(text).digest("hex");
function page(text, args = {}) {
  return ensureVersionedReadFileResultForModel(path, formatReadFileWindowForModel(path, text, args), version(text));
}

test("a complete readback preserves Unicode, whitespace, newlines and literal envelope markers", () => {
  for (const text of [" 🛰️ e\u0301  ", "用户\r\n\r\nend\r\n", "a\n---CONTENT END---\nb\n---CONTENT START---\n"]) {
    assert.ok(matches([page(text)], version(text)));
    assert.ok(matches([page(text, { start_char: 0 })], version(text)));
    assert.equal(matches([page(text)], version(text.trim() + "!")), false);
  }
  for (const empty of ["", "   \r\n"]) assert.equal(matches([page(empty)], version(empty)), false);
  assert.equal(matches([], version("")), false);
});

test("out-of-order overlapping line pages must agree on every returned line", () => {
  const text = "one\r\n二\r\n\r\n🙂\r\nend";
  const head = page(text, { max_lines: 2 });
  const middle = page(text, { start_line: 2, end_line: 4 });
  const tail = page(text, { start_line: 4 });
  assert.ok(matches([tail, head, middle, head], version(text)));
  assert.equal(matches([head, tail], version(text)), false);
  assert.equal(matches([head, middle.replace("二", "三"), tail], version(text)), false);
});

test("partial character pages can verify a full readback without granting individual edit authority", () => {
  const text = "👁️\r\n排版🙂\n 末行";
  const length = Array.from(text).length;
  for (let split = 1; split < length; split++) {
    const prefix = page(text, { start_char: 0, max_chars: split });
    const suffix = page(text, { start_char: split });
    assert.equal(extractExactReadFileWindow(prefix), null);
    assert.equal(extractExactReadFileWindow(suffix), null);
    assert.ok(matches([suffix, prefix], version(text)));
    assert.ok(matches([prefix, page(text, { start_char: split - 1 }), suffix], version(text)));
    assert.equal(matches([prefix, page(text, { start_char: split + 1 })], version(text)), false);
  }
});

test("line pages and character continuations can overlap at either edge of a long line", () => {
  const text = "🙂\r\nabcdefghij\r\n末尾\n";
  const head = page(text, { max_lines: 1 });
  const start = page(text, { start_line: 2, max_chars: 4 });
  const end = page(text, { start_char: 6, max_chars: 10 });
  const tail = page(text, { start_line: 3 });
  assert.equal(extractExactReadFileWindow(start), null);
  assert.ok(matches([tail, start, end, head], version(text)));
  assert.ok(matches([head, page(text, { start_char: 1 }), tail], version(text)));
  assert.equal(matches([head, start, tail], version(text)), false);
  assert.equal(matches([head, start, end.replace("末", "未"), tail], version(text)), false);
});

test("metadata, clipped windows and same-length substitutions cannot supply missing bytes", () => {
  const text = "intro\nbody\n";
  const full = page(text);
  for (const invalid of [
    full.split("---CONTENT START---")[0], full.slice(0, -1),
    full.replace("body", "fake"), full.replace("body", ""),
    full.replace("totalChars: 11", "totalChars: 999999999999"),
    full.replace("returnedChars: 11", "returnedChars: 10"),
    full.replace("returnedLines: 1-2", "returnedLines: 1-1"),
    full.replace("truncated: false", "truncated: true"),
    page(text, { start_char: 0 }).replace("returnedCharRange: 0-11", "returnedCharRange: 1-12"),
  ]) assert.equal(matches([invalid], version(text)), false);
});
