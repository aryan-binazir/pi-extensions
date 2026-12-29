import { InteractiveMode, type ExtensionUIContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { type Component, type Focusable, type Terminal, CURSOR_MARKER, TuiMainScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import test from "node:test";
import { withPi, type PiFixture } from "../../tests/pi-session.ts";
import questionnaire from "./index.ts";

type Custom = ExtensionUIContext["custom"];
type Fg = (color: string, text: string) => string;
interface Question {
  id: string;
  label?: string;
  prompt: string;
  options: { value: string; label: string; description?: string }[];
  allowOther?: boolean;
}
interface Answer { id: string; value: string; label: string; wasCustom: boolean }
interface Outcome {
  content: { type: "text"; text: string }[];
  details: { cancelled: boolean; answers: Answer[]; reason?: string };
}
interface Host {
  tool: ToolDefinition;
  terminal: { rows: number; columns: number };
  fixture: PiFixture;
  run(questions: Question[], signal?: AbortSignal): Promise<Outcome>;
  key(key: string): void;
  focus(): void;
  render(width?: number): string[];
  invalidate(): void;
  options(): unknown;
  mounts(): number;
}

async function withQuestionnaire<T>(
  setup: { fg?: Fg; mode?: "tui" | "rpc"; custom?: Custom; working?: (visible: boolean) => void },
  body: (h: Host) => Promise<T>,
): Promise<T> {
  const terminal = { rows: 24, columns: 80 };
  const theme = { fg: setup.fg ?? ((_: string, text: string) => text) };
  let component: (Component & Partial<Focusable>) | undefined;
  let uiOptions: unknown;
  let mounts = 0;
  const drive: Custom = (factory, options) => new Promise((resolve) => {
    uiOptions = options;
    const mounted = factory({ requestRender() {}, terminal } as never, theme as never, {} as never, resolve);
    assert.ok(!(mounted instanceof Promise), "the questionnaire mounts synchronously");
    component = mounted;
    mounts++;
  });
  return withPi({
    extensions: [questionnaire],
    bind: session => ({
      mode: setup.mode ?? "tui",
      uiContext: { ...session.extensionRunner.createContext().ui, custom: setup.custom ?? drive, ...(setup.working ? { setWorkingVisible: setup.working } : {}) },
    }),
  }, async (fixture) => {
    const tool = fixture.session.getToolDefinition("questionnaire");
    assert.ok(tool, "Pi must register the questionnaire tool");
    const dialog = () => { assert.ok(component, "no questionnaire is mounted"); return component; };
    return body({
      tool, terminal, fixture,
      run: (questions, signal) =>
        tool.execute("questionnaire-call", { questions }, signal, undefined,
          fixture.runner.createToolContext("questionnaire-call", signal)) as Promise<Outcome>,
      key: (key) => {
        const input = dialog().handleInput;
        assert.ok(input, "the questionnaire accepts keyboard input");
        input.call(component, key);
      },
      focus: () => { dialog().focused = true; },
      render: (width = 60) => dialog().render(width),
      invalidate: () => dialog().invalidate(),
      options: () => uiOptions,
      mounts: () => mounts,
    });
  });
}
const viewportRows: Record<number, number> = Object.fromEntries([
  ...[3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 18, 18, 18, 18, 18, 18, 18].map((limit, index) => [6 + index, limit]),
  [40, 18], [48, 18],
]);
const viewport = (rows: number) => { const limit = viewportRows[rows]; assert.ok(limit, `no viewport literal for ${rows} rows`); return limit; };
const question = (id: string) => ({
  id,
  prompt: `Choose ${id}`,
  options: [{ value: "yes", label: "Yes" }],
});
test("tab keys and arrows preserve a single question's selection", () => withQuestionnaire({}, async (h) => {
  const q = question("a");
  q.options.push({ value: "no", label: "No" });
  const result = h.run([q]);
  h.key("\x1b[B");
  for (const key of ["\t", "\x1b[Z", "\x1b[D", "\x1b[C"]) {
    h.key(key);
    assert.match(h.render().join("\n"), /❯ 2\. No/);
  }
  h.key("\r");
  assert.equal((await result).details.answers[0].value, "no");
}));

test("navigation wraps through Submit and resets a short review on return", () => withQuestionnaire({}, async (h) => {
  h.terminal.rows = 6;
  const questions = ["a", "b", "c", "d"].map(question);
  const result = h.run(questions);
  const screen = () => h.render().join("\n");
  const left = "\x1b[D", right = "\x1b[C", shiftTab = "\x1b[Z";
  h.key(left);
  assert.match(screen(), /Review your answers/);
  h.key(shiftTab);
  assert.match(screen(), /Choose d/);
  h.key(left);
  assert.match(screen(), /Choose c/);
  h.key(right);
  h.key(right);
  assert.match(screen(), /Review your answers/);
  h.key("\t");
  assert.match(screen(), /Choose a/);

  for (let i = 0; i < questions.length; i++) h.key("\r");
  assert.match(screen(), /Enter to submit all answers/);
  for (let i = 0; i <= questions.length; i++) h.key("\x1b[A");
  assert.match(screen(), /a: Yes/);
  h.key("\x1b[B");
  assert.doesNotMatch(screen(), /a: Yes|Enter to submit all answers/);
  assert.match(screen(), /b: Yes/);
  h.key(left);
  assert.match(screen(), /Choose d/);
  h.key(right);
  assert.match(screen(), /Enter to submit all answers/);
  h.key("\r");
  assert.equal((await result).details.answers.length, questions.length);
}));

test("submit rejects reentry until the original call finishes", () => withQuestionnaire({}, async (h) => {
  const original = h.run([question("a"), question("b")]);
  h.key("\r");
  h.key("\r");
  h.key("\r");
  const reentry = h.run([question("c")]);
  assert.equal(h.mounts(), 1);
  assert.deepEqual((await reentry).details, { cancelled: true, answers: [], reason: "A questionnaire is already active" });
  assert.deepEqual((await original).details, { cancelled: false, answers: [
    { id: "a", value: "yes", label: "Yes", wasCustom: false },
    { id: "b", value: "yes", label: "Yes", wasCustom: false },
  ] });
  const next = h.run([question("c")]);
  assert.equal(h.mounts(), 2);
  h.key("\r");
  assert.equal((await next).details.answers[0].id, "c");
}));

test("multiple questions require final submit and keep free text", () => withQuestionnaire({}, async (h) => {
  const result = h.run([question("a"), question("b")]);
  h.key("\r");
  h.key("\u001b[B");
  h.key("\r");
  h.key("custom answer");
  h.key("\r");
  assert.match(h.render().join("\n"), /Enter to submit all answers/);
  h.key("\r");
  assert.deepEqual((await result).details.answers, [
    { id: "a", value: "yes", label: "Yes", wasCustom: false },
    {
      id: "b",
      value: "custom answer",
      label: "custom answer",
      wasCustom: true,
    },
  ]);
}));
test("revising both kinds of answer updates the review and keeps raw results in question order", () => withQuestionnaire({}, async (h) => {
  const result = h.run([
    { ...question("a"), options: [{ value: "yes", label: "Yes\u202eone" }] },
    question("b"),
  ]);
  const down = "\x1b[B";
  const enter = "\r";
  const tab = "\t";
  const review = () => h.render().join("\n");
  h.key(tab);
  h.key(enter);
  h.key(enter);
  assert.match(review(), /a: \(unanswered\).*b: Yes.*Answer every question/s);
  for (const key of [tab, down, enter, "old", enter, tab]) h.key(key);
  assert.match(review(), /a: old.*b: Yes.*Enter to submit/s);

  for (const key of [tab, enter, down, enter, "New\u200btext", enter]) h.key(key);
  assert.match(review(), /a: Yes one.*b: New text/s);
  assert.doesNotMatch(review(), /old|b: Yes|\u202e|\u200b/);
  h.key(enter);
  const outcome = await result;
  assert.deepEqual(outcome.details, { cancelled: false, answers: [
    { id: "a", value: "yes", label: "Yes\u202eone", wasCustom: false },
    { id: "b", value: "New\u200btext", label: "New\u200btext", wasCustom: true },
  ] });
  assert.equal(outcome.content[0].text, '{"cancelled":false,"answers":[{"id":"a","value":"yes","label":"Yes\u202eone","wasCustom":false},{"id":"b","value":"New\u200btext","wasCustom":true}]}');
}));

test("the working indicator is hidden while a question is open and restored on every way out", async () => {
  for (const action of ["answer", "escape", "abort", "shutdown", "failure"]) {
    const working: boolean[] = [];
    await withQuestionnaire({
      working: visible => { working.push(visible); },
      ...(action === "failure" ? { custom: () => { assert.deepEqual(working, [false], action); return Promise.reject(new Error("UI failed")); } } : {}),
    }, async (h) => {
      const controller = new AbortController();
      const result = h.run([question("a")], controller.signal);
      if (action !== "failure") assert.deepEqual(working, [false], action);
      if (action === "answer") h.key("\r");
      if (action === "escape") h.key("\u001b");
      if (action === "abort") controller.abort();
      if (action === "shutdown") await h.fixture.runtime.dispose();
      await result;
      assert.deepEqual(working, [false, true], action);
    });
  }
});
test("cancel, abort and shutdown discard partial answers", async () => {
  for (const action of ["escape", "abort", "shutdown"]) {
    await withQuestionnaire({}, async (h) => {
      const controller = new AbortController();
      const result = h.run([question("a"), question("b")], controller.signal);
      h.key("\r");
      if (action === "escape") h.key("\u001b");
      if (action === "abort") controller.abort();
      if (action === "shutdown") await h.fixture.runtime.dispose();
      assert.equal((await result).details.cancelled, true, action);
      assert.deepEqual((await result).details.answers, [], action);
    });
  }
});
test("UI exceptions, noninteractive mode and invalid questions cancel", async () => {
  let mounts = 0;
  const unavailable: Custom = () => {
    mounts++;
    throw new Error("UI unavailable");
  };
  await withQuestionnaire({ custom: unavailable }, async (h) => {
    assert.match((await h.run([question("a")])).details.reason ?? "", /UI unavailable/);
    mounts = 0;
    const duplicate = (await h.run([question("a"), question("a")])).details;
    assert.equal(duplicate.cancelled, true);
    assert.match(duplicate.reason ?? "", /unique IDs/);
    assert.equal(mounts, 0, "Invalid questions must not open the UI");
  });
  await withQuestionnaire({ mode: "rpc", custom: unavailable }, async (h) => {
    const rpc = (await h.run([question("a")])).details;
    assert.equal(rpc.cancelled, true);
    assert.match(rpc.reason ?? "", /Interactive terminal required/);
    assert.equal(mounts, 0, "Noninteractive mode must not open the UI");
  });
});

test("concurrent calls cannot replace the active questionnaire and cancellation settles once", () => withQuestionnaire({}, async (h) => {
  const first = h.run([question("a")]);
  let second: Outcome | undefined;
  const rejected = h.run([question("b")]);
  void rejected.then((value) => {
    second = value;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(second, "A second caller must be rejected immediately");
  assert.equal(second.details.cancelled, true);
  assert.match(second.details.reason ?? "", /already active/);
  await rejected;
  h.key("\u001b");
  h.key("\u001b");
  assert.equal((await first).details.cancelled, true);
  const next = h.run([question("c")]);
  h.key("\r");
  assert.equal((await next).details.answers[0].id, "c");
}));

test("free-only questions retain rejected long input for editing", () => withQuestionnaire({}, async (h) => {
  const pending = h.run([{ id: "free", prompt: "Write", options: [] }]);
  let settled: Outcome | undefined;
  void pending.then((value) => {
    settled = value;
  });
  const result = () => settled;
  h.key("\r");
  h.key("\u001b[200~" + "x".repeat(16001) + "\u001b[201~");
  h.key("\r");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!result(), "An oversized answer must not submit");
  h.key("\u007f");
  h.key("\r");
  await new Promise((resolve) => setImmediate(resolve));
  const submitted = result();
  assert.ok(submitted, "Rejected text should remain available to shorten");
  assert.equal(submitted.details.answers[0].value.length, 16000);
  assert.equal(submitted.details.answers[0].wasCustom, true);
}));

test("a refused custom answer says why until the next key", () => withQuestionnaire({}, async (h) => {
  const pending = h.run([{ id: "free", prompt: "Write", options: [] }]);
  let settled = false;
  void pending.then(() => { settled = true; });
  const reason = "Answer must be 1–16000 characters";
  const shown = (text: string) => h.render(60).some((line) => line.includes(text));
  h.key("\r");
  assert.ok(!shown(reason) && shown("Enter save"), "the editor opens with its usual hint");
  h.key(" ");
  h.key("\r");
  assert.ok(shown(reason), "a whitespace-only answer is refused with a reason");
  h.key("a");
  assert.ok(!shown(reason) && shown("Enter save"), "the next key restores the hint");
  h.key("\u001b[200~" + "x".repeat(16001) + "\u001b[201~");
  h.key("\r");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!settled, "An oversized answer must not submit");
  assert.ok(shown(reason), "an oversized answer is refused with a reason");
  for (const rows of [6, 12, 24]) {
    h.terminal.rows = rows;
    for (let width = 1; width <= 80; width++)
      for (const line of h.render(width)) assert.ok(visibleWidth(line) <= width, `${rows} rows, ${width} columns`);
  }
  h.key("\u007f");
  assert.ok(!shown(reason), "editing clears the reason");
  h.key("\u0003");
  assert.equal((await pending).details.cancelled, true);
}));

test("option-only navigation clamps and never opens free text", () => withQuestionnaire({}, async (h) => {
  const pending = h.run([{ ...question("a"), allowOther: false }]);
  h.key("\u001b[A");
  h.key("\u001b[B");
  h.key("\u001b[B");
  const rows = h.render().join("\n");
  assert.doesNotMatch(rows, /Type something else/);
  assert.match(rows, /❯ 1\. Yes/);
  h.key("\r");
  assert.deepEqual((await pending).details.answers, [
    { id: "a", value: "yes", label: "Yes", wasCustom: false },
  ]);
}));

test("Pi's real custom UI bridge tolerates abort before the factory returns", async () => {
  const controller = new AbortController();
  const added: unknown[] = [];
  const editor = { getText: () => "saved draft", setText() {} };
  const bridgeHost = {
    editor,
    editorContainer: {
      clear() {},
      addChild(value: unknown) {
        added.push(value);
      },
    },
    ui: { requestRender() {}, setFocus() {}, terminal: { rows: 30, columns: 80 } },
    keybindings: {},
    disposeActiveSelector() {},
  };
  const bridge = (InteractiveMode.prototype as unknown as { showExtensionCustom: Custom }).showExtensionCustom;
  const custom: Custom = (factory, options) =>
    bridge.call(bridgeHost, (...args) => {
      controller.abort();
      return factory(...args);
    }, options) as never;
  await withQuestionnaire({ custom }, async (h) => {
    const result = await h.run([question("a")], controller.signal);
    await Promise.resolve();
    assert.equal(result.details.cancelled, true);
    assert.equal(added.length, 1, "The cancelled questionnaire must never be attached");
    assert.equal(added[0], editor, "Cancelling restores the editor");
  });
});
test("long option lists keep the selected answer inside a bounded viewport", () => withQuestionnaire({}, async (h) => {
  const running = h.run([{ id: "long", prompt: "Choose an option", allowOther: false,
    options: Array.from({ length: 20 }, (_, i) => ({ value: String(i), label: `Option-${i}`, description: "x".repeat(100) })) }]);
  for (let i = 0; i < 20; i++) {
    const rows = h.render(80);
    assert.ok(rows.length <= viewport(h.terminal.rows), `rendered ${rows.length} rows`);
    assert.ok(rows.join("\n").includes(`❯ ${i + 1}. Option-${i}`));
    h.key("\x1b[B");
  }
  h.key("\r");
  assert.equal((await running).details.answers[0].value, "19");
}));
test("questionnaire replaces the input area with a rounded box across widths and input modes", () => withQuestionnaire({}, async (h) => {
  const running = h.run([question("a"), question("b")]);
  assert.deepEqual(h.options(), { overlay: false });
  const checkFrame = () => {
    for (const width of [1, 5, 6, 20, 80, 120]) {
      const rows = h.render(width);
      assert.ok(rows.length <= viewport(h.terminal.rows));
      assert.ok(rows.every((row: string) => visibleWidth(row) <= width));
      if (width >= 6) {
        assert.equal(rows[0], `╭${"─".repeat(width - 2)}╮`);
        assert.equal(rows.at(-1), `╰${"─".repeat(width - 2)}╯`);
        assert.ok(rows.slice(1, -1).every((row: string) => row.startsWith("│ ") && row.endsWith(" │") && visibleWidth(row) === width));
      }
    }
  };
  checkFrame();
  h.key("\x1b[B");
  h.key("\r");
  h.key("Custom 日本語 answer");
  checkFrame();
  h.key("\r");
  h.key("\r");
  checkFrame();
  h.key("\r");
  assert.equal((await running).details.cancelled, false);
}));

test("questionnaire renders model text through the terminal text policies", () => withQuestionnaire({}, async (h) => {
  const running = h.run([
    { id: "first", label: "Tab\u202eone", prompt: "Prompt\u202eone", options: [{ value: "a", label: "Answer\u202eone", description: "Detail\u202eone" }] },
    question("second"),
  ]);
  try {
    const rendered = h.render().join("\n");
    for (const text of ["Tab one", "Prompt one", "Answer one", "Detail one"]) assert.ok(rendered.includes(text));
    assert.ok(!rendered.includes("\u202e"));
    h.key("\r");
    h.key("\r");
    h.key("\r");
    assert.equal((await running).details.answers[0].label, "Answer\u202eone");
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("long tabs keep every active question and Submit visible", () => withQuestionnaire({}, async (h) => {
  const running = h.run(Array.from({ length: 6 }, (_, i) => ({
    ...question(`q${i}`), label: `Question-${i} ${"label".repeat(9)}`,
  })));
  try {
    for (let i = 0; i < 6; i++) {
      for (const width of [40, 80]) {
        const rows = h.render(width);
        assert.match(rows.join("\n"), new RegExp(`\\[ .*Question-${i}.*\\]`));
        assert.match(rows.join("\n"), /Submit/);
        assert.ok(rows.every((row: string) => visibleWidth(row) <= width));
      }
      h.key("\t");
    }
    assert.match(h.render(40).join("\n"), /\[ Submit \]/);
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("newline tab labels keep real TUI rows aligned without changing prompts or answer IDs", async () => {
  for (const width of [80, 40, 32]) {
    const writes: string[] = [];
    const terminal = {
      columns: width, rows: 24, kittyProtocolActive: false,
      write: (data: string) => { writes.push(data); },
      start() {}, stop() {}, hideCursor() {}, showCursor() {}, moveBy() {},
      clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
      setProgress() {}, async drainInput() {},
    } satisfies Terminal;
    const tui = new TuiMainScreen(terminal, false);
    let component: Component | undefined;
    const custom: Custom = (factory) => new Promise((resolve) => {
      const mounted = factory(tui, { fg: (_: string, text: string) => text } as never, {} as never, resolve);
      assert.ok(!(mounted instanceof Promise), "the questionnaire mounts synchronously");
      component = mounted;
      tui.addChild(mounted);
      tui.setFocus(mounted);
    });
    await withQuestionnaire({ custom }, async (h) => {
      const args = validateToolArguments(h.tool, {
        type: "toolCall", id: "newline-tabs", name: "questionnaire",
        arguments: { questions: [
          { ...question("first"), label: "First\n\nTwo", prompt: "Line one\nLine two" },
          question("Fallback\nID"),
        ] },
      });
      const pending = h.run(args.questions);
      try {
        assert.ok(component?.handleInput);
        const checkFrame = () => {
          tui.renderNow();
          const rows = tui.captureRenderState().previousLines.map(stripTerminalSequences);
          assert.ok(rows.every((row) => !/[\r\n]/.test(row)));
          assert.ok(rows.every((row) => visibleWidth(row) <= width));
          assert.doesNotMatch(writes.join(""), /(?<!\r)\n/);
          return rows;
        };
        const initial = checkFrame();
        assert.equal((writes.join("").match(/\n/g) ?? []).length, initial.length - 1);
        assert.equal(tui.captureRenderState().hardwareCursorRow, initial.length - 1);
        assert.match(initial[1], width >= 40
          ? /\[ First Two \]   Fallback ID   Submit/
          : /1\/3 \[ First Two \] · Submit/);
        assert.ok(initial.some((row) => row.includes("Line one") && !row.includes("Line two")));
        assert.ok(initial.some((row) => row.includes("Line two") && !row.includes("Line one")));
        writes.length = 0;
        component.handleInput("\r");
        assert.match(checkFrame()[1], width >= 40
          ? /\[ Fallback ID \]/
          : /2\/3 \[ Fallback ID \] · Submit/);
        assert.ok(writes.length > 0, "Answering must repaint the next tab");
        component.handleInput("\r");
        checkFrame();
        component.handleInput("\r");
        const result = await pending;
        assert.equal(result.details.cancelled, false);
        assert.deepEqual(result.details.answers.map((answer) => answer.id), ["first", "Fallback\nID"]);
        assert.deepEqual(JSON.parse(result.content[0].text).answers.map((answer: Answer) => answer.id), ["first", "Fallback\nID"]);
      } finally {
        component?.handleInput?.("\x1b");
        await pending;
        tui.stop();
      }
    });
  }
});

test("six-row terminals retain prompt, selection, editor and cancellation controls", () => withQuestionnaire({}, async (h) => {
  h.terminal.rows = 6;
  const running = h.run([question("small"), question("next")]);
  try {
    const check = (expected: RegExp) => {
      const rows = h.render(80);
      assert.ok(rows.length <= 3);
      assert.match(rows.join("\n"), /Choose small/);
      assert.match(stripTerminalSequences(rows.join("\n")), expected);
    };
    const initial = h.render(80).join("\n");
    assert.match(initial, /1\/3.*Submit.*Choose small/);
    assert.match(initial, /Esc cancel/);
    assert.match(initial, /❯ 1. Yes/);
    h.key("\x1b[B");
    h.key("\r");
    h.key("Draft answer");
    check(/Draft answer/);
    check(/Ctrl\+C cancel/);
    h.key("\x1b[200~\nsecond\nthird\nfourth\nfifth\nsixth\x1b[201~");
    check(/sixth/);
    for (let i = 0; i < 5; i++) h.key("\x1b[A");
    check(/Draft answer/);
    assert.ok(h.render(80).some((line: string) => line.includes("\x1b[7m")), "The editor cursor must remain visible");
    h.key("\x1b");
    h.key("\x1b[A");
    h.key("\r");
    h.key("\r");
    const review = h.render(80);
    assert.ok(review.length <= 3);
    assert.match(review.join("\n"), /Submit.*Review your answers/);
    assert.match(review.join("\n"), /Enter to submit all answers/);
    assert.match(review.join("\n"), /Esc cancel/);
  } finally {
    h.key("\x03");
    await running;
  }
}));

test("custom answer cursors survive narrow frames and short viewports", () => withQuestionnaire({}, async (h) => {
  for (const height of [6, 10, 16, 30]) {
    for (const answer of ["abcdef", "Custom 日本語 answer", "first\nsecond\nthird\nfourth\nfifth\nabcdefghijklmnopqrstuvwxyz"]) {
      h.terminal.rows = height;
      h.terminal.columns = 80;
      const pending = h.run([{ id: "free", prompt: "Write", options: [] }]);
      h.focus();
      h.key("\r");
      h.key(`\x1b[200~${answer}\x1b[201~`);
      for (const width of [7, 8, 9, 10, 11, 12, 13, 14, 20, 80]) {
        h.terminal.columns = width;
        const rows = h.render(width);
        const size = `${width} columns, ${height} rows`;
        assert.ok(rows.some((line) => line.includes(CURSOR_MARKER) && line.includes("\x1b[7m \x1b[0m")), `Both cursors must remain visible at ${size}`);
        assert.ok(rows.every((line) => visibleWidth(line) <= width), `Frame must fit at ${size}`);
        assert.ok(rows.length <= viewport(height), `Viewport must fit at ${size}`);
      }
      h.key("\r");
      assert.deepEqual((await pending).details.answers, [
        { id: "free", value: answer, label: answer, wasCustom: true },
      ]);
    }
  }
}));

test("long prompts use spare terminal rows and disclose remaining text", () => withQuestionnaire({}, async (h) => {
  const running = h.run([{ ...question("long"),
    prompt: Array.from({ length: 30 }, (_, i) => `Prompt line ${i + 1}`).join("\n"),
  }]);
  try {
    const rows = h.render(80);
    assert.match(rows.join("\n"), /Prompt line 4/);
    assert.match(rows.join("\n"), /prompt truncated/);
    assert.match(rows.join("\n"), /❯ 1. Yes/);
    assert.match(rows.join("\n"), /Esc cancel/);
    assert.ok(rows.length <= viewport(h.terminal.rows));
    h.terminal.rows = 48;
    assert.equal(h.render(80).length, 18, "the viewport stops growing at 18 rows");
    assert.deepEqual(h.render(80), rows);
    h.terminal.rows = 6;
    const compact = h.render(80);
    assert.ok(compact.length <= 3);
    assert.match(compact.join("\n"), /Prompt line 1/);
    assert.match(compact.join("\n"), /prompt truncated/);
    assert.match(compact.join("\n"), /Esc cancel/);
    const narrow = stripTerminalSequences(h.render(20).join("\n"));
    assert.match(narrow, /Prompt line 1.*…/);
    assert.match(narrow, /Esc cancel/);
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("decoration never reduces visible choices as the terminal grows", () => withQuestionnaire({}, async (h) => {
  const running = h.run([{ ...question("balance"), allowOther: false,
    options: Array.from({ length: 20 }, (_, i) => ({ value: String(i), label: `Option-${i}` })),
  }]);
  try {
    let previous = 0;
    for (let height = 6; height <= 30; height++) {
      h.terminal.rows = height;
      const rows = h.render(80);
      const count = rows.filter((line: string) => line.includes("Option-")).length;
      assert.ok(count >= previous, `Growing to ${height} rows hid choices`);
      previous = count;
      assert.ok(rows.length <= viewport(height));
      assert.match(rows.join("\n"), /Esc cancel/);
    }
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("long prompts share space with choices within the fullscreen height cap", () => withQuestionnaire({}, async (h) => {
  h.terminal.rows = 40;
  const running = h.run([{ ...question("balance"), prompt: "Prompt text ".repeat(330), allowOther: false,
    options: Array.from({ length: 20 }, (_, i) => ({ value: String(i), label: `Option-${i}` })),
  }]);
  try {
    const rows = h.render(80);
    assert.ok(rows.length <= 18);
    assert.match(rows.join("\n"), /Option-5/);
    assert.match(rows.join("\n"), /prompt truncated/);
    assert.match(rows.join("\n"), /Esc cancel/);
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("compact navigation and overflow notice leave the question text visible", () => withQuestionnaire({}, async (h) => {
  h.terminal.rows = 6;
  const running = h.run([{ ...question("database"), prompt: "Which database should this application use?" }, question("next")]);
  try {
    for (const width of [20, 34, 40, 80]) {
      const rows = h.render(width);
      const text = stripTerminalSequences(rows.join("\n"));
      assert.ok(rows.length <= 3);
      assert.match(text, /1\/3/);
      assert.match(text, /Which/);
      assert.match(text, /Esc cancel/);
      assert.ok(rows.every((row: string) => visibleWidth(row) <= width));
    }
  } finally {
    h.key("\x1b");
    await running;
  }
}));

test("frames depend only on state, not on earlier widths or selections", async () => {
  const widths = [30, 80, 47];
  const questions = [
    {
      id: "long",
      label: "Long",
      prompt: "Choose an option ".repeat(20),
      allowOther: true,
      options: Array.from({ length: 20 }, (_, i) => ({
        value: String(i),
        label: `Option-${i} ${"detail ".repeat(i % 4)}`,
        description: i % 2 ? `Because ${"reason ".repeat(i)}` : undefined,
      })),
    },
    question("second"),
  ];
  const keyAt = (step: number) => step < 20 ? "\x1b[B" : "\x1b[A";
  await withQuestionnaire({}, async (h) => {
    const mixed: string[][][] = [];
    const running = h.run(structuredClone(questions));
    try {
      for (let step = 0; step < 24; step++) {
        mixed.push(widths.map((width) => {
          const frame = h.render(width);
          assert.deepEqual(frame, h.render(width), `repeat render differed at step ${step}`);
          assert.ok(frame.every((row) => visibleWidth(row) <= width), `overflow at width ${width}`);
          return [...frame];
        }));
        h.key(keyAt(step));
      }
    } finally {
      h.key("\x1b");
      await running;
    }
    for (const [index, width] of widths.entries()) {
      const mounted = h.mounts();
      const reference = h.run(structuredClone(questions));
      try {
        assert.equal(h.mounts(), mounted + 1, "each replay renders a fresh dialog");
        for (let step = 0; step < 24; step++) {
          assert.deepEqual(mixed[step][index], h.render(width), `width ${width} drifted at step ${step}`);
          h.key(keyAt(step));
        }
      } finally {
        h.key("\x1b");
        await reference;
      }
    }
  });
});

test("the Submit tab does not accept a partially answered questionnaire", () => withQuestionnaire({}, async (h) => {
  const result = h.run([question("a"), question("b")]);
  h.key("\r");
  h.key("\t");
  h.key("\r");
  h.key("");
  assert.equal((await result).details.cancelled, true);
}));

test("the Submit tab scrolls with up and down when the summary exceeds the viewport", () => withQuestionnaire({}, async (h) => {
  const questions = Array.from({ length: 12 }, (_, i) => question(`q${i}`));
  const result = h.run(questions);
  for (let i = 0; i < questions.length; i++) h.key("\r");
  const review = () => h.render(80).join("\n");
  assert.match(review(), /Enter to submit all answers/);
  assert.doesNotMatch(review(), /q0: Yes/);
  for (let i = 0; i < 30; i++) h.key("\x1b[A");
  assert.match(review(), /q0: Yes/);
  assert.doesNotMatch(review(), /Enter to submit all answers/);
  h.key("\x1b[B");
  assert.match(review(), /q1: Yes/);
  for (let i = 0; i < 30; i++) h.key("\x1b[B");
  assert.match(review(), /Enter to submit all answers/);
  h.key("\r");
  assert.equal((await result).details.answers.length, questions.length);
}));

test("the model receives the answers as JSON text", () => withQuestionnaire({}, async (h) => {
  const result = h.run([question("a")]);
  h.key("\r");
  assert.equal((await result).content[0].text, '{"cancelled":false,"answers":[{"id":"a","value":"yes","label":"Yes","wasCustom":false}]}');
}));

test("a free-text answer reaches the model once, marked as custom", () => withQuestionnaire({}, async (h) => {
  const result = h.run([{ id: "why", prompt: "Why?", options: [] }]);
  h.key("\r");
  h.key("because");
  h.key("\r");
  const outcome = await result;
  assert.equal(outcome.content[0].text, '{"cancelled":false,"answers":[{"id":"why","value":"because","wasCustom":true}]}');
  assert.deepEqual(outcome.details.answers, [{ id: "why", value: "because", label: "because", wasCustom: true }]);
}));

test("an unchanged questionnaire reuses its frame until state, size or theme changes", async () => {
  let paints = 0;
  let color = "34";
  await withQuestionnaire({ fg: (_: string, s: string) => { paints++; return `\x1b[${color}m${s}\x1b[39m`; } }, async (h) => {
    const pending = h.run([{ ...question("a"), options: [{ value: "1", label: "One" }, { value: "2", label: "Two" }] }, question("b")]);
    try {
      const idle = (label: string, width = 60) => {
        const first = h.render(width);
        const before = paints;
        assert.equal(h.render(width), first, `${label}: same frame`);
        assert.equal(paints, before, `${label}: nothing is re-coloured`);
        return first;
      };
      const text = (lines: string[]) => stripTerminalSequences(lines.join("\n"));
      const opened = idle("opened");
      h.key("\u001b[B");
      const moved = idle("after a key");
      assert.match(text(opened), /❯ 1\. One/);
      assert.match(text(moved), /❯ 2\. Two/);
      assert.ok(idle("narrower", 40).every((line) => visibleWidth(line) === 40));
      assert.deepEqual(idle("width restored"), moved);
      h.terminal.rows = 12;
      assert.ok(idle("shorter").length < moved.length);
      h.terminal.rows = 24;
      assert.deepEqual(idle("height restored"), moved);
      color = "35";
      h.invalidate();
      assert.ok(idle("after invalidate").some((line) => line.includes("\x1b[35m❯")));
      h.key("\u001b[B");
      h.key("\r");
      h.key("x");
      const typing = h.render();
      assert.notEqual(h.render(), typing, "the editor owns the frame while typing");
      h.key("\x1b");
      assert.match(text(idle("after leaving the editor")), /❯ 3\. Type something else/);
      h.key("\t");
      h.key("\t");
      for (let press = 0; press < 5; press++) h.key("\u001b[A");
      assert.match(text(idle("review tab")), /Answer every question/);
    } finally {
      h.key("\x1b");
      await pending;
    }
  });
});

test("custom answers preserve literal paste markers inside earlier payloads", () => withQuestionnaire({}, async (h) => {
  const result = h.run([{ id: "literal", prompt: "Paste literal text", options: [] }]);
  const first = "Literal marker [paste #2] " + "a".repeat(1001);
  const second = "b".repeat(1001);
  h.key("\r");
  h.key(`\x1b[200~${first}\x1b[201~`);
  h.key(`\x1b[200~${second}\x1b[201~`);
  h.key("\r");
  assert.equal((await result).details.answers[0].value, first + second);
}));

test("styled questionnaire frames stay identical when warmed, resized and revisited", () => withQuestionnaire({
  fg: (_: string, s: string) => `\x1b[38;2;95;135;255m${s}\x1b[39m`,
}, async (h) => {
  const widths = [80, 12, 1, 37, 80];
  const questions = [{ ...question("日本語"), prompt: "Choose 日本語 👩‍💻 ".repeat(20),
    options: [{ value: "yes", label: "日本語 👩‍💻 ".repeat(10), description: "Details ".repeat(30) }] }, question("next")];
  const warmed: string[][][] = [];
  const pending = h.run(questions);
  try {
    for (const width of widths) warmed.push([0, 1, 2].map(() => [...h.render(width)]));
  } finally {
    h.key("\x1b");
    await pending;
  }
  for (const [index, width] of widths.entries()) {
    const mounted = h.mounts();
    const reference = h.run(structuredClone(questions));
    try {
      assert.equal(h.mounts(), mounted + 1, "each reference renders a fresh dialog");
      const expected = h.render(width);
      assert.ok(expected.every((line) => visibleWidth(line) <= width));
      if (width >= 7) {
        assert.match(stripTerminalSequences(expected[0]), /^╭─+╮$/);
        assert.match(stripTerminalSequences(expected.at(-1)!), /^╰─+╯$/);
        for (const line of expected.slice(1, -1)) {
          assert.match(stripTerminalSequences(line), /^│.*│$/);
          assert.equal(visibleWidth(line), width);
        }
      }
      for (const frame of warmed[index]) assert.deepEqual(frame, expected);
    } finally {
      h.key("\x1b");
      await reference;
    }
  }
}));
