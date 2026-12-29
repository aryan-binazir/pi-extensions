import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { whileAwaitingUser } from "../prompt-wait.ts";
import { terminalLabel, terminalText } from "../terminal-text.ts";
import { installSinglePassPasteExpansion } from "../vi-mode/adapter.ts";

const parameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1, maxLength: 80 }),
      label: Type.Optional(Type.String({ maxLength: 80 })),
      prompt: Type.String({ minLength: 1, maxLength: 4000 }),
      options: Type.Array(
        Type.Object({
          value: Type.String({ maxLength: 1000 }),
          label: Type.String({ minLength: 1, maxLength: 1000 }),
          description: Type.Optional(Type.String({ maxLength: 2000 })),
        }),
        { maxItems: 20 },
      ),
      allowOther: Type.Optional(Type.Boolean()),
    }),
    { minItems: 1, maxItems: 12 },
  ),
});
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const CACHE_LIMIT = 64;
const memo = <T>(cache: Map<string, T>, key: string, build: () => T): T => {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (cache.size >= CACHE_LIMIT) cache.clear();
  const value = build();
  cache.set(key, value);
  return value;
};

interface Answer {
  id: string;
  value: string;
  label: string;
  wasCustom: boolean;
}
interface Result {
  cancelled: boolean;
  answers: Answer[];
  reason?: string;
}

export default function questionnaire(pi: ExtensionAPI) {
  let active: (() => void) | undefined;
  pi.on("session_shutdown", () => active?.());
  pi.registerTool({
    name: "questionnaire",
    label: "Questionnaire",
    description:
      "Ask the user questions with options or free text. Interactive terminal only. Multiple questions require final submission. Cancellation is explicit.",
    parameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const finish = (result: Result) => ({
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            ...result,
            answers: result.answers.map((answer) =>
              answer.wasCustom ? { id: answer.id, value: answer.value, wasCustom: true } : answer,
            ),
          }),
        }],
        details: result,
      });
      if (ctx.mode !== "tui")
        return finish({
          cancelled: true,
          answers: [],
          reason: "Interactive terminal required",
        });
      if (
        !params.questions.length ||
        new Set(params.questions.map((q) => q.id)).size !==
          params.questions.length ||
        params.questions.some(
          (q) => !q.options.length && q.allowOther === false,
        )
      ) {
        return finish({
          cancelled: true,
          answers: [],
          reason: "Questions require unique IDs and an available answer",
        });
      }
      if (signal?.aborted)
        return finish({ cancelled: true, answers: [], reason: "Aborted" });
      if (active)
        return finish({
          cancelled: true,
          answers: [],
          reason: "A questionnaire is already active",
        });
      let cancel = () => {};
      let restoreDraft = () => {};
      let retired = false;
      active = () => {
        if (retired) return;
        cancel();
        restoreDraft();
        retired = true;
      };
      try {
        const ui = ctx.ui;
        const savedDraft = ui.getEditorText();
        let restored = false;
        restoreDraft = () => {
          if (retired || restored) return;
          restored = true;
          if (ui.getEditorText() === savedDraft) return;
          if (savedDraft && ui.pasteToEditor && savedDraft.search(CONTROL_CHARS) < 0) {
            ui.setEditorText("");
            try {
              ui.pasteToEditor(savedDraft);
            } catch {
              ui.setEditorText(savedDraft);
            }
            if (ui.getEditorText() !== savedDraft) ui.setEditorText(savedDraft);
          } else ui.setEditorText(savedDraft);
        };
        const result = await whileAwaitingUser(ui, () => ui.custom<Result>(
          (tui, theme, _keys, done) => {
            const dialog = createDialog(params.questions, done);
            cancel = dialog.abort;
            signal?.addEventListener("abort", cancel, { once: true });
            if (signal?.aborted) cancel();
            return dialog.mount(tui, theme);
          },
          { overlay: false },
        ));
        return finish(
          result ?? { cancelled: true, answers: [], reason: "UI closed" },
        );
      } catch (error) {
        return finish({
          cancelled: true,
          answers: [],
          reason: error instanceof Error ? error.message : "UI failed",
        });
      } finally {
        restoreDraft();
        signal?.removeEventListener("abort", cancel);
        active = undefined;
      }
    },
  });
}

