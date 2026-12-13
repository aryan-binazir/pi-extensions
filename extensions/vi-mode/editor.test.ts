import { visibleWidth, CURSOR_MARKER, CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { test } from "node:test";
import { editor, fullscreenEditor, keys } from "./test-support.ts";
import type { ViEditor } from "./editor.ts";
import { restoreRawDraft, placeCursor, readPastes } from "./adapter.ts";
function undoRedoRestoresPut(e: ViEditor, before: string) {
  const visible = e.getText(),
    expanded = e.getExpandedText();
  keys(e, "u");
  assert.equal(e.getText(), before);
  keys(e, "\x12");
  assert.equal(e.getText(), visible);
  assert.equal(e.getExpandedText(), expanded);
}
test("mode label stays at the bottom right across widths and modes", () => {
  const e = editor();
  for (const [key, mode] of [["", "INSERT"], ["\x1b", "NORMAL"], ["v", "VISUAL"]]) {
    if (key) e.handleInput(key);
    for (const width of [8, 20, 80]) {
      const border = e.render(width).at(-1)!;
      assert.equal(visibleWidth(border), width);
      assert.ok(border.endsWith(` ${mode} `));
    }
  }
});

test("insert uses a hardware beam without a fake block; normal restores a block", () => {
  const e = editor();
  const tui = (e as unknown as { tui: import("@earendil-works/pi-tui").TUI }).tui;
  const writes: string[] = [];
  tui.terminal.write = (data) => { writes.push(data); };
  assert.equal(tui.getShowHardwareCursor(), true);
  e.focused = true;
  e.setText("hello");
  assert.ok(e.render(40).join("").includes(CURSOR_MARKER));
  assert.ok(!e.render(40).join("").includes("\x1b[7m"));
  e.handleInput("\x1b");
  assert.equal(writes.at(-1), "\x1b[2 q");
  assert.ok(e.render(40).join("").includes(CURSOR_MARKER + "\x1b[7m"));
  e.handleInput("i");
  assert.equal(writes.at(-1), "\x1b[6 q");
  assert.ok(!e.render(40).join("").includes("\x1b[7m"));
  e.dispose();
  assert.equal(tui.getShowHardwareCursor(), false);
  assert.equal(writes.at(-1), "\x1b[0 q");
});

test("insert restores its hardware beam after reload reapplies the stock cursor setting", () => {
  const e = editor();
  const tui = (e as unknown as { tui: import("@earendil-works/pi-tui").TUI }).tui;
  const writes: string[] = [];
  tui.terminal.write = (data) => { writes.push(data); };
  e.focused = true;
  e.setText("draft");
  tui.setShowHardwareCursor(false);
  writes.length = 0;
  const rendered = e.render(40).join("");
  assert.equal(tui.getShowHardwareCursor(), true);
  assert.ok(writes.includes("\x1b[6 q"));
  assert.ok(rendered.includes(CURSOR_MARKER));
  assert.ok(!rendered.includes("\x1b[7m"));
  e.dispose();
  assert.equal(tui.getShowHardwareCursor(), false);
});

test("normal counted operator deletes two words and undo/redo restores changes", () => {
  const e = editor();
  e.setText("one two three");
  e.handleInput("\x1b");
  keys(e, "02dw");
  assert.equal(e.getExpandedText(), "three");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "one two three");
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), "three");
});
test("visual selection, named registers and text objects operate on selected text", () => {
  const e = editor();
  e.setText("say (hello world) now");
  e.handleInput("\x1b");
  keys(e, '0wl"ayiw');
  keys(e, "di(");
  assert.equal(e.getExpandedText(), "say () now");
  keys(e, '"aP');
  assert.equal(e.getExpandedText(), "say (hello) now");
  e.setText("abc xyz");
  keys(e, "0vllx");
  assert.equal(e.getExpandedText(), " xyz");
  e.setText("one\ntwo\nthree");
  keys(e, "ggVjd");
  assert.equal(e.getExpandedText(), "three");
});
for (const toggle of ["v", "V"]) {
  test(`repeating ${toggle} exits visual mode and the next delete waits for a motion`, () => {
    const e = editor();
    e.setText("abc");
    keys(e, `\x1b0${toggle}ll${toggle}`);
    assert.equal(e.getExpandedText(), "abc");
    assert.deepEqual(e.getCursor(), { line: 0, col: 2 });
    assert.ok(e.render(50).at(-1)?.endsWith(" NORMAL "));
    keys(e, "d");
    assert.equal(e.getExpandedText(), "abc");
    assert.ok(e.render(50).at(-1)?.endsWith(" NORMAL d "));
    keys(e, "h");
    assert.equal(e.getExpandedText(), "ac");
    e.dispose();
  });
}
test("switching visual modes preserves the anchor across lines in both directions", () => {
  for (const { input, mode, cursor, expected } of [
    { input: "gg02lvj2lV", mode: "LINE", cursor: { line: 1, col: 4 }, expected: "mnopqr" },
    { input: "gg02lVj2lv", mode: "VISUAL", cursor: { line: 1, col: 4 }, expected: "abl\nmnopqr" },
    { input: "G04lvk2hV", mode: "LINE", cursor: { line: 1, col: 2 }, expected: "abcdef" },
    { input: "G04lVk2hv", mode: "VISUAL", cursor: { line: 1, col: 2 }, expected: "abcdef\nghr" },
    { input: "gg02lvj2lVv", mode: "VISUAL", cursor: { line: 1, col: 4 }, expected: "abl\nmnopqr" },
    { input: "G04lvk2hVv", mode: "VISUAL", cursor: { line: 1, col: 2 }, expected: "abcdef\nghr" },
  ]) {
    const e = editor();
    e.setText("abcdef\nghijkl\nmnopqr");
    keys(e, "\x1b" + input);
    assert.equal(e.getExpandedText(), "abcdef\nghijkl\nmnopqr", input);
    assert.deepEqual(e.getCursor(), cursor, input);
    assert.ok(e.render(50).at(-1)?.endsWith(` ${mode} `), input);
    keys(e, "d");
    assert.equal(e.getExpandedText(), expected, input);
    e.dispose();
  }
});
test("visual toggle exit clears an earlier pending operator", () => {
  for (const toggle of ["v", "V"]) {
    const e = editor();
    e.setText("abc");
    keys(e, `\x1b0d${toggle}${toggle}d`);
    assert.equal(e.getExpandedText(), "abc");
    assert.ok(e.render(50).at(-1)?.endsWith(" NORMAL d "));
    keys(e, "l");
    assert.equal(e.getExpandedText(), "bc");
    e.dispose();
  }
});
test("visual toggle exit restores a normal cursor at end of text", () => {
  for (const toggle of ["v", "V"]) {
    for (const { text, input, cursor } of [
      { text: "a😀", input: "0", cursor: { line: 0, col: 1 } },
      { text: "", input: "0", cursor: { line: 0, col: 0 } },
      { text: "abc\n", input: "G", cursor: { line: 1, col: 0 } },
    ]) {
      const e = editor();
      e.setText(text);
      keys(e, `\x1b${input}${toggle}w${toggle}`);
      assert.equal(e.getExpandedText(), text);
      assert.deepEqual(e.getCursor(), cursor);
      assert.ok(e.render(50).at(-1)?.endsWith(" NORMAL "));
      e.dispose();
    }
  }
});
test("switching visual modes retains the selected named register", () => {
  const e = editor();
  e.setText("abcdef\nghijkl\nmnopqr");
  keys(e, '\x1bgg02l"avj2lVvy');
  e.setText("X");
  keys(e, '0"ap');
  assert.equal(e.getExpandedText(), "Xcdef\nghijk");
  e.dispose();
});
test("bracketed paste is one undo transaction and never interpreted as vi commands", () => {
  const e = editor();
  e.setText("draft");
  e.handleInput("\x1b");
  const payload = "i".repeat(5000) + "\nhello";
  e.handleInput("\x1b[200~" + payload.slice(0, 80));
  e.handleInput(payload.slice(80) + "\x1b[201~");
  assert.equal(e.getExpandedText(), "draf" + payload + "t");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "draft");
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), "draf" + payload + "t");
});
test("an insert edit is one undo step", () => {
  const e = editor();
  e.setText("alpha beta");
  e.handleInput("\x1b");
  keys(e, "0cw");
  keys(e, "new");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "new beta");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "alpha beta");
});
test("an inner-bracket object takes the innermost pair", () => {
  const e = editor();
  e.setText("x (a (b) c) y");
  e.handleInput("\x1b");
  keys(e, "0wldi(");
  assert.equal(e.getExpandedText(), "x () y");
});
test("a counted dd yanks every deleted line for a later put", () => {
  const e = editor();
  e.setText("one\ntwo\nthree");
  e.handleInput("\x1b");
  keys(e, "gg2dd");
  assert.equal(e.getExpandedText(), "three");
  keys(e, "P");
  assert.equal(e.getExpandedText(), "one\ntwo\nthree");
});
test("paste preserves tabs, CRLF, unicode, and split terminators as one edit", () => {
  const e = editor();
  e.handleInput("\x1b");
  const payload = "\t😀\r\nraw\rtext";
  e.handleInput("\x1b[200~" + payload + "\x1b[20");
  e.handleInput("1~");
  assert.equal(e.getExpandedText(), payload);
  keys(e, "u");
  assert.equal(e.getExpandedText(), "");
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), payload);
});
test("grapheme motions and deletion never split an emoji and external drafts reset undo", () => {
  const e = editor();
  e.setText("😀x");
  e.handleInput("\x1b");
  keys(e, "0lx");
  assert.equal(e.getExpandedText(), "😀");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "😀x");
  e.setText("new draft");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "new draft");
});
test("split opening marker and lifecycle disposal do not leak an unfinished paste", () => {
  const e = editor();
  e.handleInput("\x1b[20");
  e.handleInput("0~payload\x1b[201~");
  assert.equal(e.getExpandedText(), "payload");
  e.handleInput("\x1b[200~unfinished");
  e.dispose();
  e.setText("next");
  e.handleInput("!");
  assert.equal(e.getExpandedText(), "next!");
});
test("a split paste opener after ordinary text preserves the text and hides terminal escapes", () => {
  const whole = editor();
  whole.handleInput("foo\x1b[200~bar\x1b[201~");
  assert.equal(whole.getExpandedText(), "foobar");

  const split = editor();
  split.handleInput("foo\x1b[20");
  assert.equal(split.getText(), "foo");
  assert.equal(split.getExpandedText(), "foo");
  split.handleInput("0~bar\x1b[201~");
  assert.equal(split.getText(), whole.getText());
  assert.equal(split.getExpandedText(), whole.getExpandedText());
  assert.ok(!split.getText().includes("\x1b"));
  split.handleInput("\x1b");
  keys(split, "u");
  assert.equal(split.getExpandedText(), "foo");

  const withSuffix = editor();
  withSuffix.handleInput("foo\x1b[20");
  withSuffix.handleInput("0~bar\x1b[201~!");
  assert.equal(withSuffix.getExpandedText(), "foobar!");
});
test("a legacy Alt+[ is a complete key and never holds back the next one", () => {
  const e = editor();
  e.setText("abc");
  keys(e, "\x1b0");
  e.handleInput("\x1b[");
  e.handleInput("x");
  assert.equal(e.getExpandedText(), "bc");
  keys(e, "i");
  e.handleInput("\x1b[");
  e.handleInput("y");
  assert.equal(e.getExpandedText(), "ybc");
  // A stalled read inside the opener arrives as a fragment followed by single characters.
  e.setText("");
  keys(e, "\x1b");
  for (const chunk of ["\x1b[20", "0", "~", "d", "d", "\x1b[201~"]) e.handleInput(chunk);
  assert.equal(e.getExpandedText(), "dd");
  // A fragment whose continuation never arrives is dropped before the next whole paste.
  e.handleInput("\x1b[2");
  e.handleInput("\x1b[200~hi\x1b[201~");
  assert.equal(e.getExpandedText(), "ddhi");
});
test("raw tabs and carriage returns render safely in insert, normal and wrapped visual selection", () => {
  const e = editor();
  const payload = "abc\t😀\rZ";
  e.handleInput("\x1b[200~" + payload + "\x1b[201~");
  e.focused = true;
  for (const mode of ["insert", "normal", "visual"]) {
    if (mode === "normal") e.handleInput("\x1b");
    if (mode === "visual") keys(e, "0v$l");
    const rendered = e.render(8);
    assert.equal(
      e.getExpandedText(),
      payload,
      "rendering must not mutate the payload",
    );
    assert.ok(
      rendered.every((line) => !line.includes("\t") && !line.includes("\r")),
    );
    assert.ok(
      rendered.every((line) => visibleWidth(line) <= 8),
      "every wrapped row fits the terminal",
    );
    assert.ok(
      rendered.join("\n").includes("␍"),
      "CR has a visible, non-control representation",
    );
  }
  const selected = e.render(8).join("\n");
  assert.match(selected, /(?:\x1b\[7m \x1b\[0m){4}/);
});
test("display projection maps raw cursor positions and restores state when rendering fails", () => {
  const e = editor();
  e.setText("a\t😀\rZ");
  e.focused = true;
  e.handleInput("\x1b");
  keys(e, "0ll");
  const rawCursor = e.getCursor();
  const row = e.render(30).find((line) => line.includes(CURSOR_MARKER))!;
  assert.equal(visibleWidth(row.split(CURSOR_MARKER)[0]), 5);
  assert.deepEqual(e.getCursor(), rawCursor);
  assert.equal(e.getExpandedText(), "a\t😀\rZ");
  e.borderColor = () => {
    throw new Error("render failed");
  };
  assert.throws(() => e.render(30), /render failed/);
  assert.equal(e.getExpandedText(), "a\t😀\rZ");
  assert.deepEqual(e.getCursor(), rawCursor);
});
test("unsafe terminal controls are removed before draft display", () => {
  const e = editor();
  const payload = "\x1b[31mred\x07\x9b0m";
  e.handleInput("\x1b[200~" + payload + "\x1b[201~");
  const rendered = e.render(50).join("\n");
  assert.equal(e.getExpandedText(), "[31mred0m");
  assert.ok(rendered.includes("[31mred0m"));
  assert.ok(!rendered.includes("\x1b[31m"));
});
test("end-of-line deletion and character selection preserve whole graphemes", () => {
  const e = editor();
  e.setText("ab😀");
  e.handleInput("\x1b");
  keys(e, "$x");
  assert.equal(e.getExpandedText(), "ab");
  e.setText("😀tail");
  keys(e, "0vd");
  assert.equal(e.getExpandedText(), "tail");
});
test("counts on G and gg jump to the requested logical line", () => {
  const e = editor();
  e.setText("one\ntwo\nthree\nfour");
  e.handleInput("\x1b");
  keys(e, "2G");
  assert.deepEqual(e.getCursor(), { line: 1, col: 0 });
  keys(e, "3gg");
  assert.deepEqual(e.getCursor(), { line: 2, col: 0 });
  keys(e, "G");
  assert.deepEqual(e.getCursor(), { line: 3, col: 0 });
  keys(e, "gg");
  assert.deepEqual(e.getCursor(), { line: 0, col: 0 });
});
test("draft ingestion strips unsafe controls and submission also strips carriage returns", () => {
  const e = editor();
  const raw = "log \x1b]52;c;abc\x07 \x1b[2J\r\nend";
  e.handleInput("\x1b[200~" + raw + "\x1b[201~");
  assert.equal(e.getExpandedText(), "log ]52;c;abc [2J\r\nend");
  let sent = "";
  e.onSubmit = (text) => {
    sent = text;
  };
  e.handleInput("\r");
  assert.equal(sent, "log ]52;c;abc [2J\nend");
});
test("quote objects work and missing objects disarm operators without losing registers", () => {
  const e = editor();
  e.setText('say "hello" now');
  e.handleInput("\x1b");
  keys(e, '0wldi"');
  assert.equal(e.getExpandedText(), 'say "" now');
  e.setText("keep me\nsecond");
  keys(e, 'gg"ayy');
  keys(e, 'di"jw');
  assert.equal(e.getExpandedText(), "keep me\nsecond");
  keys(e, '"ap');
  assert.equal(e.getExpandedText(), "keep me\nsecond\nkeep me");
});
test("a closing quote belongs to its enclosing string for delete objects", () => {
  const e = editor();
  e.setText('say "one" and "two"');
  keys(e, '\x1b08lda"');
  assert.equal(e.getText(), 'say  and "two"');
  assert.equal(e.getExpandedText(), 'say  and "two"');
  e.dispose();
});
for (const quote of ['"', "'", "`"])
  for (const scenario of [
    {
      input: `say ${quote}one${quote}`,
      positions: [4, 6, 8],
      inner: `say ${quote}${quote}`,
      around: "say ",
      changed: `say ${quote}X${quote}`,
      yanked: "one",
    },
    {
      input: `say ${quote}one${quote} and ${quote}two${quote}`,
      positions: [4, 6, 8],
      inner: `say ${quote}${quote} and ${quote}two${quote}`,
      around: `say  and ${quote}two${quote}`,
      changed: `say ${quote}X${quote} and ${quote}two${quote}`,
      yanked: "one",
    },
    {
      input: `say ${quote}one${quote} and ${quote}two${quote}`,
      positions: [14, 16, 18],
      inner: `say ${quote}one${quote} and ${quote}${quote}`,
      around: `say ${quote}one${quote} and `,
      changed: `say ${quote}one${quote} and ${quote}X${quote}`,
      yanked: "two",
    },
    {
      input: `say ${quote}one${quote}${quote}two${quote}`,
      positions: [9, 11, 13],
      inner: `say ${quote}one${quote}${quote}${quote}`,
      around: `say ${quote}one${quote}`,
      changed: `say ${quote}one${quote}${quote}X${quote}`,
      yanked: "two",
    },
  ])
    for (const position of scenario.positions)
      for (const operation of ["di", "da", "ci", "yi", "vi", "va"])
        test(`${operation}${quote} selects the enclosing pair at column ${position} in ${scenario.input}`, () => {
          const e = editor();
          e.setText(scenario.input);
          keys(e, `\x1b0${position}l${operation}${quote}`);
          let expected = scenario.inner;
          if (operation === "da" || operation === "va") expected = scenario.around;
          if (operation.startsWith("v")) keys(e, "d");
          if (operation === "ci") {
            keys(e, "X\x1b");
            expected = scenario.changed;
          }
          if (operation === "yi") {
            assert.equal(e.getText(), scenario.input);
            assert.equal(e.getExpandedText(), scenario.input);
            keys(e, "$p");
            expected = scenario.input + scenario.yanked;
          }
          assert.equal(e.getText(), expected);
          assert.equal(e.getExpandedText(), expected);
          e.dispose();
        });
test("quote objects require an enclosing pair and preserve the register on a miss", () => {
  for (const quote of ['"', "'", "`"])
    for (const [input, position] of [
      [`say ${quote}one${quote} and ${quote}two${quote}`, 11],
      [`say ${quote}one${quote} end`, 12],
      [`say ${quote}one`, 6],
    ] satisfies [string, number][]) {
      const e = editor();
      e.setText(input);
      keys(e, `\x1b0yiw0${position}ldi${quote}`);
      assert.equal(e.getText(), input);
      keys(e, "$p");
      assert.equal(e.getText(), input + "say");
      e.dispose();
    }
});
test("quote pairing retains multiline objects", () => {
  for (const quote of ['"', "'", "`"])
    for (const motion of ["gg04l", "gg0j4l"]) {
      const e = editor();
      e.setText(`say ${quote}one\nmore${quote} end`);
      keys(e, `\x1b${motion}di${quote}`);
      assert.equal(e.getText(), `say ${quote}${quote} end`);
      e.dispose();
    }
});
test("unicode word objects and cw edge positions respect word boundaries", () => {
  const e = editor();
  e.setText("café bar");
  e.handleInput("\x1b");
  keys(e, "0diw");
  assert.equal(e.getExpandedText(), " bar");
  e.setText("naïve test");
  keys(e, "0dw");
  assert.equal(e.getExpandedText(), "test");
  e.setText("alpha beta");
  keys(e, "04lcwX");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "alphX beta");
  e.setText("alpha beta");
  keys(e, "05lcwX");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "alphaXbeta");
});
test("line operators preserve line boundaries and delete the final line completely", () => {
  const e = editor();
  e.setText("one\ntwo\nthree");
  e.handleInput("\x1b");
  keys(e, "2GccX");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "one\nX\nthree");
  e.setText("a\nb\nc");
  keys(e, "Gdd");
  assert.equal(e.getExpandedText(), "a\nb");
  keys(e, "dd");
  assert.equal(e.getExpandedText(), "a");
  e.setText("a\nb\nc");
  keys(e, "ggdj");
  assert.equal(e.getExpandedText(), "c");
  e.setText("a\nb\nc");
  keys(e, "ggcjX");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "X\nc");
});
test("vertical motions retain preferred column and horizontal motions stay on characters", () => {
  const e = editor();
  e.setText("aaaaaaaa\nb\ncccccccc");
  e.handleInput("\x1b");
  keys(e, "gg$jj");
  assert.deepEqual(e.getCursor(), { line: 2, col: 7 });
  e.setText("ab\ncd");
  keys(e, "gg0lll");
  assert.deepEqual(e.getCursor(), { line: 0, col: 1 });
});
test("dd then p on an empty draft edits nothing", () => {
  const e = editor();
  e.setText("");
  e.handleInput("\x1b");
  keys(e, "ddp");
  assert.equal(e.getExpandedText(), "");
});
test("huge counted motions stop at boundaries and repeated paste remains bounded", () => {
  const e = editor();
  e.setText("a\nb\nc");
  e.handleInput("\x1b");
  keys(e, "gg9999d9999j");
  assert.equal(e.getExpandedText(), "");
  e.setText("x".repeat(2000));
  keys(e, "ggyy9999p");
  assert.equal(e.getExpandedText().length, 2000, "an oversized put is refused outright");
});
test("I inserts at the first non-blank character", () => {
  const e = editor();
  e.setText("  ab");
  e.handleInput("\x1b");
  keys(e, "IZ");
  assert.equal(e.getExpandedText(), "  Zab");
});
test("a paste over a visual selection replaces it", () => {
  const e = editor();
  e.setText("abcdef");
  e.handleInput("\x1b");
  keys(e, "0vll");
  e.handleInput("\x1b[200~X\x1b[201~");
  assert.equal(e.getExpandedText(), "Xdef");
});
test("native undo cannot restore a draft replaced from outside the editor", () => {
  const e = editor();
  e.setText("old");
  e.setText("new");
  e.handleInput("i");
  e.handleInput("\x1f");
  assert.equal(e.getExpandedText(), "new");
  assert.equal(visibleWidth(e.render(50).at(-1)!), 50, "the mode label still fills the border");
});
test("programmatic image-path insertion participates in vi undo", () => {
  const e = editor();
  e.setText("draft");
  e.handleInput("\x1b");
  e.insertTextAtCursor(" /tmp/image.png");
  assert.equal(e.getExpandedText(), "draf /tmp/image.pngt");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "draft");
});
test("programmatic insertion separates earlier and later typing in undo and redo", () => {
  const e = editor();
  keys(e, "abc");
  e.insertTextAtCursor(" /tmp/image.png");
  keys(e, "tail\x1b");
  assert.equal(e.getExpandedText(), "abc /tmp/image.pngtail");
  for (const text of ["abc /tmp/image.png", "abc", ""]) {
    keys(e, "u");
    assert.equal(e.getExpandedText(), text);
  }
  for (const text of ["abc", "abc /tmp/image.png", "abc /tmp/image.pngtail"]) {
    keys(e, "\x12");
    assert.equal(e.getExpandedText(), text);
  }
});
test("consecutive multiline insertions undo independently without later typing", () => {
  const e = editor();
  keys(e, "abc");
  e.insertTextAtCursor("\nimage");
  e.insertTextAtCursor("\nnext");
  keys(e, "\x1bu");
  assert.equal(e.getExpandedText(), "abc\nimage");
  assert.deepEqual(e.getCursor(), { line: 1, col: 4 });
  for (const text of ["abc", ""]) {
    keys(e, "u");
    assert.equal(e.getExpandedText(), text);
  }
  for (const text of ["abc", "abc\nimage", "abc\nimage\nnext"]) {
    keys(e, "\x12");
    assert.equal(e.getExpandedText(), text);
  }
});
test("programmatic insertion skips an unchanged typing transaction", () => {
  const e = editor();
  e.setText("seed");
  keys(e, "\x1b0xi");
  e.insertTextAtCursor("IMG");
  keys(e, "\x1bu");
  assert.equal(e.getExpandedText(), "eed");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "seed");
});
test("programmatic insertion commits a change command before any typing", () => {
  const e = editor();
  e.setText("seed");
  keys(e, "\x1b0C");
  e.insertTextAtCursor("IMG");
  keys(e, "\x1bu");
  assert.equal(e.getExpandedText(), "");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "seed");
  for (const text of ["", "IMG"]) {
    keys(e, "\x12");
    assert.equal(e.getExpandedText(), text);
  }
});
test("empty programmatic insertion preserves pending typing and redo", () => {
  for (const input of ["", "\x00\x07"]) {
    const e = editor();
    keys(e, "abc");
    e.insertTextAtCursor(input);
    keys(e, "tail\x1bu");
    assert.equal(e.getExpandedText(), "");
    e.insertTextAtCursor(input);
    keys(e, "\x12");
    assert.equal(e.getExpandedText(), "abctail");
  }
});
test("programmatic insertion after undo replaces the old redo branch", () => {
  const e = editor();
  keys(e, "abc");
  e.insertTextAtCursor("IMG");
  keys(e, "\x1bu");
  assert.equal(e.getExpandedText(), "abc");
  e.insertTextAtCursor("NEW");
  keys(e, "\x12");
  assert.equal(e.getExpandedText(), "abNEWc");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "abc");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "");
});
test("an upward delete takes both whole lines", () => {
  const e = editor();
  e.setText("a\nb\nc");
  e.handleInput("\x1b");
  keys(e, "2Gdk");
  assert.equal(e.getExpandedText(), "c");
});
test("a downward yank puts back both whole lines", () => {
  const e = editor();
  e.setText("a\nb\nc");
  e.handleInput("\x1b");
  keys(e, "ggyjGp");
  assert.equal(e.getExpandedText(), "a\nb\nc\na\nb");
});
test("a counted cc replaces every counted line with one", () => {
  const e = editor();
  e.setText("one\ntwo\nthree");
  e.handleInput("\x1b");
  keys(e, "gg2ccX");
  e.handleInput("\x1b");
  assert.equal(e.getExpandedText(), "X\nthree");
});
test("dd on a trailing empty line keeps the line above", () => {
  const e = editor();
  e.setText("a\n");
  e.handleInput("\x1b");
  keys(e, "Gdd");
  assert.equal(e.getExpandedText(), "a");
});
test("streaming follow-up reads cannot export pasted terminal escape controls", () => {
  const e = editor();
  e.handleInput("\x1b[200~log \x1b]52;c;PAYLOAD\x07\x9b0m\t\r\nend\x1b[201~");
  let queued = "";
  e.onAction("app.message.followUp", () => { queued = e.getExpandedText(); });
  e.handleInput("\x1b\r");
  assert.equal(queued, "log ]52;c;PAYLOAD0m\t\r\nend");
  e.setText("external \x1b[2J\x07");
  assert.equal(e.getExpandedText(), "external [2J");
  e.insertTextAtCursor("\x1b]52;c;X\x07");
  assert.equal(e.getExpandedText(), "external [2J]52;c;X");
});
test("restoring another draft cancels visual and line selections", () => {
  for (const selection of ["v", "V"]) {
    const e = editor();
    e.setText("hello world");
    e.handleInput("\x1b");
    keys(e, "0" + selection + "lll");
    e.setText("short");
    assert.ok(e.render(40).at(-1)!.includes("NORMAL"));
    assert.ok(!e.render(40).join("\n").includes("\x1b[7ms"));
    keys(e, "d");
    assert.equal(e.getExpandedText(), "short");
  }
});
test("r, m and q name registers, and unsupported m and q swallow their argument", () => {
  for (const name of ["r", "m", "q"]) {
    const e = editor();
    e.setText("keep me\nsecond");
    e.handleInput("\x1b");
    keys(e, 'gg"' + name + 'yyG"' + name + 'p');
    assert.equal(e.getExpandedText(), "keep me\nsecond\nkeep me");
    if (name === "r") continue;
    for (const argument of ["x", "a"]) {
      e.setText("alpha beta");
      keys(e, "0" + name + argument);
      assert.equal(e.getExpandedText(), "alpha beta", name + argument);
      keys(e, "x");
      assert.equal(e.getExpandedText(), "lpha beta", name + argument);
    }
    e.setText("alpha");
    keys(e, "0" + name);
    e.handleInput("\x1b");
    keys(e, "x");
    assert.equal(e.getExpandedText(), "lpha", "Escape cancels the pending argument");
  }
});
test("unsupported m and q consume Unicode arguments without inserting or swallowing the next command", () => {
  for (const command of ["m", "q"]) {
    for (const argument of ["é", "😀", "e\u0301", "👩‍💻", "\x1b[128512u", "\x1b[769u"]) {
      const e = editor();
      e.setText("abc");
      keys(e, "\x1b0" + command);
      e.handleInput(argument);
      assert.equal(e.getExpandedText(), "abc", command + argument);
      e.handleInput("x");
      assert.equal(e.getExpandedText(), "bc", command + argument);
      e.dispose();
    }
  }
});
test("r, m and q consume DEL and C1 arguments without inserting or swallowing the next command", () => {
  for (const command of ["r", "m", "q"]) {
    for (const argument of ["\x7f", "\x80", "\x85", "\x9b", "\x9f", "\x1b[133u", "\x1b[155u"]) {
      const e = editor();
      e.setText("abc");
      keys(e, "\x1b0" + command);
      e.handleInput(argument);
      assert.equal(e.getExpandedText(), "abc", command + argument);
      e.handleInput("x");
      assert.equal(e.getExpandedText(), "bc", command + argument);
      e.dispose();
    }
  }
});
test("pending arguments swallow one argument, even u or Ctrl+R, and a missing find cancels operators", () => {
  const all = ["x", "D", "p", "u", "o", "a", "\x12", "\x1b[27;5;114~", "\x1b[27;2;68~", "\x1b[68;2u"];
  const absent = all.filter((argument) => !["p", "a"].includes(argument));
  for (const [commands, argumentList] of [
    [["m", "q", "dr", "vr"], all],
    [["f", "F", "t", "T", "df", "ct", "2f", "d2T", "yF", "vt"], absent],
  ] as const) {
    for (const command of commands) {
      for (const argument of argumentList) {
        const e = editor();
        e.setText("alpha beta");
        keys(e, "\x1b0yiwxxu" + command);
        e.handleInput(argument);
        const label = JSON.stringify(command + argument);
        assert.equal(e.getExpandedText(), "lpha beta", label);
        assert.ok(!e.render(40).at(-1)!.endsWith(" INSERT "), label);
        keys(e, "x");
        assert.equal(e.getExpandedText(), "pha beta", label + " leaves no pending count or operator");
        e.dispose();
      }
    }
  }
});
test("a register name is read before undo, and an invalid one cancels the command", () => {
  const e = editor();
  e.setText("one\ntwo");
  keys(e, '\x1bgg"uyyjyy"up');
  assert.equal(e.getExpandedText(), "one\ntwo\none");
  keys(e, 'ggd"!w');
  assert.equal(e.getExpandedText(), "one\ntwo\none");
  assert.deepEqual(e.getCursor(), { line: 1, col: 0 });
});
test("normal mode rejects unsupported printable events and cancels pending commands", () => {
  for (const pending of ["", "d", "di", "g", '"']) {
    for (const input of ["😀", "e\u0301", "👩‍💻", "\x1b[128512u", "rm", "ia", "toString"]) {
      const e = editor();
      e.setText("abc");
      keys(e, "\x1b0" + pending);
      e.handleInput(input);
      assert.equal(e.getExpandedText(), "abc", pending + input);
      e.handleInput("x");
      assert.equal(e.getExpandedText(), "bc", pending + input);
      e.dispose();
    }
  }
});
test("insert mode still accepts Unicode printable events", () => {
  for (const [input, text] of [["😀", "😀"], ["e\u0301", "e\u0301"], ["👩‍💻", "👩‍💻"], ["\x1b[128512u", "😀"]]) {
    const e = editor();
    e.setText("abc");
    e.handleInput(input);
    assert.equal(e.getExpandedText(), "abc" + text);
    e.dispose();
  }
});
test("arrow keys retain priority over pending arguments", () => {
  const e = editor();
  e.setText("abc");
  keys(e, "\x1b0r");
  e.handleInput("\x1b[C");
  assert.deepEqual(e.getCursor(), { line: 0, col: 1 });
  e.handleInput("😀");
  assert.equal(e.getExpandedText(), "a😀c");
  e.handleInput("x");
  assert.equal(e.getExpandedText(), "ac");
  e.dispose();
});
test("refused oversized put preserves the redo history", () => {
  const e = editor();
  e.setText("x".repeat(2000));
  e.handleInput("\x1b");
  keys(e, 'gg"ayyxu"a9999p');
  assert.equal(e.getExpandedText().length, 2000);
  e.handleInput("\x12");
  assert.equal(e.getExpandedText().length, 0);
});
test("normal mode and pending vi arguments forward save and stash shortcuts to core and extensions", () => {
  for (const prefix of ["", "di", '"', "r", "f", "m", "q", "vi"]) {
    for (const chord of ["\x13", "\x1b[115;5u", "\x1b[115;6u"]) {
      const e = editor();
      e.setText("keep draft");
      e.handleInput("\x1b");
      keys(e, prefix);
      let forwarded = "";
      e.onExtensionShortcut = (data) => { forwarded = data; return true; };
      e.handleInput(chord);
      assert.equal(forwarded, chord);
      assert.equal(e.getExpandedText(), "keep draft");
      if (["r", "f", "m", "q"].includes(prefix)) {
        e.handleInput("😀");
        e.handleInput("x");
        assert.equal(e.getExpandedText(), "keep draf");
      }
      e.dispose();
    }
  }
});
test("submitting a draft clears vi undo and insertion history", () => {
  for (const insert of [false, true]) {
    const e = editor();
    let sent = "";
    e.onSubmit = (text) => { sent = text; };
    keys(e, "first draft");
    e.handleInput("\x1b");
    keys(e, "0x");
    if (insert) keys(e, "i");
    e.handleInput("\r");
    assert.equal(sent, "irst draft");
    if (insert) e.handleInput("\x1b");
    keys(e, "u");
    assert.equal(e.getExpandedText(), "");
    e.handleInput("\x12");
    assert.equal(e.getExpandedText(), "");
  }
});
test("leaving insert mode places the normal cursor on the preceding grapheme", () => {
  const e = editor();
  keys(e, "abc");
  e.handleInput("\x1b");
  keys(e, "x");
  assert.equal(e.getExpandedText(), "ab");
  e.setText("old tail");
  keys(e, "0cwnew");
  e.handleInput("\x1b");
  keys(e, "x");
  assert.equal(e.getExpandedText(), "ne tail");
  e.setText("😀");
  keys(e, "A");
  e.handleInput("\x1b");
  keys(e, "x");
  assert.equal(e.getExpandedText(), "");
});
test("visual register puts replace selection and leave normal mode", () => {
  for (const put of ["p", "P"]) {
    const e = editor();
    e.setText("abc def");
    e.handleInput("\x1b");
    keys(e, "0yiwwvl" + put);
    assert.equal(e.getExpandedText(), "abc abcf");
    assert.ok(e.render(40).at(-1)!.includes("NORMAL"));
    keys(e, "u");
    assert.equal(e.getExpandedText(), "abc def");
  }
});

