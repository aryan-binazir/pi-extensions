import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CustomEditor, InteractiveMode } from "@earendil-works/pi-coding-agent";
import { loadExtensions } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { KeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { initTheme } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { editor, keys } from "./test-support.ts";
import {
  collapsePaste,
  expandPastes,
  placeCursor,
  projectDisplay,
  retainRawText,
} from "./adapter.ts";

test("placeCursor clamps offsets outside the draft, including NaN", () => {
  const e = editor(CustomEditor);
  e.setText("ab\ncd");
  placeCursor(e, 999);
  assert.deepEqual(e.getCursor(), { line: 1, col: 2 });
  placeCursor(e, -10);
  assert.deepEqual(e.getCursor(), { line: 0, col: 0 });
  placeCursor(e, 4);
  placeCursor(e, Number.NaN);
  assert.deepEqual(e.getCursor(), { line: 0, col: 0 }, "a NaN offset means the start, not NaN");
});

test("retainRawText keeps bytes setText normalizes and drops the vi text cache", () => {
  const e = editor();
  e.setText("stale draft");
  e.handleInput("\x1b");
  assert.equal(e.getText(), "stale draft");
  retainRawText(e, "raw\ttext\r");
  assert.equal(e.getText(), "raw\ttext\r", "setText would expand the tab and drop the CR");
  keys(e, "0x");
  assert.equal(e.getText(), "aw\ttext\r", "vi edits start from the retained draft, not a cached one");
});

test("collapsePaste collapses only above the stock thresholds", () => {
  const e = editor(CustomEditor);
  const tenLines = "x\n".repeat(9) + "x";
  assert.equal(collapsePaste(e, tenLines), tenLines, "ten lines stay visible");
  assert.equal(collapsePaste(e, "y".repeat(1000)), "y".repeat(1000), "1000 characters stay visible");

  const elevenLines = "x\n".repeat(10) + "x";
  const lineMarker = collapsePaste(e, elevenLines);
  assert.match(lineMarker, /^\[paste #\d+ \+11 lines\]$/);
  assert.equal(expandPastes(e, lineMarker), elevenLines);

  const long = "y".repeat(1001);
  const charMarker = collapsePaste(e, long);
  assert.match(charMarker, /^\[paste #\d+ 1001 chars\]$/);
  assert.equal(expandPastes(e, charMarker), long);
  assert.notEqual(lineMarker, charMarker, "each payload gets its own id");
});

test("collapsePaste never reuses an id the draft or the payload already spells", () => {
  const e = editor(CustomEditor);
  const first = collapsePaste(e, "a\n".repeat(11));
  const id = Number(/#(\d+)/.exec(first)![1]);
  e.setText(first);
  const second = collapsePaste(e, `[paste #${id + 1}]\n`.repeat(11));
  assert.notEqual(second, first);
  assert.ok(Number(/#(\d+)/.exec(second)![1]) > id + 1, "the id claimed by the payload is skipped");
});

test("projectDisplay maps every control character and every offset", () => {
  let raw = "";
  for (let code = 0; code < 0x100; code++) raw += `${String.fromCharCode(code)}é😀`;
  const { text, offsets, lines } = projectDisplay(raw);
  const shown = (code: number) =>
    code === 9 ? "    " : code === 10 ? "\n"
    : code < 32 ? String.fromCharCode(0x2400 + code)
    : code === 127 ? "␡"
    : code >= 128 && code < 160 ? `\\x${code.toString(16)}` : String.fromCharCode(code);
  let expected = "";
  for (let i = 0; i < raw.length; i++) {
    assert.equal(offsets[i], expected.length, `offset of code unit ${i}`);
    expected += shown(raw.charCodeAt(i));
  }
  assert.equal(text, expected);
  assert.equal(offsets[raw.length], expected.length);
  assert.deepEqual(lines, expected.split("\n"));
});

// Pi's loader evaluates every load, including each after /reload, in a fresh jiti without a module cache.
async function loadViMode() {
  const { extensions, errors } = await loadExtensions([fileURLToPath(new URL("./index.ts", import.meta.url))], process.cwd());
  assert.deepEqual(errors, []);
  return extensions[0];
}
let reloaded: ReturnType<typeof loadViMode> | undefined;
async function reloadedHost() {
  reloaded ??= loadViMode().then(loadViMode);
  const extension = await reloaded;
  const start = extension.handlers.get("session_start")![0];
  const discover = extension.handlers.get("resources_discover")![0];
  initTheme("dark", false);
  const app = Object.assign(Object.create(InteractiveMode.prototype), {
    keybindings: new KeybindingsManager(),
    editorContainer: { clear() {}, addChild() {} },
    disposeActiveSelector() {},
    ui: {
      terminal: { rows: 30, columns: 80, write() {} },
      requestRender() {},
      setFocus() {},
      getShowHardwareCursor: () => false,
      setShowHardwareCursor() {},
    },
  });
  Object.defineProperty(app, "session", { value: { sessionManager: {} } });
  app.editor = app.defaultEditor = editor(CustomEditor);
  const ui = {
    getEditorComponent: () => app.editorComponentFactory,
    setEditorComponent: (factory: unknown) => app.setCustomEditorComponent(factory),
  };
  return { app, start: () => {
    const ctx = { hasUI: true, ui } as any;
    start({ type: "session_start" }, ctx);
    discover({ type: "resources_discover" }, ctx);
  } };
}

test("a vi editor from a reloaded module edits the draft the handoff transferred", async () => {
  const h = await reloadedHost();
  h.app.editor.setText("keep this draft\nsecond line");
  h.start();
  const vi = h.app.editor;
  assert.notEqual(vi, h.app.defaultEditor);
  keys(vi, "\x1bggdd");
  assert.equal(vi.getText(), "second line", "vi edits the transferred draft, not a stale empty copy");
  keys(vi, "u");
  assert.equal(vi.getText(), "keep this draft\nsecond line");
});

test("a vi editor from a reloaded module edits the draft an inline dialog restored", async () => {
  const h = await reloadedHost();
  h.start();
  const vi = h.app.editor;
  keys(vi, "Explain this log: ");
  vi.handleInput(`\x1b[200~${Array.from({ length: 15 }, (_, i) => `line ${i}`).join("\n")}\x1b[201~`);
  vi.handleInput("\x1b");
  const draft = vi.getExpandedText();
  await h.app.showExtensionCustom((_tui: unknown, _theme: unknown, _keys: unknown, done: () => void) => {
    setImmediate(done);
    return { render: () => [], handleInput() {}, invalidate() {} };
  }, { overlay: false });
  assert.equal(vi.getExpandedText(), draft);
  keys(vi, "dd");
  assert.equal(vi.getText(), "");
  keys(vi, "u");
  assert.equal(vi.getExpandedText(), draft, "undo restores the draft rather than a stale empty copy");
});

test("editor handoff uses the latest loaded implementations without wrapping twice", async () => {
  const h = await reloadedHost();
  h.start();
  const prototype = InteractiveMode.prototype as any;
  const marker = Symbol.for("pi-interactive:editor-input-owner");
  const wrappedReplace = prototype.setCustomEditorComponent;
  const wrappedShow = prototype.showExtensionCustom;
  await loadViMode();
  const state = prototype[marker];
  const firstReplace = state.replace;
  const firstShow = state.show;
  await loadViMode();
  assert.equal(prototype[marker], state);
  assert.equal(prototype.setCustomEditorComponent, wrappedReplace);
  assert.equal(prototype.showExtensionCustom, wrappedShow);
  assert.notEqual(state.replace, firstReplace);
  assert.notEqual(state.show, firstShow);
  const replace = state.replace, show = state.show;
  let replacements = 0, dialogs = 0;
  state.replace = function (...args: any[]) { replacements++; return replace.apply(this, args); };
  state.show = function (...args: any[]) { dialogs++; return show.apply(this, args); };
  try {
    keys(h.app.editor, "saved draft");
    await h.app.showExtensionCustom((_tui: unknown, _theme: unknown, _keys: unknown, done: () => void) => {
      setImmediate(done);
      return { render: () => [], handleInput() {}, invalidate() {} };
    }, { overlay: false });
    assert.equal(dialogs, 1);
    assert.equal(h.app.editor.getText(), "saved draft");
    h.app.setCustomEditorComponent(undefined);
    assert.equal(replacements, 1);
    assert.equal(h.app.editor.getText(), "saved draft");
  } finally { state.replace = replace; state.show = show; }
});