function createDialog(questions: Static<typeof parameters>["questions"], done: (result: Result) => void) {
  const answers = new Map<string, { answer: Answer; display: string }>();
  let settled = false;
  let tab = 0;
  let selected = 0;
  let reviewScroll = 0;
  let editing = false;
  let refused = false;

  const canSubmit = () => answers.size === questions.length;
  const settle = (cancelled: boolean, reason?: string) => {
    if (settled || (!cancelled && !canSubmit())) return;
    settled = true;
    done({
      cancelled,
      answers: cancelled ? [] : questions.map(({ id }) => answers.get(id)!.answer),
      ...(reason ? { reason } : {}),
    });
  };
  const moveTab = (direction: -1 | 1) => {
    if (questions.length === 1) return;
    const count = questions.length + 1;
    tab = (tab + direction + count) % count;
    selected = 0;
    reviewScroll = 0;
  };

  return {
    abort: () => settle(true, "Aborted or session ended"),
    mount(tui: TUI, theme: Theme) {
      const labels = questions.map((item) =>
        terminalLabel(item.label || item.id),
      );
      const tabLabel = (index: number) =>
        `${answers.has(questions[index].id) ? "✓ " : ""}${labels[index]}`;
      const bodies: {
        prompt: string;
        optionRows: { suffix: string; description?: string }[];
      }[] = [];
      const bodyFor = (index: number) => {
        const cached = bodies[index];
        if (cached) return cached;
        const item = questions[index];
        const optionRows = item.options.map((option, i) => ({
          suffix: ` ${i + 1}. ${terminalText(option.label)}`,
          description: option.description
            ? `     ${terminalText(option.description)}`
            : undefined,
        }));
        if (item.allowOther !== false)
          optionRows.push({
            suffix: ` ${item.options.length + 1}. Type something else`,
            description: undefined,
          });
        return (bodies[index] = { prompt: terminalText(item.prompt), optionRows });
      };
      const wrapCache = new Map<string, string[]>();
      const truncCache = new Map<string, string>();
      const clipCache = new Map<string, string>();
      const headerCache = new Map<string, string>();
      let cachedWidth = -1;
      let lastFrame: string[] | undefined;
      let frameRows = -1;
      const editor = new Editor(tui, {
        borderColor: (s) => theme.fg("border", s),
        selectList: {
          selectedPrefix: (s) => s,
          selectedText: (s) => s,
          description: (s) => s,
          scrollInfo: (s) => s,
          noMatch: (s) => s,
        },
      });
      installSinglePassPasteExpansion(editor);

      const save = (choice: string | Pick<Answer, "value" | "label">) => {
        const { id } = questions[tab];
        const wasCustom = typeof choice === "string";
        const { value, label } = wasCustom ? { value: choice, label: choice } : choice;
        answers.set(id, { answer: { id, value, label, wasCustom }, display: terminalText(label) });
        if (wasCustom) {
          editing = false;
          editor.setText("");
        }
        if (questions.length === 1) settle(false);
        else moveTab(1);
        tui.requestRender();
      };
      editor.onSubmit = (value) => {
        if (settled || !questions[tab]) return;
        lastFrame = undefined;
        if (!value.trim() || value.length > 16000) {
          refused = true;
          editor.setText(value);
          tui.requestRender();
          return;
        }
        save(value);
      };
      return {
        get focused() { return editor.focused; },
        set focused(value: boolean) { editor.focused = value; },
        invalidate() { lastFrame = undefined; editor.invalidate(); },
        handleInput(data: string) {
          if (settled) return;
          lastFrame = undefined;
          refused = false;
          if (matchesKey(data, "ctrl+c") || (!editing && matchesKey(data, "escape"))) {
            settle(true);
            return;
          }
          if (editing) {
            if (matchesKey(data, "escape")) {
              editing = false;
              editor.setText("");
            } else editor.handleInput(data);
            tui.requestRender();
            return;
          }
          const q = questions[tab];
          if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
            moveTab(-1);
          } else if (matchesKey(data, "right") || matchesKey(data, "tab")) {
            moveTab(1);
          } else if (!q) {
            if (matchesKey(data, "up")) reviewScroll++;
            if (matchesKey(data, "down")) reviewScroll = Math.max(0, reviewScroll - 1);
            if (matchesKey(data, "enter")) settle(false);
          } else {
            const count = bodyFor(tab).optionRows.length;
            if (matchesKey(data, "up")) selected = Math.max(0, selected - 1);
            if (matchesKey(data, "down")) selected = Math.min(count - 1, selected + 1);
            if (matchesKey(data, "enter")) {
              const option = q.options[selected];
              if (option) save(option);
              else editing = true;
            }
          }
          tui.requestRender();
        },
        render(width: number) {
          const w = Math.max(1, width - 4);
          const rows = tui.terminal?.rows ?? 24;
          if (lastFrame && cachedWidth === width && frameRows === rows) return lastFrame;
          const minViewportRows = 3;
          const maxViewportRows = 18;
          const reservedDockRows = 5;
          const height = Math.max(minViewportRows, Math.min(maxViewportRows, rows - reservedDockRows));
          const showHeader = height >= 4;
          const decorationRows = Math.min(4, Math.max(0, height - 9));
          const budget = height - 1 - (showHeader ? 1 : 0) - decorationRows;
          if (cachedWidth !== width) {
            cachedWidth = width;
            wrapCache.clear();
            truncCache.clear();
            clipCache.clear();
            headerCache.clear();
          }
          const wrap = (text: string) =>
            memo(wrapCache, text, () => wrapTextWithAnsi(text, w));
          const fit = (line: string) =>
            memo(truncCache, line, () => truncateToWidth(line, width));
          const q = questions[tab];
          const view = q ? bodyFor(tab) : undefined;
          let header: string;
          if (questions.length > 1) {
            const tabs = questions.map((_, i) => {
              const label = tabLabel(i);
              return theme.fg(tab === i ? "accent" : "muted", tab === i ? `[ ${label} ]` : label);
            });
            tabs.push(theme.fg(q ? "muted" : "accent", q ? "Submit" : "[ Submit ]"));
            header = tabs.join("   ");
          } else header = theme.fg("border", "Question");
          if (
            questions.length > 1 &&
            memo(headerCache, header, () => truncateToWidth(header, w)) !== header
          ) {
            const position = `${tab + 1}/${questions.length + 1}`;
            const suffix = q ? " · Submit" : "";
            const label = q ? tabLabel(tab) : "Submit";
            const labelWidth = w - position.length - suffix.length - 5;
            const activeLabel = truncateToWidth(label, Math.max(1, labelWidth), "…");
            header = labelWidth < 2
              ? theme.fg("border", `${position} Submit`)
              : `${position} ${theme.fg("border", `[ ${activeLabel} ]`)}${suffix}`;
          }
          const promptPrefix = !showHeader && questions.length > 1
            ? (q ? `${tab + 1}/${questions.length + 1} ${w >= 28 ? "Submit" : "S"} | ` : "[ Submit ] ") : "";
          const prompt = promptPrefix + (view ? view.prompt : "Review your answers");
          const editorRows = editing ? editor.render(Math.max(3, w)) : [];
          const wrappedPrompt = wrap(prompt);
          const content: string[] = [];
          let focusRow = 0;
          if (view && !editing) {
            const optionRows = view.optionRows;
            for (let i = 0; i < optionRows.length; i++) {
              const option = optionRows[i];
              if (selected === i) focusRow = content.length;
              const color = selected === i ? "border" : "text";
              content.push(...wrap(
                theme.fg(color, `${selected === i ? "❯" : " "}${option.suffix}`),
              ));
              if (option.description) content.push(...wrap(
                theme.fg("muted", option.description),
              ));
              if (i >= selected && content.length >= focusRow + budget) break;
            }
          } else if (!view) {
            for (let i = 0; i < questions.length; i++) content.push(...wrap(
              `${labels[i]}: ${answers.get(questions[i].id)?.display ?? "(unanswered)"}`,
            ));
            content.push(theme.fg("border", canSubmit()
              ? "Enter to submit all answers" : "Answer every question before submitting"));
            focusRow = content.length - 1;
          }
          const promptLimit = Math.max(1, budget - Math.min(editing ? editorRows.length : Math.min(content.length, Math.ceil(budget / 2)), budget - 1));
          const promptRows = wrappedPrompt.slice(0, promptLimit);
          if (wrappedPrompt.length > promptRows.length) {
            const indicator = w - promptPrefix.length >= 32 ? " … [prompt truncated]" : "…";
            const last = promptRows.length - 1;
            promptRows[last] = `${truncateToWidth(promptRows[last], Math.max(0, w - indicator.length), "")}${indicator}`;
          }
          const available = Math.max(1, budget - promptRows.length);
          if (!view) reviewScroll = Math.min(reviewScroll, Math.max(0, content.length - available));
          const start = Math.max(0, Math.min(focusRow, content.length - available) - reviewScroll);
          let body = content.slice(start, start + available);
          if (editing) {
            const editorBody = editorRows.length > available ? editorRows.slice(1, -1) : editorRows;
            const reverseVideoCursor = "\x1b[7m";
            const cursorRow = Math.max(0, editorBody.findIndex((line) => line.includes(reverseVideoCursor)));
            const editorStart = Math.max(0, Math.min(cursorRow, editorBody.length - available));
            body = editorBody.slice(editorStart, editorStart + available);
          }
          const hint = refused
            ? "Answer must be 1–16000 characters"
            : editing
            ? "Ctrl+C cancel · Esc back · Enter save"
            : `Esc cancel · ↑↓ choose · Enter select${questions.length > 1 ? " · Tab next" : ""}`;
          const framed = decorationRows >= 2;
          const blue = (text: string) => theme.fg("border", text);
          const edge = (left: string, right: string) => blue(`${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
          const frame = (line: string) => {
            if (!framed) return fit(` ${line}`);
            const clipped = memo(clipCache, line, () => truncateToWidth(line, w));
            return fit(`${blue("│")} ${clipped}${" ".repeat(Math.max(0, w - visibleWidth(clipped)))} ${blue("│")}`);
          };
          const lines = [
            ...(framed ? [fit(edge("╭", "╮"))] : decorationRows >= 1 ? [fit(theme.fg("borderMuted", "─".repeat(width)))] : []),
            ...[
              ...(showHeader ? [header] : []),
              ...(decorationRows >= 3 ? [""] : []),
              ...promptRows,
              ...(decorationRows >= 4 ? [""] : []),
              ...body,
              theme.fg(refused ? "warning" : "dim", hint),
            ].map(frame),
            ...(framed ? [fit(edge("╰", "╯"))] : []),
          ];
          lastFrame = editing ? undefined : lines;
          frameRows = rows;
          return lines;
        },
      };
    },
  };
}