test("collapsed markers are atomic for motions, objects, visual edits, registers and undo", () => {
  const e = editor();
  const payload = "\t😀\r\npayload\rtext\n".repeat(100);
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  const marker = e.getText();
  assert.match(marker, /^\[paste #\d+ \+\d+ lines\]$/);
  e.handleInput("z");
  e.handleInput("\x1b");
  keys(e, "0l");
  assert.equal(e.getCursor().col, marker.length);
  keys(e, "h");
  assert.equal(e.getCursor().col, 0);
  keys(e, 'v"ay');
  keys(e, "v");
  const rendered = e.render(12).join("");
  for (const char of marker) assert.ok(rendered.includes(`\x1b[7m${char}\x1b[0m`));
  keys(e, "x");
  assert.equal(e.getExpandedText(), "z");
  keys(e, "u");
  assert.equal(e.getText(), marker + "z");
  assert.equal(e.getExpandedText(), payload + "z");
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), "z");
  keys(e, '"aP');
  assert.equal(e.getExpandedText(), payload + "z");
  keys(e, "0di[");
  assert.equal(e.getExpandedText(), payload + "z", "a marker's own brackets are not an object");
});

test("insert backspace and undo keep multiple collapsed payloads and IDs intact", () => {
  const e = editor();
  const first = "first\t\r\n".repeat(100), second = "second\n".repeat(100);
  e.handleInput(`\x1b[200~${first}\x1b[201~`);
  e.handleInput(`\x1b[200~${second}\x1b[201~`);
  const markers = e.getText();
  e.handleInput("\x7f");
  assert.equal(e.getExpandedText(), first);
  e.handleInput("\x1b");
  keys(e, "u");
  assert.equal(e.getText(), markers);
  assert.equal(e.getExpandedText(), first + second);
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), first);
  keys(e, "a");
  e.handleInput(`\x1b[200~${second}\x1b[201~`);
  assert.equal(e.getExpandedText(), first + second);
});

test("deleted collapsed pastes leave the live registry while reachable undo retains their payloads", () => {
  const e = editor();
  const payload = (i: number) => `paste ${i}\t\r\n` + "x".repeat(32768);
  try {
    for (let i = 0; i < 400; i++) {
      e.handleInput(`\x1b[200~${payload(i)}\x1b[201~`);
      e.handleInput("\x7f");
      assert.equal(e.getText(), "");
    }
    assert.equal(readPastes(e).pastes.size, 0, "the empty draft must not retain deleted payloads");
    keys(e, "\x1bu");
    assert.equal(e.getExpandedText(), payload(399), "the pending insertion snapshot keeps the last paste");
    e.handleInput("\x12");
    assert.equal(e.getExpandedText(), "");
    e.insertTextAtCursor("z");
    keys(e, "0");
    for (let i = 0; i < 201; i++) e.handleInput("~");
    for (let i = 0; i < 201; i++) {
      e.handleInput("u");
      assert.doesNotMatch(e.getText(), /\[paste #/);
      assert.equal(readPastes(e).pastes.size, 0, "expired pastes must not reappear in ordinary snapshots");
    }
  } finally {
    e.dispose();
  }
});

test("named and unnamed registers restore expired collapsed payloads with fresh IDs", () => {
  const e = editor();
  const named = "named\t\r\n".repeat(200), unnamed = "unnamed\t\r\n".repeat(200);
  try {
    e.handleInput(`\x1b[200~${named}\x1b[201~`);
    keys(e, '\x1b0"ax');
    keys(e, "i");
    e.handleInput(`\x1b[200~${unnamed}\x1b[201~`);
    keys(e, "\x1b0x");
    e.insertTextAtCursor("z");
    keys(e, "0");
    for (let i = 0; i < 201; i++) e.handleInput("~");
    assert.equal(readPastes(e).pastes.size, 0);
    keys(e, '"aP');
    assert.equal(e.getExpandedText(), named + "Z");
    assert.deepEqual([...readPastes(e).pastes.keys()], [3]);
    undoRedoRestoresPut(e, "Z");
    keys(e, "p");
    assert.equal(e.getExpandedText(), named + unnamed + "Z");
    assert.deepEqual([...readPastes(e).pastes.keys()], [3, 4]);
  } finally {
    e.dispose();
  }
});

test("pruning preserves collapsed payloads referenced by Pi's native kill ring", () => {
  const e = editor();
  const first = "first\t\r\n".repeat(200), second = "second\t\r\n".repeat(200);
  try {
    e.handleInput(`\x1b[200~${first}\x1b[201~`);
    e.handleInput("\x15");
    e.handleInput(`\x1b[200~${second}\x1b[201~`);
    e.handleInput("\x15");
    keys(e, "\x1b");
    e.insertTextAtCursor("z");
    keys(e, "0");
    for (let i = 0; i < 201; i++) e.handleInput("~");
    e.handleInput("\x19");
    assert.equal(e.getExpandedText(), second + "Z");
    e.handleInput("\x1by");
    assert.equal(e.getExpandedText(), first + "Z");
  } finally {
    e.dispose();
  }
});

test("native history browsing and undo retain a collapsed insert draft", () => {
  const payload = "native\t\r\n".repeat(200);
  for (const steps of [
    [["\x1b[A", payload], ["\x1b[A", "previous"], ["\x1b[B", payload]],
    [["\x17", ""], ["\x1f", payload]],
  ]) {
    const e = editor();
    try {
      e.addToHistory("previous");
      e.handleInput(`\x1b[200~${payload}\x1b[201~`);
      for (const [input, expected] of steps) {
        e.handleInput(input);
        assert.equal(e.getExpandedText(), expected);
      }
    } finally {
      e.dispose();
    }
  }
});

test("redo retains payloads acquired by the native kill ring after its snapshot", () => {
  const e = editor();
  const payload = "redo\t\r\n".repeat(200);
  try {
    e.handleInput(`\x1b[200~${payload}\x1b[201~`);
    keys(e, "\x1b0xuA");
    e.handleInput("\x15");
    e.handleInput("\x19");
    assert.equal(e.getExpandedText(), payload);
    keys(e, "\x1b");
    e.handleInput("\x12");
    assert.equal(e.getText(), "");
    keys(e, "i");
    e.handleInput("\x19");
    assert.equal(e.getExpandedText(), payload);
    let submitted = "";
    e.onSubmit = text => { submitted = text; };
    e.handleInput("\r");
    assert.equal(submitted, payload.trim().replace(/\r/g, ""));
  } finally {
    e.dispose();
  }
});

test("discarding redo can reuse a paste ID without restoring the old payload", () => {
  const e = editor();
  const first = "first\n".repeat(200), replacement = "replacement literal [paste #9]\n".repeat(100);
  try {
    e.handleInput(`\x1b[200~${first}\x1b[201~`);
    keys(e, "\x1bu");
    e.handleInput(`\x1b[200~${replacement}\x1b[201~`);
    assert.equal([...readPastes(e).pastes.keys()][0], 1);
    undoRedoRestoresPut(e, "");
    assert.equal(e.getExpandedText(), replacement);
  } finally {
    e.dispose();
  }
});

test("replacement collapses safe payloads, clears old history, and marker-like payload text stays literal", () => {
  const e = editor();
  const payload = "literal [paste #1] [paste #2]\t\r\n".repeat(100);
  e.setText(payload + "\x1b\x9b\x00");
  assert.match(e.getText(), /^\[paste #/);
  assert.equal(e.getExpandedText(), payload);
  const restored = editor();
  restored.setText(e.getExpandedText());
  assert.match(restored.getText(), /^\[paste #/);
  assert.equal(restored.getExpandedText(), payload);
  e.handleInput("\x1b");
  keys(e, "0x");
  e.setText("replacement");
  keys(e, "u");
  assert.equal(e.getExpandedText(), "replacement");
});

test("native forward delete and visual objects cannot split collapsed markers", () => {
  const first = "first\n".repeat(100), second = "second\n".repeat(100);
  const e = editor();
  e.handleInput(`\x1b[200~${first}\x1b[201~`);
  e.handleInput(`\x1b[200~${second}\x1b[201~`);
  e.handleInput("\x1b[H");
  e.handleInput("\x1b[3~");
  assert.equal(e.getExpandedText(), second);
  e.handleInput("\x1b");
  keys(e, "u");
  assert.equal(e.getExpandedText(), first + second);
  keys(e, "0vi[x");
  assert.equal(e.getExpandedText(), second);
  keys(e, "u");
  assert.equal(e.getExpandedText(), first + second);
});

test("submission expands once, preserves literal marker-shaped payloads and uses core trimming", () => {
  const e = editor();
  const first = " first\n".repeat(100), second = "literal [paste #1]\n".repeat(100);
  e.handleInput(`\x1b[200~${first}\x1b[201~`);
  e.handleInput(`\x1b[200~${second}\x1b[201~`);
  let submitted = "";
  e.onSubmit = (text) => { submitted = text; };
  e.handleInput("\r");
  assert.equal(submitted, (first + second).trim());
  assert.equal(e.getExpandedText(), "");
});

test("native editing in normal and pending modes participates in vi undo and redo", () => {
  const payload = "synthetic\n".repeat(100);
  for (const pending of ["", "di", '"', "r", "v", "V"])
    for (const [position, input] of [["0", "\x1b[3~"], ["0", "\x17"]]) {
      const e = editor();
      e.setText(payload);
      keys(e, "\x1b" + position + pending);
      if (input === "\x17") e.handleInput("\x1b[F");
      e.handleInput(input);
      assert.equal(e.getExpandedText(), "", `${pending} native edit`);
      if (pending === "v" || pending === "V") e.handleInput("\x1b");
      e.handleInput("u");
      assert.equal(e.getExpandedText(), payload, `${pending} native undo`);
      e.handleInput("\x12");
      assert.equal(e.getExpandedText(), "");
    }
});

test("Kitty printables execute vi commands and encoded paste controls decode before filtering", () => {
  for (const input of ["\x1b[68;2u", "\x1b[100:68;2u"]) {
    const e = editor(); e.setText("alpha beta"); keys(e, "\x1b0");
    e.handleInput(input); assert.equal(e.getText(), "");
  }
  const e = editor(); e.setText("alpha\nbeta"); keys(e, "\x1bgg0");
  e.handleInput("\x1b[100u"); e.handleInput("\x1b[100u");
  assert.equal(e.getText(), "beta");
  e.setText("");
  e.handleInput("\x1b[200~one\x1b[106;5utwo\x1b[105;5uend\x1b[97;5u\x1b[201~");
  assert.equal(e.getExpandedText(), "one\ntwo\tend");
});

test("xterm modifyOtherKeys printables run vi commands exactly like legacy keys", () => {
  const encode = (input: string, modifier: number) =>
    [...input].map((c) => (/[^a-z0-9\x00-\x1f]/.test(c) ? `\x1b[27;${modifier};${c.codePointAt(0)}~` : c));
  for (const command of ["G", "2G", "ggdG", "D", "C!", "$x", "w^x", "A!", "I!", "O!", "P", "Vjd", "v$d", "ci(!",
    'ci"!', '"ayy"ap', "rX", "fXx", "dTXx", "2fDx", "ggVGd", "x\x12", "xu"]) {
    for (const modifier of [2, 66, 130, 194]) {
      const legacy = editor(), shifted = editor();
      for (const e of [legacy, shifted]) {
        e.setText('one (two) "three"\nfour\nfive');
        keys(e, "\x1bggwyiw");
      }
      keys(legacy, command);
      for (const key of encode(command, modifier)) shifted.handleInput(key);
      const label = `${JSON.stringify(command)} with modifier ${modifier}`;
      assert.equal(shifted.getExpandedText(), legacy.getExpandedText(), label);
      assert.deepEqual(shifted.getCursor(), legacy.getCursor(), label);
      assert.equal(shifted.render(40).at(-1), legacy.render(40).at(-1), label);
    }
  }
  for (const rejected of ["\x1b[27;6;71~", "\x1b[27;4;71~", "\x1b[27;10;71~", "\x1b[27;2;31~"]) {
    const e = editor(); e.setText("one\ntwo"); keys(e, "\x1bgg");
    e.handleInput(rejected);
    assert.equal(e.getExpandedText(), "one\ntwo", JSON.stringify(rejected));
    assert.deepEqual(e.getCursor(), { line: 0, col: 0 }, JSON.stringify(rejected));
  }
  const e = editor(); e.setText("keep"); keys(e, "\x1b0");
  e.handleInput("\x1b[200~\x1b[27;2;68~\x1b[201~");
  assert.equal(e.getExpandedText(), "[27;2;68~keep");
});

test("unsupported g commands consume their argument without editing", () => {
  for (const command of ["gD", "gC", "gx", "go", "gP", "gd", "gq"]) {
    const e = editor(); e.setText("alpha beta"); keys(e, "\x1b0" + command);
    assert.equal(e.getText(), "alpha beta", command);
    keys(e, "x"); assert.equal(e.getText(), "lpha beta", command + " is cancelled");
  }
});

test("confirming a slash completion submits the completed command", async () => {
  const e = editor();
  e.setAutocompleteProvider({
    async getSuggestions(lines, line, col) {
      const prefix = lines[line].slice(0, col);
      return prefix.startsWith("/") ? {prefix, items: [{value: "/btw", label: "/btw"}]} : null;
    },
    applyCompletion(lines, line, _col, item) {
      const next = [...lines]; next[line] = item.value + " ";
      return {lines: next, cursorLine: line, cursorCol: next[line].length};
    },
  });
  let sent = ""; e.onSubmit = text => { sent = text; };
  keys(e, "/bt");
  const deadline = Date.now() + 3000;
  while (!e.isShowingAutocomplete() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(e.isShowingAutocomplete(), true);
  e.handleInput("\r"); assert.equal(sent, "/btw");
});

const slashCommands = () => new CombinedAutocompleteProvider([{ name: "reload" }, { name: "resume" }], process.cwd());
async function popupShown(e: ViEditor): Promise<boolean> {
  const deadline = Date.now() + 3000;
  while (!e.isShowingAutocomplete() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  return e.isShowingAutocomplete();
}

test("one Escape closes slash completion and enters normal mode, so Enter submits the typed draft", async () => {
  for (const motion of ["", "0", "h", "b", "$"]) {
    const e = editor();
    e.setAutocompleteProvider(slashCommands());
    let sent: string | undefined; e.onSubmit = text => { sent = text; };
    let interrupts = 0; e.onEscape = () => { interrupts++; };
    keys(e, "/rel");
    assert.equal(await popupShown(e), true);
    e.handleInput("\x1b");
    assert.equal(e.isShowingAutocomplete(), false);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, motion);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(e.isShowingAutocomplete(), false, motion);
    e.handleInput("\r");
    assert.equal(sent, "/rel", motion);
    assert.equal(interrupts, 0);
  }
});

test("Escape cancels a debounced completion request before it can open", async () => {
  const e = editor();
  e.setAutocompleteProvider({
    async getSuggestions(lines, line, col) {
      const prefix = lines[line].slice(0, col).match(/@\S*$/)?.[0];
      return prefix ? { prefix, items: [{ value: "@folder/", label: "folder/" }] } : null;
    },
    applyCompletion(lines, line, col, item, prefix) {
      const next = [...lines], start = col - prefix.length;
      next[line] = next[line].slice(0, start) + item.value + next[line].slice(col);
      return { lines: next, cursorLine: line, cursorCol: start + item.value.length };
    },
  });
  let sent = ""; e.onSubmit = text => { sent = text; };
  keys(e, "see @fo\x1b");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(e.isShowingAutocomplete(), false);
  e.handleInput("\r");
  assert.equal(sent, "see @fo");
});

test("vi motions close a normal-mode completion; Escape closes it like stock, then interrupts", async () => {
  const e = editor();
  e.setAutocompleteProvider(slashCommands());
  let interrupts = 0; e.onEscape = () => { interrupts++; };
  keys(e, "/rel");
  await popupShown(e);
  e.handleInput("\x1b");
  e.handleInput("\t");
  assert.equal(await popupShown(e), true);
  e.handleInput("\x1b");
  assert.equal(e.isShowingAutocomplete(), false);
  assert.equal(interrupts, 0);
  e.handleInput("\t");
  assert.equal(await popupShown(e), true);
  keys(e, "0");
  assert.equal(e.isShowingAutocomplete(), false);
  e.handleInput("\x1b");
  assert.equal(interrupts, 1);
  assert.equal(e.getText(), "/rel");
});

for (const [command, before, after, expanded] of [
  ["ggp", "a\nb", "a\nMARKER\nb", "a\nPAYLOAD\nb"],
  ["GP", "a\nb", "a\nMARKER\nb", "a\nPAYLOAD\nb"],
  ["Gp", "a\nb", "a\nb\nMARKER", "a\nb\nPAYLOAD"],
  ["ggP", "a\nb", "MARKER\na\nb", "PAYLOAD\na\nb"],
]) test(`linewise collapsed put keeps its boundary: ${command}`, () => {
  const e = editor(), payload = "payload\n".repeat(30);
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  keys(e, '\x1b0yy');
  e.setText(before);
  keys(e, command);
  assert.equal(e.getText().replace(/\[paste #[^\]]+\]/g, "MARKER"), after);
  assert.equal(e.getExpandedText(), expanded.replace("PAYLOAD", payload.slice(0, -1)));
  assert.deepEqual(e.getCursor(), { line: command === "Gp" ? 2 : command === "ggP" ? 0 : 1, col: 0 });
  undoRedoRestoresPut(e, before);
  keys(e, "dd");
  assert.equal(e.getExpandedText(), before);
});

test("linewise P separates two collapsed payloads", () => {
  const e = editor(), payload = "payload\n".repeat(30);
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  keys(e, '\x1b0yyP');
  assert.match(e.getText(), /^\[paste #[^\]]+\]\n\[paste #[^\]]+\]$/);
  assert.equal(e.getExpandedText(), payload + payload);
  keys(e, "dd"); assert.equal(e.getExpandedText(), payload);
});

for (const [command, after, expanded] of [
  ["ggVp", "MARKER\nb", "PAYLOAD\nb"],
  ["gglvp", "a\nMARKER\nz\nb", "a\nPAYLOAD\nz\nb"],
]) test(`visual collapsed put keeps its boundaries: ${command}`, () => {
  const e = editor(), payload = "payload\n".repeat(30), before = "axz\nb";
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  keys(e, '\x1b0yy'); e.setText(before);
  keys(e, command);
  assert.equal(e.getText().replace(/\[paste #[^\]]+\]/g, "MARKER"), after);
  assert.equal(e.getExpandedText(), expanded.replace("PAYLOAD", payload.slice(0, -1)));
  assert.deepEqual(e.getCursor(), { line: command === "ggVp" ? 0 : 1, col: 0 });
  undoRedoRestoresPut(e, before);
  keys(e, "dd"); assert.equal(e.getText(), command === "ggVp" ? "b" : "a\nz\nb");
});

for (const visual of ["v", "V"]) {
  test(`history returns ${visual} to normal on redo`, () => {
    const e = editor(); e.setText("abc\ndef"); keys(e, "\x1b0xu");
    keys(e, "gg" + visual + "G\x12");
    assert.equal(e.getText(), "abc\nef");
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, "d"); assert.equal(e.getText(), "abc\nef", "d waits for a motion");
    keys(e, "d"); assert.equal(e.getText(), "abc");
  });
  test(`u lowercases a ${visual} selection instead of undoing and returns to normal`, () => {
    const e = editor(); e.setText("ABC\nDEF"); keys(e, "\x1bgg0x");
    keys(e, "gg" + visual + "Gu");
    const lowered = visual === "v" ? "bc\ndEF" : "bc\ndef";
    assert.equal(e.getText(), lowered);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, "d"); assert.equal(e.getText(), lowered, "d waits for a motion");
    keys(e, "u"); assert.equal(e.getText(), "BC\nDEF");
  });
  for (const history of ["\x12"]) test(`empty history cancels ${visual} selection for ${JSON.stringify(history)}`, () => {
    const e = editor(); e.setText("abc"); keys(e, "\x1b0" + visual + "l" + history);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, "d"); assert.equal(e.getText(), "abc");
  });
}

test("undo cancels pending operators and counts", () => {
  for (const pending of ["2d", "di", '"a']) {
    const e = editor(); e.setText("one two three"); keys(e, "\x1b0x" + pending + "u");
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, "w"); assert.equal(e.getText(), "one two three");
    assert.deepEqual(e.getCursor(), { line: 0, col: 4 });
  }
});

for (const change of ["C", "cc"]) {
  for (const before of ["", "a\n", "a\n\nb"]) test(`${change} inserts on an empty line in ${JSON.stringify(before)}`, () => {
    const e = editor(); e.setText(before); keys(e, "\x1b" + (before === "a\n\nb" ? "2G" : "G"));
    const cursor = e.getCursor();
    keys(e, change);
    assert.ok(e.render(40).at(-1)!.endsWith(" INSERT "));
    assert.deepEqual(e.getCursor(), cursor);
    keys(e, "X\x1b");
    assert.equal(e.getText(), before === "a\n\nb" ? "a\nX\nb" : before + "X");
    keys(e, "u"); assert.equal(e.getText(), before);
    keys(e, "\x12"); assert.ok(e.getText().includes("X"));
  });
  test(`empty ${change} preserves registers and adds no undo entry`, () => {
    const e = editor(); e.setText("a\nx"); keys(e, "\x1bGxggyyG" + change + "\x1b");
    keys(e, "u"); assert.equal(e.getText(), "a\nx");
    keys(e, "p"); assert.equal(e.getText(), "a\nx\na");
  });
}

for (const [position, motion] of [["G", "j"], ["gg", "k"]]) {
  for (const op of ["d", "c", "y"]) test(`failed ${op}${motion} preserves draft, cursor and register`, () => {
    const e = editor(); e.setText("a\nb\nc"); keys(e, "\x1b2Gyy" + position);
    const cursor = e.getCursor(); keys(e, op + motion);
    assert.equal(e.getText(), "a\nb\nc");
    assert.deepEqual(e.getCursor(), cursor);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    keys(e, "p");
    assert.equal(e.getText(), position === "G" ? "a\nb\nc\nb" : "a\nb\nb\nc");
  });
}

test("failed vertical deletion adds no history and compares lines rather than columns", () => {
  const e = editor(); e.setText("aaaa\nbbb"); keys(e, "\x1bgg$j");
  e.handleInput("\x1b[D");
  const cursor = e.getCursor(); keys(e, "dj");
  assert.equal(e.getText(), "aaaa\nbbb");
  assert.deepEqual(e.getCursor(), cursor);
  keys(e, "xdj"); assert.equal(e.getText(), "aaaa\nbb");
  keys(e, "u"); assert.equal(e.getText(), "aaaa\nbbb");
});

test("vertical operator rejection preserves valid line and counted motions", () => {
  for (const [command, expected] of [["GdG", "a\nb"], ["ggdgg", "b\nc"], ["gg99dj", ""], ["G99dk", ""]]) {
    const e = editor(); e.setText("a\nb\nc"); keys(e, "\x1b" + command);
    assert.equal(e.getText(), expected, command);
  }
  for (const command of ["dj", "dk", "cj", "ck"]) {
    const e = editor(); e.setText("x"); keys(e, "\x1b" + command);
    assert.equal(e.getText(), "x", command);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), command);
  }
});

test("word motions give every ASCII character the unicode rules' class", () => {
  const word = /[\p{L}\p{N}\p{M}_]/u;
  for (let code = 33; code < 127; code++) {
    const c = String.fromCharCode(code);
    const e = editor();
    e.setText(`a${c}a b`);
    keys(e, "\x1b0w");
    assert.equal(e.getCursor().col, word.test(c) ? 4 : 1, `w over ${JSON.stringify(c)}`);
  }
  const e = editor();
  e.setText("one_two three-four");
  keys(e, "\x1b0w");
  assert.equal(e.getCursor().col, 8, "underscore keeps a word together");
  keys(e, "w");
  assert.equal(e.getCursor().col, 13, "a hyphen is its own punctuation word");
});

test("cursor placement stays exact across a long multi-line draft", () => {
  const e = editor();
  const draft = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(i)}`).join("\n");
  e.insertTextAtCursor(draft);
  keys(e, "\x1bgg");
  assert.deepEqual(e.getCursor(), { line: 0, col: 0 });
  keys(e, "G");
  assert.deepEqual(e.getCursor(), { line: 39, col: 0 });
  keys(e, "$");
  assert.deepEqual(e.getCursor(), { line: 39, col: "line 39 ".length + 38 });
  keys(e, "20G");
  assert.deepEqual(e.getCursor(), { line: 19, col: 0 });
  keys(e, "$hh");
  assert.deepEqual(e.getCursor(), { line: 19, col: "line 19 ".length + 16 });
  assert.equal(e.getText(), draft, "motions never rewrite the draft");
});

test("gg, ^ and I land on the first non-blank of an indented line", () => {
  const e = editor();
  e.setText("    alpha\n\t beta\n\n   gamma");
  keys(e, "\x1bgg");
  assert.deepEqual(e.getCursor(), { line: 0, col: 4 });
  keys(e, "3G^");
  assert.deepEqual(e.getCursor(), { line: 2, col: 0 }, "a blank line has no non-blank");
  keys(e, "4G$^");
  assert.deepEqual(e.getCursor(), { line: 3, col: 3 });
  keys(e, "2G$I");
  assert.deepEqual(e.getCursor(), { line: 1, col: 2 }, "a tab counts as one blank");
});

test("visual highlighting wraps each selected character on its own", () => {
  const e = editor();
  e.setText("abcdef");
  keys(e, "\x1b0vll");
  const painted = e.render(40).join("\n");
  assert.ok(painted.includes("\x1b[7ma\x1b[0m\x1b[7mb\x1b[0m\x1b[7mc\x1b[0m"));
  assert.ok(!painted.includes("\x1b[7mabc\x1b[0m"));
  e.setText("héllo wörld");
  keys(e, "\x1b0vl");
  assert.ok(e.render(40).join("\n").includes("\x1b[7mh\x1b[0m\x1b[7mé\x1b[0m"));
});

test("visual rows reproduce the draft in order at every width", () => {
  for (const draft of ["abcdefghij", "ab\ncdef\n\nghi", "x".repeat(37) + "\nyz"]) {
    for (const width of [5, 8, 13, 40]) {
      const e = editor();
      e.insertTextAtCursor(draft);
      e.focused = false;
      keys(e, "\x1bggv");
      const rows = e
        .render(width)
        .slice(1, -1)
        .map((row) => row.replace(/\x1b\[[0-9;]*m/g, "").trim());
      const where = `${JSON.stringify(draft)} @ ${width}`;
      for (const row of rows) assert.ok(visibleWidth(row) <= width, where);
      assert.ok(draft.replace(/\n/g, "").startsWith(rows.join("")), where);
      assert.ok(rows.join("").length > 0, where);
    }
  }
});

test("paste markers stay atomic for operators and backspace", () => {
  const e = editor();
  e.handleInput("\x1b[200~" + "payload\n".repeat(12) + "\x1b[201~");
  const marker = e.getText();
  assert.match(marker, /^\[paste #\d+ \+\d+ lines\]$/);
  e.handleInput("\x1b");
  keys(e, "0lx");
  assert.equal(e.getText(), "", "x inside a marker removes the whole marker");
  keys(e, "u");
  assert.equal(e.getText(), marker);
  keys(e, "A");
  e.handleInput("\x7f");
  assert.equal(e.getText(), "", "backspace at the marker end removes the whole marker");
});

test("deleting the last character leaves the cursor on the new last character", () => {
  const e = editor(); e.setText("abc"); keys(e, "\x1b$xx");
  assert.equal(e.getText(), "a");
});
test("D leaves the cursor on the last remaining character", () => {
  const e = editor(); e.setText("hello world"); keys(e, "\x1b0wDx");
  assert.equal(e.getText(), "hello");
});
test("e stops on the last character of the buffer", () => {
  const e = editor(); e.setText("ab"); keys(e, "\x1b0eex");
  assert.equal(e.getText(), "a");
});
test("xp swaps two characters", () => {
  const e = editor(); e.setText("abc"); keys(e, "\x1b0xp");
  assert.equal(e.getText(), "bac");
});
test("o opens a line below and O above", () => {
  const e = editor(); e.setText("one\ntwo"); keys(e, "\x1bggoX\x1bGOY\x1b");
  assert.equal(e.getText(), "one\nX\nY\ntwo");
});
test("undo after O removes the opened line with its typed text", () => {
  const e = editor(); e.setText("one\ntwo"); keys(e, "\x1bGOX\x1bu");
  assert.equal(e.getText(), "one\ntwo");
});
test("da( removes the parentheses with their contents", () => {
  const e = editor(); e.setText("say (hello world) now"); keys(e, "\x1b0wlda(");
  assert.equal(e.getText(), "say  now");
});
test("daw removes the word and its trailing space", () => {
  const e = editor(); e.setText("say hello now"); keys(e, "\x1b0wdaw");
  assert.equal(e.getText(), "say now");
});
test("diW deletes a hyphenated word as one WORD", () => {
  const e = editor(); e.setText("a foo-bar b"); keys(e, "\x1b0wwdiW");
  assert.equal(e.getText(), "a  b");
});
test("de deletes through the end of the word inclusively", () => {
  const e = editor(); e.setText("hello world"); keys(e, "\x1b0de");
  assert.equal(e.getText(), " world");
});
test("db deletes back to the start of the word", () => {
  const e = editor(); e.setText("hello world"); keys(e, "\x1b$db");
  assert.equal(e.getText(), "hello d");
});
test("D yanks the deleted tail for a later put", () => {
  const e = editor(); e.setText("hello world"); keys(e, "\x1b0wD0p");
  assert.equal(e.getText(), "hworldello ");
});
test("3x deletes three characters", () => {
  const e = editor(); e.setText("abcdef"); keys(e, "\x1b03x");
  assert.equal(e.getText(), "def");
});
test("yy2p puts the line twice", () => {
  const e = editor(); e.setText("a\nb"); keys(e, "\x1bggyy2p");
  assert.equal(e.getText(), "a\na\na\nb");
});

test("counted puts separate copies of the final unterminated line", () => {
  const e = editor();
  e.setText("a\nb");
  keys(e, "\x1bGyy2p");
  assert.equal(e.getExpandedText(), "a\nb\nb\nb");
  undoRedoRestoresPut(e, "a\nb");
  e.dispose();
});

for (const [source, yank, target, command, expected] of [
  ["ab", "yy", "ab", "3P", "ab\nab\nab\nab"],
  ["ab\n", "ggyy", "ab", "3P", "ab\nab\nab\nab"],
  ["b", "yy", "x\ny", "G2p", "x\ny\nb\nb"],
  ["b\n", "ggyy", "x\ny", "G2p", "x\ny\nb\nb"],
  ["a\nb", "gg2yy", "x\ny", "G2p", "x\ny\na\nb\na\nb"],
  ["a\nb\n", "gg2yy", "x\ny", "G2p", "x\ny\na\nb\na\nb"],
  ["a\nb", "gg2yy", "x\ny", "gg2P", "a\nb\na\nb\nx\ny"],
  ["a\nb\n", "gg2yy", "x\ny", "gg2P", "a\nb\na\nb\nx\ny"],
]) test(`counted linewise ${command} preserves block boundaries from ${JSON.stringify(source)}`, () => {
  const e = editor();
  e.setText(source);
  keys(e, "\x1b" + yank);
  e.setText(target);
  keys(e, command);
  assert.equal(e.getExpandedText(), expected);
  undoRedoRestoresPut(e, target);
  e.dispose();
});

for (const [source, yank, target, selection, expected] of [
  ["ab", "yy", "xyz", "gglv2", "x\nab\nab\nz"],
  ["ab\n", "ggyy", "xyz", "gglv2", "x\nab\nab\nz"],
  ["a\nb", "gg2yy", "xyz", "gglv2", "x\na\nb\na\nb\nz"],
  ["ab", "yy", "x\ny", "GV2", "x\nab\nab"],
  ["a\nb", "gg2yy", "x\ny", "ggV2", "a\nb\na\nb\ny"],
  ["a\nb\n", "gg2yy", "x\ny", "ggV2", "a\nb\na\nb\ny"],
  ["ab", "yy", "xyz", "G$v", "xy\nab"],
  ["ab", "yy", "x\ny", "GV", "x\nab"],
]) for (const put of ["p", "P"]) test(`visual linewise ${selection}${put} preserves boundaries from ${JSON.stringify(source)}`, () => {
  const e = editor();
  e.setText(source);
  keys(e, "\x1b" + yank);
  e.setText(target);
  keys(e, selection + put);
  assert.equal(e.getExpandedText(), expected);
  undoRedoRestoresPut(e, target);
  e.dispose();
});

test("counted characterwise puts keep adjacent copies", () => {
  const e = editor();
  e.setText("ab");
  keys(e, "\x1b0yl3P");
  assert.equal(e.getExpandedText(), "aaaab");
  e.dispose();
});

test("counted empty linewise puts preserve the existing boundary", () => {
  const e = editor();
  e.setText("ab");
  keys(e, "\x1byy");
  e.setText("");
  keys(e, "Vp2p");
  assert.equal(e.getExpandedText(), "ab\n");
  e.dispose();
});

for (const put of ["p", "P"]) test(`counted linewise ${put} includes separators and boundaries in the draft limit`, () => {
  const e = editor(), limit = 1024 * 1024;
  e.setText("x");
  keys(e, "\x1byy");
  const oversized = "z".repeat(limit - 3);
  e.setText(oversized);
  keys(e, "G2" + put);
  assert.equal(e.getExpandedText(), oversized);
  const fits = "z".repeat(limit - 4);
  e.setText(fits);
  const visible = e.getText();
  keys(e, "G2" + put);
  assert.equal(e.getExpandedText(), put === "p" ? fits + "\nx\nx" : "x\nx\n" + fits);
  assert.equal(e.getExpandedText().length, limit);
  undoRedoRestoresPut(e, visible);
  e.dispose();
});

for (const put of ["p", "P"]) test(`visual counted linewise ${put} rejects separator overflow without losing the register`, () => {
  const e = editor(), limit = 1024 * 1024;
  const source = "z".repeat(limit / 2);
  e.setText(source);
  keys(e, "\x1byy");
  e.setText("x");
  keys(e, "ggV2" + put);
  assert.equal(e.getExpandedText(), "x");
  assert.ok(e.render(40).at(-1)!.endsWith(" LINE "));
  keys(e, put);
  assert.equal(e.getExpandedText(), source);
  undoRedoRestoresPut(e, "x");
  e.dispose();
});

for (const put of ["p", "P"]) test(`visual counted linewise ${put} accepts an exactly full expanded draft`, () => {
  const e = editor(), source = "z".repeat(1024 * 1024 / 2 - 1);
  e.setText(source);
  keys(e, "\x1byy");
  e.setText("\nx");
  keys(e, "GV2" + put);
  assert.equal(e.getExpandedText(), "\n" + source + "\n" + source);
  assert.equal(e.getExpandedText().length, 1024 * 1024);
  undoRedoRestoresPut(e, "\nx");
  e.dispose();
});

test("rejected visual counted put preserves collapsed text, redo and the register", () => {
  const e = editor(), prefix = "z".repeat(1024 * 1024 - 8);
  e.setText("ab");
  keys(e, "\x1byy");
  e.setText(prefix);
  keys(e, "Axyz\x1bA!\x1bu");
  const before = prefix + "xyz";
  assert.equal(e.getExpandedText(), before);
  keys(e, "G$hv2p");
  assert.equal(e.getExpandedText(), before);
  assert.ok(e.render(40).at(-1)!.endsWith(" VISUAL "));
  keys(e, "\x12");
  assert.equal(e.getExpandedText(), before + "!");
  e.setText("q");
  keys(e, "ggP");
  assert.equal(e.getExpandedText(), "ab\nq");
  e.dispose();
});

test("submission replacement before a stalled opener preserves its later completion", () => {
  const e = editor();
  e.setText("draft");
  let submitted = "";
  e.onSubmit = text => { submitted = text; e.setText("replacement"); };
  e.handleInput("\r\x1b[20");
  assert.equal(submitted, "draft");
  assert.equal(e.getExpandedText(), "replacement");
  e.handleInput("0~payload\x1b[201~");
  assert.equal(e.getExpandedText(), "replacementpayload");
  e.dispose();
});

test("every closer split retains one vi paste undo transaction", () => {
  const end = "\x1b[201~";
  for (let offset = 0; offset <= end.length; offset++) {
    const e = editor();
    e.setText("draft");
    e.handleInput("\x1b"); keys(e, "0");
    e.handleInput("\x1b[200~payload" + end.slice(0, offset));
    e.handleInput(end.slice(offset));
    assert.equal(e.getExpandedText(), "payloaddraft");
    keys(e, "u");
    assert.equal(e.getExpandedText(), "draft");
    e.dispose();
  }
});

test("draft replacement clears a held opener and discards an active paste through its closer", () => {
  const e = editor();
  e.handleInput("\x1b[20");
  e.setText("replacement");
  e.handleInput("!");
  assert.equal(e.getExpandedText(), "replacement!");
  e.handleInput("\x1b[200~unfinished");
  e.setText("new draft");
  e.handleInput("\x13");
  e.handleInput("\x1b[201~!");
  assert.equal(e.getExpandedText(), "new draft!");
  e.dispose();
});

test("warm visual frames do not segment the whole draft", () => {
  const e = editor();
  e.insertTextAtCursor("界👩‍👩‍👦 abc\n".repeat(100));
  keys(e, "\x1bggv");
  e.render(40);
  const segment = Intl.Segmenter.prototype.segment;
  const inputs: string[] = [];
  Intl.Segmenter.prototype.segment = function (input: string) {
    inputs.push(input);
    return segment.call(this, input);
  };
  try {
    const draft = e.getText();
    for (const key of ["", "\x1b[C", "\x1b[D", "\x1b[B", "\x1b[A"]) {
      if (key) e.handleInput(key);
      inputs.length = 0;
      e.render(40);
      assert.equal(e.getText(), draft);
      assert.ok(inputs.every(input => input.length < 100), `warm frame after ${JSON.stringify(key)} only segments labels`);
    }
  } finally {
    Intl.Segmenter.prototype.segment = segment;
    e.dispose();
  }
});

test("cached rendering equals fresh rendering after randomized draft edits and selection changes", () => {
  let seed = 0x70b71;
  const random = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const atoms = ["a", " b ", "\t", "\r", "\r\n", "\n", "界", "e\u0301", "👩‍👩‍👦", "🇺🇸", "\u0600a", "\u0301", "[paste #9]", "\x01", "\x9b"];
  for (let trial = 0; trial < 120; trial++) {
    const draft = Array.from({ length: 4 + random(4) }, () => atoms[random(atoms.length)]).join("");
    const edits = ["\x1bggvll", "\x1b0x", "u", "\x12", "i界\x1b", "A\t!\x1b", "u"];
    const make = () => {
      const e = editor();
      e.focused = !!(trial % 2);
      e.setPaddingX(trial % 3);
      restoreRawDraft(e, draft, { pastes: new Map([[9, "payload\n".repeat(12)]]), counter: 9 });
      return e;
    };
    const warm = make();
    for (let step = 0; step < edits.length; step++) {
      keys(warm, edits[step]);
      warm.render(40 + random(40));
    }
    const cold = make();
    for (const edit of edits) keys(cold, edit);
    assert.deepEqual(warm.render(80), cold.render(80), `normal projection trial ${trial}`);
    const selection = trial % 2 ? "\x1bggv" : "\x1bggV";
    keys(warm, selection); keys(cold, selection);
    for (const motion of ["", "lll", "w", "j", "G", "k", "gg", "$"]) {
      keys(warm, motion); keys(cold, motion);
      for (const width of [40, 60, 80, 40]) {
        const expected = cold.render(width);
        assert.deepEqual(warm.render(width), expected, `trial ${trial}, motion ${motion}, width ${width}`);
        assert.deepEqual(warm.render(width), expected, `warm trial ${trial}`);
      }
    }
    warm.dispose(); cold.dispose();
  }
});

test("visual wrapping preserves oversized graphemes and projected combining boundaries", () => {
  const e = editor(); e.focused = true;
  e.insertTextAtCursor("界a"); keys(e, "\x1bggv");
  assert.deepEqual(e.render(2).slice(1, -1), ["", CURSOR_MARKER + "\x1b[7m界\x1b[0m", "a"]);
  e.setText("a\t́b"); keys(e, "0llv");
  assert.deepEqual(e.render(20).slice(1, -1), ["a    ́b"]);
  e.dispose();
});

test("visual end-of-buffer wrapping includes its cursor row in the viewport", () => {
  const e = editor(); e.focused = true;
  e.insertTextAtCursor("abcdefghijklmnopqr"); keys(e, "\x1bggv");
  placeCursor(e, 18);
  const atEnd = e.render(3);
  assert.equal(atEnd[0], "...");
  assert.equal(atEnd.at(-2), CURSOR_MARKER);
  placeCursor(e, 17);
  const beforeEnd = e.render(3);
  assert.equal(beforeEnd[0], "───");
  assert.equal(beforeEnd.at(-2), "\x1b[7mq\x1b[0m" + CURSOR_MARKER + "\x1b[7mr\x1b[0m");
  e.dispose();
});

test("same-width visual renders invalidate cached rows after edits and replacements", () => {
  const cases = [
    { draft: "abc\ndef", before: "\x1bggv", after: "\x1bggddv" },
    { draft: "abcdefghijklmnop", before: "\x1bggv$", after: "\x1b0iXYZ\x1bv" },
    { draft: "界👩‍👩‍👦ab\n".repeat(8), before: "\x1bggVG", after: "\x1bggddv" },
    { draft: "a\t́b\r\n界abcdef\nlast", before: "\x1bggVG", after: "\x1bgg0iXX\x1bv" },
  ];
  for (const { draft, before, after } of cases) {
    for (const width of [2, 3, 5, 9, 20]) {
      for (const rows of [6, 12]) {
        const make = () => {
          const e = editor(); e.focused = true;
          (e as unknown as { tui: { terminal: { rows: number } } }).tui.terminal.rows = rows;
          e.insertTextAtCursor(draft); keys(e, before);
          return e;
        };
        const warm = make(); warm.render(width);
        const cold = make();
        keys(warm, after); keys(cold, after);
        const expected = cold.render(width);
        assert.deepEqual(warm.render(width), expected, `${JSON.stringify(draft)} @ ${width}, rows ${rows}`);
        assert.deepEqual(warm.render(width), expected, "repeated edited frame");
        warm.setText("new\t界\nreplacement"); cold.setText("new\t界\nreplacement");
        keys(warm, "ggv$"); keys(cold, "ggv$");
        assert.deepEqual(warm.render(width), cold.render(width), "public replacement invalidates rows");
        warm.dispose(); cold.dispose();
      }
    }
  }
  const e = editor(); e.insertTextAtCursor("abc\ndef"); keys(e, "\x1bggv"); e.render(20);
  keys(e, "\x1bggddv");
  assert.deepEqual(e.render(20).slice(1, -1), ["\x1b[7md\x1b[0mef"]);
  e.dispose();
});

test("f, F, t and T move to the counted character on the current line", () => {
  for (const [draft, input, expected] of [
    ["foo(bar) baz", "0fbx", "foo(ar) baz"],
    ["foo(bar) baz", "$Fbx", "foo(bar) az"],
    ["a.b.c", "02f.x", "a.bc"],
    ["a.b.c", "0t.x", ".b.c"],
    ["a.b.c", "$T.x", "a.b."],
    ["ab\ncd", "0fcx", "b\ncd"],
    ["a😀b😀c", "02f😀x", "a😀bc"],
    ["ae\u0301e", "0fex", "ae"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${input}`);
    e.dispose();
  }
});
test("f and t are inclusive and F and T exclusive for operators, and extend visual selections", () => {
  for (const [draft, input, expected] of [
    ["axbxc", "dtx", "xbxc"],
    ["a(b)c", "dt)", ")c"],
    ["abc", "dfc", ""],
    ["abc", "cfcZ\x1b", "Z"],
    ["foo(bar) baz", "$dFb", "foo(bar) z"],
    ["ab-cd", "yf-P", "ab-ab-cd"],
    ["a.b.c.d", "d2f.", "c.d"],
    ["a.b.c.d.e", "2d2f.", "e"],
    ["a.b.c.d", "2d2f.", "a.b.c.d"],
    ["abc", "dfzx", "bc"],
    ["abc", '"adfz"ap', "abc"],
    ["a(b)c", "vf)d", "c"],
    ["abc", "lvFad", "c"],
    ["abc", "vtcd", "c"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    e.dispose();
  }
});
test("find arguments are whole graphemes from one event, decoded printables, and never marker text", () => {
  for (const [argument, expected] of [["e\u0301", "e\u0301b"], ["\x1b[128512u", "😀e\u0301b"], ["\x1b[27;1;98~", "b"]]) {
    const e = editor(); e.setText("a😀e\u0301b"); keys(e, "\x1b0");
    e.handleInput("d"); e.handleInput("t"); e.handleInput(argument);
    assert.equal(e.getText(), expected, JSON.stringify(argument));
    e.dispose();
  }
  const payload = "payload [x] p\n".repeat(20);
  const e = editor();
  e.handleInput("[ ");
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  const marker = e.getText().slice(2);
  e.handleInput(" p]");
  keys(e, "\x1b0fpx");
  assert.equal(e.getText(), "[ " + marker + " ]", "f skips the marker's own letters");
  keys(e, "$F[x");
  assert.equal(e.getText(), " " + marker + " ]", "F[ skips the marker opener");
  assert.equal(e.getExpandedText(), " " + payload + " ]");
  e.dispose();
});
test("; repeats and , reverses the last find, with counts, operators and repeated t skipping its match", () => {
  for (const [draft, input, expected] of [
    ["a-b-c-d", "f-;x", "a-bc-d"],
    ["a-b-c-d", "f-;,x", "ab-c-d"],
    ["a-b-c-d", "f-2;x", "a-b-cd"],
    ["a.b.c", "t.;x", "a..c"],
    ["a.b.c", "$T.;x", "a..c"],
    ["a.b.c", "lt.;x", "a..c"],
    ["a.b.c", "t.2;x", "a..c"],
    ["a.b.c.d", "f.d;", "ac.d"],
    ["a.b.c.d", "$F.d;", "a.b.d"],
    ["a.b.c.d", "$F.d,", "a.b.c.d"],
    ["a.b.c.d", "f.v;d", "ac.d"],
    ["a-b-c", "f-fz;x", "ab-c"],
    ["abc", ";x", "bc"],
    ["abc", ",x", "bc"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    e.dispose();
  }
});
test("r replaces counted graphemes in one undo step and leaves registers alone", () => {
  for (const [draft, input, expected, col] of [
    ["a-b-c", "3rx", "xxx-c", 2],
    ["ab", "2rx", "xx", 1],
    ["abc", "5rxx", "bc", 0],
    ["", "rx", "", 0],
    ["a😀b", "lrx", "axb", 1],
    ["abc\ndef", "$rx", "abx\ndef", 2],
    ["abc\ndef", "$2rxx", "ab\ndef", 1],
    ["alpha beta", "yiw$rxP", "alpha betalphax", 9],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    assert.equal(e.getCursor().col, col, `${draft} ${JSON.stringify(input)} cursor`);
    e.dispose();
  }
  const e = editor(); e.setText("abc"); keys(e, "\x1b03rx");
  keys(e, "u"); assert.equal(e.getText(), "abc");
  e.handleInput("\x12"); assert.equal(e.getText(), "xxx");
  e.dispose();
});
test("r takes a whole grapheme or decoded printable from one event and replaces a marker as one atom", () => {
  for (const [argument, expected] of [["😀", "😀bc"], ["e\u0301", "e\u0301bc"], ["\x1b[128512u", "😀bc"], ["\x1b[27;2;68~", "Dbc"]]) {
    const e = editor(); e.setText("abc"); keys(e, "\x1b0r");
    e.handleInput(argument);
    assert.equal(e.getText(), expected, JSON.stringify(argument));
    e.dispose();
  }
  const payload = "payload\n".repeat(20);
  const e = editor();
  e.handleInput(`\x1b[200~${payload}\x1b[201~`);
  e.handleInput("z");
  keys(e, "\x1b0rx");
  assert.equal(e.getText(), "xz");
  keys(e, "u");
  assert.equal(e.getExpandedText(), payload + "z");
  e.handleInput("\x12");
  assert.equal(e.getExpandedText(), "xz");
  e.dispose();
});
test("r refuses a replacement that would exceed the draft limit", () => {
  const e = editor(); e.setText("abc"); keys(e, "\x1b0r");
  e.handleInput("a" + "\u0301".repeat(1024 * 1024));
  assert.equal(e.getText(), "abc");
  e.dispose();
});
test("W, B and E move by blank-separated WORDs, and cW changes only to the WORD end", () => {
  for (const [draft, input, expected] of [
    ["a.b c.d", "Wx", "a.b .d"],
    ["a.b c.d", "$Bx", "a.b .d"],
    ["a.b c.d", "Ex", "a. c.d"],
    ["a.b c.d", "dW", "c.d"],
    ["a.b c.d", "cWX\x1b", "X c.d"],
    ["abc   def", "lllcWX\x1b", "abcXdef"],
    ["a b\nc", "$Wx", "a b\n"],
    ["ab\ncd", "jBx", "b\ncd"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    e.dispose();
  }
});
test("word motions stop on empty lines and operators stop the last word at the end of its line", () => {
  for (const [draft, input, expected, cursor] of [
    ["one\ntwo", "dw", "\ntwo", [0, 0]],
    ["one\ntwo", "dW", "\ntwo", [0, 0]],
    ["one\ntwo", "ywP", "oneone\ntwo", [0, 0]],
    ["one two\nx", "wdw", "one \nx", [0, 3]],
    ["one\n\ntwo", "w", "one\n\ntwo", [1, 0]],
    ["one\n\ntwo", "ww", "one\n\ntwo", [2, 0]],
    ["a b\n\nc", "$W", "a b\n\nc", [1, 0]],
    ["one\n\ntwo", "jdw", "one\ntwo", [1, 0]],
    ["one\n\ntwo", "d2w", "two", [0, 0]],
    ["one two\nthree", "d2w", "\nthree", [0, 0]],
    ["a\nb", "$dw", "\nb", [0, 0]],
    ["ab  \ncd", "ldw", "a\ncd", [0, 0]],
    ["ab  \ncd", "lllldw", "ab \ncd", [0, 2]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${draft} ${JSON.stringify(input)} cursor`);
    e.dispose();
  }
});
test("ge and gE move back to the previous word end, stop on empty lines and are inclusive", () => {
  for (const [draft, input, expected, cursor] of [
    ["abc def", "$gex", "ab def", [0, 2]],
    ["a.b c.d", "$gEx", "a. c.d", [0, 2]],
    ["a b c", "$2gex", " b c", [0, 0]],
    ["abc\n\ndef", "Gge", "abc\n\ndef", [1, 0]],
    ["ab\ncd", "jgex", "a\ncd", [0, 0]],
    ["abc def", "$dge", "ab", [0, 1]],
    ["ab cd", "gex", "b cd", [0, 0]],
    ["one two three four", "2yl$gex", "one two thre four", [0, 12]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${draft} ${JSON.stringify(input)} cursor`);
    e.dispose();
  }
});
test("X, s, S and Y act like dh, cl, cc and y$, and counted $ reaches later line ends", () => {
  for (const [draft, input, expected, cursor] of [
    ["abc", "$3X", "c", [0, 0]],
    ["abc", "X", "abc", [0, 0]],
    ["x\ny", "jX", "x\ny", [1, 0]],
    ["abcd", "2sZ\x1b$p", "Zcdab", [0, 3]],
    ["", "sZ\x1b", "Z", [0, 0]],
    ["abc", "sZ\x1bu", "abc", [0, 0]],
    ["abc\ndef", "SZ\x1b", "Z\ndef", [0, 0]],
    ["abc\ndef\nghi", "j2SZ\x1b", "abc\nZ", [1, 0]],
    ["abc def", "wYP", "abc defdef", [0, 4]],
    ["abc\ndef\nghi", "2Yjjp", "abc\ndef\ngabc\ndefhi", [2, 1]],
    ["abc\ndef", "9YG$p", "abc\ndefabc\ndef", [1, 3]],
    ["abc\ndef\nghi", "l2D", "a\nghi", [0, 0]],
    ["abc\ndef\nghi", "l2CX\x1b", "aX\nghi", [0, 1]],
    ["abc\ndef", "2$x", "abc\nde", [1, 1]],
    ["abc\ndef", "d9$", "", [0, 0]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${draft} ${JSON.stringify(input)} cursor`);
    e.dispose();
  }
});
test("J joins counted lines with Vim spacing and leaves the cursor at the last join", () => {
  for (const [draft, input, expected, cursor] of [
    ["abc\n  def", "J", "abc def", [0, 3]],
    ["abc \ndef", "J", "abc def", [0, 4]],
    ["abc\n", "J", "abc", [0, 2]],
    ["abc\n   ", "J", "abc", [0, 2]],
    ["abc\n)x", "J", "abc)x", [0, 3]],
    ["\ndef", "J", "def", [0, 0]],
    ["abc\t\ndef", "J", "abc\tdef", [0, 4]],
    ["a\nb\nc\nd", "3J", "a b c\nd", [0, 3]],
    ["a\nb\nc\nd", "1J", "a b\nc\nd", [0, 1]],
    ["a\nb", "j5J", "a\nb", [1, 0]],
    ["a\nb\nc", "j2J", "a\nb c", [1, 1]],
    ["a\nb\nc", "5J", "a b c", [0, 3]],
    ["a\nb", "Ju", "a\nb", [0, 0]],
    ["a\nb\nc\nd", "jVjJ", "a\nb c\nd", [1, 1]],
    ["a\nb\nc\nd", "jvJ", "a\nb c\nd", [1, 1]],
    ["a\nb\nc\nd", "jjVkJ", "a\nb c\nd", [1, 1]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${JSON.stringify(draft)} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${JSON.stringify(draft)} ${JSON.stringify(input)} cursor`);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    e.dispose();
  }
});
test("~, visual ~/u/U and gu/gU/g~ change case per code point and place the cursor like Neovim", () => {
  for (const [draft, input, expected, cursor] of [
    ["abc", "~", "Abc", [0, 1]],
    ["ab", "3~", "AB", [0, 1]],
    ["ab", "$~", "aB", [0, 1]],
    ["Hello World", "w~~", "Hello wOrld", [0, 8]],
    ["", "~", "", [0, 0]],
    ["aéb", "~~~", "AÉB", [0, 3]],
    ["ßa", "~~", "ßA", [0, 1]],
    ["Hello World", "wvlu", "Hello world", [0, 6]],
    ["Hello World", "wvlU", "Hello WOrld", [0, 6]],
    ["hello world", "lVU", "HELLO WORLD", [0, 0]],
    ["Hello", "v~", "hello", [0, 0]],
    ["abc", "lv$~", "aBC", [0, 1]],
    ["abcd", "$vhhU", "aBCD", [0, 1]],
    ["ab\ncd\nef", "jlvjU", "ab\ncD\nEF", [1, 1]],
    ["ab\ncd\nef", "jlVU", "ab\nCD\nef", [1, 0]],
    ["ab cd", "x$vu", "b cd", [0, 3]],
    ["Hello World", "wvlgU", "Hello WOrld", [0, 6]],
    ["Hello World", "wguu", "hello world", [0, 0]],
    ["  Hello World", "wwguu", "  hello world", [0, 2]],
    ["Hello World", "wg~~", "hELLO wORLD", [0, 0]],
    ["Hello World", "wg~g~", "hELLO wORLD", [0, 0]],
    ["Hello World", "wgUiw", "Hello WORLD", [0, 6]],
    ["Hello World", "wg~iw", "Hello wORLD", [0, 6]],
    ["Hello World", "guaw", "hello World", [0, 0]],
    ["Hello World", "$gub", "Hello world", [0, 6]],
    ["ABC def", "guiw", "abc def", [0, 0]],
    ["ab\ncd", "lgUgU", "AB\ncd", [0, 0]],
    ["ab\ncd", "jlgUU", "ab\nCD", [1, 0]],
    ["ab\ncd\nef", "2gUU", "AB\nCD\nef", [0, 0]],
    ["Hello\nWorld", "lgUj", "HELLO\nWORLD", [0, 1]],
    ["Hello\nWorld", "jlgUk", "HELLO\nWORLD", [0, 1]],
    ["ab\ncd", "lgUG", "AB\nCD", [0, 1]],
    ["abc", "dgux", "bc", [0, 0]],
    ["abc def", "yiwwgUiwP", "abc abcDEF", [0, 4]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${JSON.stringify(draft)} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${JSON.stringify(draft)} ${JSON.stringify(input)} cursor`);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), `${JSON.stringify(input)} mode`);
    e.dispose();
  }
});
test("a case change is one undo step, skips collapsed markers and records nothing when unchanged", () => {
  const e = editor(); e.setText("abc"); keys(e, "\x1b0gUiw");
  assert.equal(e.getText(), "ABC");
  keys(e, "u"); assert.equal(e.getText(), "abc");
  e.handleInput("\x12"); assert.equal(e.getText(), "ABC");
  keys(e, "gUiwu");
  assert.equal(e.getText(), "abc", "an unchanged case change adds no undo step");
  e.dispose();
  const payload = "lower payload\n".repeat(20);
  const m = editor();
  m.handleInput(`\x1b[200~${payload}\x1b[201~`);
  const marker = m.getText();
  m.handleInput("z");
  keys(m, "\x1bgUU");
  assert.equal(m.getText(), marker + "Z");
  assert.equal(m.getExpandedText(), payload + "Z");
  keys(m, "0v$~");
  assert.equal(m.getExpandedText(), payload + "z");
  m.dispose();
});
test("% jumps from the next bracket on the line to its match and is inclusive", () => {
  for (const [draft, input, expected, cursor] of [
    ["(a [b] c)", "%", "(a [b] c)", [0, 8]],
    ["(a [b] c)", "$%", "(a [b] c)", [0, 0]],
    ["x (a [b] c)", "%", "x (a [b] c)", [0, 10]],
    ["x (a [b] c)", "d%", "", [0, 0]],
    ["{a}", "v%d", "", [0, 0]],
    ["(a\nb)", "j%", "(a\nb)", [0, 0]],
    ["abc", "%x", "bc", [0, 0]],
    ["a)b(c", "%x", ")b(c", [0, 0]],
    ["a(b", "d%x", "(b", [0, 0]],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${JSON.stringify(draft)} ${JSON.stringify(input)}`);
    assert.deepEqual(e.getCursor(), { line: cursor[0], col: cursor[1] }, `${JSON.stringify(draft)} ${JSON.stringify(input)} cursor`);
    e.dispose();
  }
  const e = editor();
  e.handleInput("( ");
  e.handleInput(`\x1b[200~${"[x] (y)\n".repeat(20)}\x1b[201~`);
  const marker = e.getText().slice(2);
  e.handleInput(" )");
  keys(e, "\x1b0%");
  assert.equal(e.getCursor().col, marker.length + 3, "brackets inside a marker are not counted");
  keys(e, "0w%");
  assert.equal(e.getCursor().col, 0, "the scan skips a marker under the cursor");
  e.dispose();
});
test("b and B name the parenthesis and brace objects", () => {
  for (const [draft, input, expected] of [
    ["f(abc)", "$dib", "f()"],
    ["f{abc}", "$daB", "f"],
    ["f{abc}", "$ciBX\x1b", "f{X}"],
    ["f(abc)", "$vabd", "f"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${draft} ${JSON.stringify(input)}`);
    e.dispose();
  }
});
test("visual o and O move the cursor to the other end of the selection", () => {
  for (const [draft, input, expected] of [
    ["abcdef", "llvlohd", "aef"],
    ["abcdef", "llvlOhd", "aef"],
    ["ab\ncd\nef", "jVjokd", ""],
    ["ab\ncd\nef", "Vjoyjp", "ab\ncd\nab\ncd\nef"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${JSON.stringify(draft)} ${JSON.stringify(input)}`);
    e.dispose();
  }
});
test("visual X, D, Y, C and S act on whole selected lines and visual s changes the selection", () => {
  for (const [draft, input, expected] of [
    ["ab\ncd\nef", "lvjX", "ef"],
    ["ab\ncd\nef", "lvjD", "ef"],
    ["ab\ncd\nef", "lvjYGp", "ab\ncd\nef\nab\ncd"],
    ["ab\ncd\nef", "lvjCZ\x1b", "Z\nef"],
    ["ab\ncd\nef", "lvjSZ\x1b", "Z\nef"],
    ["ab\ncd\nef", "lvjsZ\x1b", "aZ\nef"],
    ["ab\ncd\nef", "jVD", "ab\nef"],
    ["ab\ncd", "jvX", "ab"],
    ["ab\ncd", "jlvD", "ab"],
    ["ab\ncd", "jVX", "ab"],
    ["ab\ncd", "jvYP", "ab\ncd\ncd"],
    ["ab\ncd", "jvCZ\x1b", "ab\nZ"],
    ["ab\ncd", "jvSZ\x1b", "ab\nZ"],
    ["ab\n", "GvD", "ab"],
    ["ab\n", "GvCZ\x1b", "ab\nZ"],
    ["ab", "vX", ""],
    ["ab", "vYp", "ab\nab"],
    ["ab", "vD", ""],
    ["ab", "vCZ\x1b", "Z"],
    ["ab", "vSZ\x1b", "Z"],
    ["", "vX", ""],
    ["", "vD", ""],
    ["", "vYp", ""],
    ["", "vCZ\x1b", "Z"],
    ["", "VSZ\x1b", "Z"],
  ]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg" + input);
    assert.equal(e.getText(), expected, `${JSON.stringify(draft)} ${JSON.stringify(input)}`);
    e.dispose();
  }
  for (const input of ["vX", "VD", "vY"]) {
    const e = editor(); e.setText("A\nU"); keys(e, '\x1bgg"ayyjyy'); e.setText("");
    keys(e, '\x1b"a' + input + "p");
    assert.equal(e.getText().trim(), "U", input + " on an empty draft resets the named register");
    e.dispose();
  }
});
test("/ and ? open Pi's fullscreen transcript search, which takes the following keys", () => {
  for (const start of ["\x1b0", "\x1b0vl", "\x1b03d"]) {
    for (const key of ["/", "?", "\x1b[47u", "\x1b[63;2u"]) {
      const { tui, editor: e, input } = fullscreenEditor();
      e.setText("abc def");
      for (const k of start) input(k);
      input(key);
      for (const k of "d/e\r") input(k);
      assert.ok(tui.hasOverlay(), start + key);
      assert.equal(e.getText(), "abc def", start + key + " leaves the draft alone");
      input("\x1b");
      assert.ok(!tui.hasOverlay(), start + key + " Escape closes the search");
      input("x");
      assert.equal(e.getText(), start === "\x1b0vl" ? "c def" : "bc def", start + key + " returns to the editor");
      tui.stop();
    }
  }
});
test("/ and ? outside fullscreen cancel pending commands and capture nothing", () => {
  for (const key of ["/", "?"]) {
    for (const pending of ["", "3", "d", "di", "g", '"a']) {
      const e = editor(); e.setText("abc def"); keys(e, "\x1b0" + pending + key);
      assert.equal(e.getText(), "abc def", pending + key);
      assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), pending + key);
      keys(e, "de");
      assert.equal(e.getText(), " def", pending + key + " leaves later keys as commands");
      e.dispose();
    }
    for (const [visual, label, left] of [["vl", "VISUAL", "c def\nxyz"], ["V", "LINE", "xyz"]]) {
      const e = editor(); e.setText("abc def\nxyz"); keys(e, "\x1bgg0" + visual + key);
      assert.ok(e.render(40).at(-1)!.endsWith(` ${label} `), visual + key);
      keys(e, "d");
      assert.equal(e.getText(), left, visual + key + " keeps the selection");
      e.dispose();
    }
    const e = editor(); const submitted: string[] = [];
    e.onSubmit = text => { submitted.push(text); };
    e.setText("abc"); keys(e, "\x1b" + key); e.handleInput("\r");
    assert.deepEqual(submitted, ["abc"], key + " leaves Enter submitting");
    e.dispose();
  }
});
test("Escape cancels a pending argument without reaching Pi, then interrupts as usual", () => {
  for (const pending of ["f", "r", "2d"]) {
    const e = editor(); let interrupts = 0;
    e.onEscape = () => { interrupts++; };
    e.setText("abc"); keys(e, "\x1b0" + pending);
    e.handleInput("\x1b");
    assert.equal(interrupts, 0, pending);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), pending);
    e.handleInput("\x1b");
    assert.equal(interrupts, 1, pending);
    e.dispose();
  }
});
test("find and replace still take / as their argument", () => {
  const e = editor(); e.setText("a/b"); keys(e, "\x1b0f/x");
  assert.equal(e.getText(), "ab");
  keys(e, "0r/"); assert.equal(e.getText(), "/b");
  e.dispose();
});
test("submit keys cancel find and replace arguments without submitting", () => {
  for (const pending of ["f", "F", "t", "T", "df", "r"]) {
    for (const input of ["\r", "\n", "\x1b[13u"]) {
      const e = editor(); const submitted: string[] = [];
      e.onSubmit = text => { submitted.push(text); };
      e.setText("abc def"); keys(e, "\x1b0" + pending); e.handleInput(input);
      assert.equal(e.getText(), "abc def", pending + JSON.stringify(input));
      assert.deepEqual(submitted, []);
      assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
      keys(e, "x"); assert.equal(e.getText(), "bc def");
      e.dispose();
    }
  }
});
test("case operators and visual mode retain undo after pending text-object prefixes", () => {
  for (const input of ["xguiu", "xguau", "xgUiu", "xviu", "xvau"]) {
    const e = editor(); e.setText("ABC DEF"); keys(e, "\x1b0" + input);
    assert.equal(e.getText(), "ABC DEF", input);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), input);
    e.dispose();
  }
  for (const input of ["xgUiU", "xg~i~"]) {
    const e = editor(); e.setText("abc def"); keys(e, "\x1b0" + input);
    assert.equal(e.getText(), "bc def", input);
    e.dispose();
  }
});
test("failed ge and gE operators preserve text, registers, mode and redo", () => {
  for (const motion of ["ge", "gE"]) {
    for (const op of ["d", "c", "y", "gu", "gU", "g~"]) {
      const e = editor(); e.setText("abc def"); keys(e, "\x1b0" + op + motion);
      assert.equal(e.getText(), "abc def", op + motion);
      assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), op + motion);
      keys(e, "x"); assert.equal(e.getText(), "bc def", op + motion);
      e.dispose();
    }
    const e = editor(); e.setText("abc def"); keys(e, "\x1b0yiwd" + motion + "P");
    assert.equal(e.getText(), "abcabc def", "failed motion retains the previous yank");
    e.setText("abc def"); keys(e, "0xud" + motion); e.handleInput("\x12");
    assert.equal(e.getText(), "bc def", "failed motion retains redo");
    e.dispose();
  }
});
test("counted dollar operators exclude an empty destination line's newline", () => {
  for (const [input, expected] of [
    ["ld2$", "x\nb"],
    ["lc2$Z\x1b", "xZ\nb"],
    ["ly2$G$p", "xa\n\nba\n"],
    ["l2D", "x\nb"],
    ["l2CZ\x1b", "xZ\nb"],
    ["l2YG$p", "xa\n\nba\n"],
    ["ld2$u", "xa\n\nb"],
  ]) {
    const e = editor(); e.setText("xa\n\nb"); keys(e, "\x1bgg0" + input);
    assert.equal(e.getText(), expected, input);
    e.dispose();
  }
});
test("empty visual substitutions insert and empty case commands return to normal mode", () => {
  for (const draft of ["", "a\n"]) {
    for (const visual of ["v", "V"]) {
      const e = editor(); e.setText(draft); keys(e, "\x1bG" + visual + "sZ\x1b");
      assert.equal(e.getText(), draft + "Z", JSON.stringify(draft) + visual);
      assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
      keys(e, "u"); assert.equal(e.getText(), draft);
      e.dispose();
      for (const op of ["u", "U", "~"]) {
        const c = editor(); c.setText(draft); keys(c, "\x1bG" + visual + op);
        assert.equal(c.getText(), draft);
        assert.ok(c.render(40).at(-1)!.endsWith(" NORMAL "), visual + op);
        c.dispose();
      }
    }
  }
});
test("find and replace arguments assemble legacy surrogate-pair key frames", () => {
  for (const [command, finish, expected] of [["r", "", "😀😀b"], ["f", "x", "ab"]]) {
    const e = editor(); e.setText("a😀b"); keys(e, "\x1b0" + command);
    e.handleInput("\ud83d");
    assert.equal(e.getText(), "a😀b", command + " waits for the second half");
    e.handleInput("\ude00");
    keys(e, finish);
    assert.equal(e.getText(), expected);
    e.dispose();
  }
  for (const input of ["\x1b", "\r", "x"]) {
    const e = editor(); const submitted: string[] = [];
    e.onSubmit = text => { submitted.push(text); };
    e.setText("abc"); keys(e, "\x1b0r"); e.handleInput("\ud83d"); e.handleInput(input);
    assert.equal(e.getText(), "abc"); assert.deepEqual(submitted, []);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "));
    e.dispose();
  }
});
test("an async single-match Tab completion is the draft that later normal-mode edits and undo see", async () => {
  for (const draft of ["fo", "a\tfo"]) {
    const e = editor();
    e.setAutocompleteProvider({
      async getSuggestions(lines, line, col) {
        return { prefix: /\S*$/.exec(lines[line].slice(0, col))![0], items: [{ value: "foobarbaz", label: "foobarbaz" }] };
      },
      applyCompletion(lines, line, col, item, prefix) {
        const next = [...lines]; next[line] = lines[line].slice(0, col - prefix.length) + item.value;
        return { lines: next, cursorLine: line, cursorCol: next[line].length };
      },
    });
    restoreRawDraft(e, draft, readPastes(e));
    e.handleInput("\t");
    e.render(40);
    await new Promise(resolve => setTimeout(resolve, 20));
    const completed = draft.replace("fo", "foobarbaz");
    assert.equal(e.getText(), completed);
    e.render(40);
    keys(e, "\x1bX");
    assert.equal(e.getText(), completed.replace("baz", "bz"), JSON.stringify(draft));
    assert.deepEqual(e.getCursor(), { line: 0, col: completed.length - 2 });
    keys(e, "u");
    assert.equal(e.getText(), completed);
    e.dispose();
  }
});
test("l under an operator reaches the end of the line", () => {
  for (const [draft, col, command, expected] of [
    ["abc", 2, "dl", "ab"], ["abcd", 1, "d3l", "a"], ["abcd", 0, "d9l", ""], ["abc", 1, "dl", "ac"],
    ["abc", 2, "clX\x1b", "abX"], ["abc", 2, "ylP", "abcc"],
  ] as const) {
    const e = editor(); e.setText(draft); keys(e, "\x1b"); placeCursor(e, col);
    keys(e, command);
    assert.equal(e.getText(), expected, command);
    e.dispose();
  }
});
test("empty parentheses: ci( inserts between them and vi( keeps the selection", () => {
  for (const col of [1, 2]) {
    const e = editor(); e.setText("f()"); keys(e, "\x1b"); placeCursor(e, col);
    keys(e, "ci(X");
    assert.equal(e.getText(), "f(X)");
    assert.ok(e.render(40).at(-1)!.endsWith(" INSERT "));
    e.dispose();
  }
  const e = editor(); e.setText("f()x"); keys(e, "\x1b"); placeCursor(e, 1);
  keys(e, "vi(d");
  assert.equal(e.getText(), "f)x");
});
test("daw on the last word of a line keeps the line break", () => {
  for (const draft of ["foo\nbar", "foo  \nbar"]) {
    const e = editor(); e.setText(draft); keys(e, "\x1bgg0daw");
    assert.equal(e.getText(), "\nbar", JSON.stringify(draft));
    e.dispose();
  }
});
test("a non-motion key cancels a pending operator and register", () => {
  for (const [command, expected] of [
    ["yiwdpw", "abc def ghi"], ["dcw", "abc def ghi"],
    ['"ayiww"agzyiw$"ap', "abc def ghiabc"], ['yiw"bi\x1bwyiw$"bp', "abc def ghi"],
  ] as const) {
    const e = editor(); e.setText("abc def ghi"); keys(e, "\x1b0" + command);
    assert.equal(e.getText(), expected, command);
    assert.ok(e.render(40).at(-1)!.endsWith(" NORMAL "), command);
    e.dispose();
  }
});
test("an inner-bracket object around a collapsed marker ignores the marker's brackets", () => {
  for (const target of ["foo", "[paste", "bar"]) {
    const e = editor(); keys(e, "[foo ");
    e.handleInput(`\x1b[200~${"line\n".repeat(20)}\x1b[201~`);
    keys(e, " bar]\x1b");
    placeCursor(e, e.getText().indexOf(target));
    keys(e, "di[");
    assert.equal(e.getText(), "[]", target);
    e.dispose();
  }
});
test("visual d, y and c on an empty draft leave visual mode", () => {
  for (const [command, mode] of [["vd", "NORMAL"], ["vy", "NORMAL"], ["vc", "INSERT"], ["Vd", "NORMAL"]]) {
    const e = editor(); keys(e, "\x1b" + command);
    assert.ok(e.render(40).at(-1)!.endsWith(` ${mode} `), command);
    e.dispose();
  }
});
test("normal mode keeps the cursor on the last character after outside draft changes", () => {
  const changes: [string, (e: ViEditor) => void][] = [
    ["paste", e => e.handleInput("\x1b[200~hello\x1b[201~")],
    ["restore", e => restoreRawDraft(e, "hello", readPastes(e))],
    ["setText", e => e.setText("hello")],
  ];
  for (const [name, change] of changes) {
    const e = editor(); keys(e, "\x1b");
    change(e);
    keys(e, "x");
    assert.equal(e.getText(), "hell", name);
    e.dispose();
  }
});

for (const [name, text, line, col, input, want] of [
  ["dd above an empty last line keeps that line", "foo\nbar\n", 1, 0, "dd", ["foo\n", 1, 0]],
  ["dd on an empty last line after an empty line deletes one line", "a\n\n", 2, 0, "dd", ["a\n", 1, 0]],
  ["dG through an empty last line deletes it too", "foo\nx\n", 1, 0, "dG", ["foo", 0, 0]],
  ["Vd above an empty last line keeps that line", "foo\nbar\n", 1, 0, "Vd", ["foo\n", 1, 0]],
  ["cG through an empty last line leaves one line", "x\n", 0, 0, "cGX\x1b", ["X", 0, 0]],
  ["cc above an empty last line keeps that line", "foo\nx\n", 1, 0, "ccX\x1b", ["foo\nX\n", 1, 0]],
  ["counted S through empty last lines leaves one line", "\n\n", 0, 0, "3SX\x1b", ["X", 0, 0]],
  ["cG on an empty last line inserts", "x\n", 1, 0, "cGX\x1b", ["x\nX", 1, 0]],
  ["diw on an empty line deletes nothing", "foo\n\n\nbar", 1, 0, "diw", ["foo\n\n\nbar", 1, 0]],
  ["ciw on a blank line stays on that line", "foo\n   \nbar", 1, 1, "ciwX\x1b", ["foo\nX\nbar", 1, 0]],
  ["diW on leading blanks stays on that line", "foo\n  bar", 1, 1, "diW", ["foo\nbar", 1, 0]],
  ["yiw on an empty line leaves the cursor", "ab\n\ncd", 1, 0, "yiw", ["ab\n\ncd", 1, 0]],
  ["cw on an empty draft inserts", "", 0, 0, "cwhello\x1b", ["hello", 0, 4]],
  ["c0 at column 0 inserts", "word", 0, 0, "c0dd\x1b", ["ddword", 0, 1]],
  ["c$ on an empty line inserts", "a\n\nb", 1, 0, "c$X\x1b", ["a\nX\nb", 1, 0]],
  ["ch at column 0 inserts", "word", 0, 0, "chX\x1b", ["Xword", 0, 0]],
  ["cb at the start of the draft is cancelled", "word", 0, 0, "cbX\x1b", ["word", 0, 0]],
  ["cw on an empty line keeps the line break", "a\n\nb", 1, 0, "cwjdd\x1b", ["a\njdd\nb", 1, 2]],
  ["cW on an empty last line inserts there", "a\n", 1, 0, "cWX\x1b", ["a\nX", 1, 0]],
  ["yy leaves the cursor", "hello world", 0, 6, "yy", ["hello world", 0, 6]],
  ["yG leaves the cursor", "a b\nb c\nc d", 0, 2, "yG", ["a b\nb c\nc d", 0, 2]],
  ["ygg lands where gg does", " a b\nb c\nc d", 2, 2, "ygg", [" a b\nb c\nc d", 0, 1]],
  ["yk lands where k does", "a b\nb c\nc d", 2, 2, "yk", ["a b\nb c\nc d", 1, 2]],
  ["Vy lands on the start of the selection", "a b\nb c", 1, 2, "Vky", ["a b\nb c", 0, 0]],
  ["dd on the last line lands on the first non-blank above", "  one\n  two\nend", 2, 0, "dd", ["  one\n  two", 1, 2]],
  ["dd lands on the first non-blank of the next line", "  a\n\tfn\nend", 0, 0, "dd", ["\tfn\nend", 0, 1]],
  ["undo clamps the NORMAL cursor to the last character", "one", 0, 0, "AX\x1bu", ["one", 0, 2]],
  ["b stops on each empty line", "a\n\n\n", 3, 0, "b", ["a\n\n\n", 2, 0]],
  ["counted b counts each empty line", "a\n\n\nb", 3, 0, "2b", ["a\n\n\nb", 1, 0]],
  ["B skips a blank line of spaces", "a\n \n\nb", 3, 0, "2B", ["a\n \n\nb", 0, 0]],
] as const) test(`matches Vim: ${name}`, () => {
  const e = editor(); e.setText(text); keys(e, `\x1b${line + 1}G0${col ? `${col}l` : ""}`);
  assert.deepEqual(e.getCursor(), { line, col });
  keys(e, input);
  assert.deepEqual([e.getText(), e.getCursor().line, e.getCursor().col], want);
});
test("dd on an empty last line still puts back an empty line", () => {
  const e = editor(); e.setText("a\n\n"); keys(e, "\x1bGdd2p");
  assert.equal(e.getText(), "a\n\n\n");
});

function clonedPayloadCounts(run: () => void): number[] {
  const original = globalThis.structuredClone, counts: number[] = [];
  globalThis.structuredClone = ((value: { pastes?: unknown }, options?: StructuredSerializeOptions) => {
    if (value?.pastes instanceof Map) counts.push(value.pastes.size);
    return original(value, options);
  }) as typeof structuredClone;
  try { run(); } finally { globalThis.structuredClone = original; }
  return counts;
}

test("words typed after a collapsed paste undo and redo natively and in vi with the payload intact", () => {
  const e = editor(), payload = "paste\t\r\n".repeat(200);
  try {
    e.handleInput(`\x1b[200~${payload}\x1b[201~`);
    const marker = e.getText();
    keys(e, " one two three");
    assert.equal(e.getExpandedText(), `${payload} one two three`);
    e.handleInput("\x1f");
    assert.equal(e.getExpandedText(), `${payload} one two`);
    e.handleInput("\x1f");
    assert.equal(e.getExpandedText(), `${payload} one`);
    assert.equal(e.getText(), `${marker} one`);
    keys(e, " four\x1bu");
    assert.equal(e.getText(), marker);
    assert.equal(e.getExpandedText(), payload);
    keys(e, "u");
    assert.equal(e.getExpandedText(), "");
    keys(e, "\x12");
    assert.equal(e.getText(), marker);
    assert.equal(e.getExpandedText(), payload);
    keys(e, "\x12");
    assert.equal(e.getText(), `${marker} one four`);
    assert.equal(e.getExpandedText(), `${payload} one four`);
    assert.deepEqual([...readPastes(e).pastes.values()], [payload]);
  } finally { e.dispose(); }
});

test("vi edits around a collapsed paste never deep-clone its payload for the base undo they discard", () => {
  const e = editor(), payload = "clone\n".repeat(200);
  try {
    e.handleInput(`\x1b[200~${payload}\x1b[201~`);
    keys(e, " word");
    const counts = clonedPayloadCounts(() => keys(e, "\x1bxuraywPdd\x12uo\x1bu"));
    assert.ok(counts.length > 0, "base setText still snapshots");
    assert.deepEqual(counts.filter(Boolean), []);
    assert.equal(e.getExpandedText(), `${payload} woraa`);
  } finally { e.dispose(); }
});

test("typing after a large collapsed paste does not retain a payload copy per word", async () => {
  const v8 = await import("node:v8"), vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const used = () => { gc(); gc(); const { heapUsed, external } = process.memoryUsage(); return heapUsed + external; };
  const e = editor(), payload = "0123456789abcdef".repeat(56_000);
  try {
    e.handleInput(`\x1b[200~${payload}\x1b[201~`);
    const before = used();
    for (let word = 0; word < 40; word++) keys(e, "word ");
    const retained = used() - before;
    assert.ok((e as unknown as { undoStack: { length: number } }).undoStack.length >= 40);
    assert.ok(retained < 12 * 1024 * 1024, `retained ${Math.round(retained / 1024 / 1024)} MB for 40 words`);
    for (let word = 0; word < 10; word++) e.handleInput("\x1f");
    const undone = e.getExpandedText();
    assert.ok(undone.startsWith(payload) && undone.length < payload.length + 40 * 5, "native undo keeps the payload");
  } finally { e.dispose(); }
});

test("r counts a collapsed paste at its expanded size against the draft limit", () => {
  const e = editor(), limit = 1024 * 1024;
  try {
    e.handleInput(`\x1b[200~${"z".repeat(limit - 2)}\x1b[201~`);
    keys(e, "ab\x1b");
    const full = e.getExpandedText();
    assert.equal(full.length, limit);
    keys(e, "r😀");
    assert.ok(e.getExpandedText() === full, "a wider replacement would pass the limit");
    keys(e, "rc");
    assert.ok(e.getExpandedText() === full.slice(0, -1) + "c");
    keys(e, "u");
    assert.ok(e.getExpandedText() === full);
  } finally { e.dispose(); }
});
