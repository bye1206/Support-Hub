import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Composer } from "./Composer";
import { COMPOSER_HISTORY_LIMIT, COMPOSER_LIMIT, ComposerHistory, formatSelection, formattingShortcut, formattingTools, historyShortcut, insertComposerLink, safeComposerUrl, type FormatAction } from "./composer-formatting";
import type { KbArticle } from "./knowledge-base-model";

const area = () => screen.getByLabelText<HTMLTextAreaElement>("Текст сообщения");
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const select = (start: number, end: number) => {
  area().focus();
  area().setSelectionRange(start, end);
  fireEvent.select(area());
};
const writeDraft = (text: string, start = 0, end = text.length) => {
  fireEvent.change(area(), { target: { value: text } });
  select(start, end);
};
const switchMode = (note: boolean) => fireEvent.click(screen.getByRole("tab", { name: note ? "Внутренняя заметка" : "Публичный ответ" }));
const selectedText = () => area().value.slice(area().selectionStart, area().selectionEnd);
const setup = () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<StrictMode><Composer disabled={false} onSend={onSend} /></StrictMode>);
  return { onSend, ...view };
};

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("bounded composer history", () => {
  const snapshot = (text: string) => ({ text, start: text.length, end: text.length });

  it("groups contiguous typing and deletion, splits idle edits and commands", () => {
    const history = new ComposerHistory();
    history.record(snapshot("a"), "insertText", 0);
    history.record(snapshot("ab"), "insertText", 100);
    history.record(snapshot("abc"), "insertText", 1200);
    history.record(snapshot("ab"), "deleteContentBackward", 1300);
    history.record(snapshot("a"), "deleteContentBackward", 1400);
    expect(history.move("undo").text).toBe("abc");
    expect(history.move("undo").text).toBe("ab");
    expect(history.move("undo").text).toBe("");
    expect(history.move("redo").text).toBe("ab");
    history.record(snapshot("**ab**"));
    expect(history.canRedo).toBe(false);
    expect(history.move("undo").text).toBe("ab");
  });

  it("breaks typing groups on selection moves and keeps before/after selection", () => {
    const history = new ComposerHistory();
    history.record(snapshot("abc"), "insertText", 0);
    history.select({ start: 0, end: 2 });
    history.record({ text: "xc", start: 1, end: 1 }, "insertText", 100);
    expect(history.move("undo")).toEqual({ text: "abc", start: 0, end: 2 });
    expect(history.move("redo")).toEqual({ text: "xc", start: 1, end: 1 });
    history.breakGroup();
    history.record(snapshot("new"), "insertText", 200);
    expect(history.move("undo").text).toBe("xc");
  });

  it("caps history, rejects oversized changes and clears both stacks", () => {
    const history = new ComposerHistory();
    for (let index = 1; index <= COMPOSER_HISTORY_LIMIT + 5; index++) history.record(snapshot(String(index)));
    expect(history.record(snapshot("a".repeat(COMPOSER_LIMIT + 1)))).toBe(false);
    for (let index = 0; index < COMPOSER_HISTORY_LIMIT; index++) history.move("undo");
    expect(history.current.text).toBe("5");
    expect(history.canUndo).toBe(false);
    expect(history.move("undo").text).toBe("5");
    expect(history.canRedo).toBe(true);
    history.clear();
    expect(history.canRedo).toBe(false);
    expect(history.canUndo).toBe(false);
    expect(history.move("redo")).toEqual(snapshot(""));
  });

  it("does not record selection-only changes or merge paste with typing", () => {
    const history = new ComposerHistory();
    history.record(snapshot("a"), "insertText", 0);
    history.record(snapshot("ab"), "insertFromPaste", 20);
    history.record(snapshot("abc"), "insertText", 30);
    history.record({ text: "abc", start: 1, end: 2 });
    expect(history.move("undo").text).toBe("ab");
    expect(history.move("undo").text).toBe("a");
    expect(history.move("undo").text).toBe("");
  });

  it("recognizes physical Russian undo/redo keys without consuming AltGr or plain keys", () => {
    const base = { key: "я", code: "KeyZ", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(historyShortcut(base)).toBe("undo");
    expect(historyShortcut({ ...base, shiftKey: true })).toBe("redo");
    expect(historyShortcut({ ...base, key: "н", code: "KeyY" })).toBe("redo");
    expect(historyShortcut({ ...base, ctrlKey: false })).toBeNull();
    expect(historyShortcut({ ...base, altKey: true })).toBeNull();
  });
});

describe("Markdown selection transformations", () => {
  it.each<[FormatAction, string]>([["bold", "**word**"], ["italic", "*word*"], ["strike", "~~word~~"], ["code", "`word`"]])("wraps and toggles %s with inner and full selections", (action, expected) => {
    const edit = formatSelection("before word after", { start: 7, end: 11 }, action)!;
    expect(edit.text).toBe(`before ${expected} after`);
    expect(edit.text.slice(edit.start, edit.end)).toBe("word");
    expect(formatSelection(edit.text, edit, action)?.text).toBe("before word after");
    expect(formatSelection(expected, { start: 0, end: expected.length }, action)?.text).toBe("word");
  });

  it.each<[FormatAction, string]>([["bold", "**"], ["italic", "*"], ["strike", "~~"]])("formats and toggles each nonblank paragraph with %s", (action, marker) => {
    for (const gap of ["\n\n", "\n \t\n", "\n\n\n", "\r\n \r\n"]) {
      const selected = `one\nsoft line${gap}two`;
      const source = `before ${selected} after`;
      const edit = formatSelection(source, { start: 7, end: 7 + selected.length }, action)!;
      const expected = `${marker}one\nsoft line${marker}${gap}${marker}two${marker}`;
      expect(edit.text).toBe(`before ${expected} after`);
      expect(edit.text.slice(edit.start, edit.end)).toBe(expected);
      const removed = formatSelection(edit.text, edit, action)!;
      expect(removed.text).toBe(source);
      expect(removed.text.slice(removed.start, removed.end)).toBe(selected);
      expect(formatSelection(edit.text, { start: edit.start + marker.length, end: edit.end - marker.length }, action)?.text).toBe(source);
    }
  });

  it.each<[FormatAction, string]>([["bold", "**"], ["italic", "*"], ["strike", "~~"]])("keeps blank boundaries and uniformly toggles mixed %s paragraphs", (action, marker) => {
    const source = `\n \n  ${marker}one${marker} \n\t\n two  \n\n`;
    const expected = `\n \n  ${marker}one${marker} \n\t\n ${marker}two${marker}  \n\n`;
    const edit = formatSelection(source, { start: 0, end: source.length }, action)!;
    expect(edit.text).toBe(expected);
    expect(edit.start).toBe(0);
    expect(edit.end).toBe(expected.length);
    expect(formatSelection(edit.text, edit, action)?.text).toBe("\n \n  one \n\t\n two  \n\n");
  });

  it("checks the combined length of per-paragraph markers atomically", () => {
    const source = `${"a".repeat(4997)}\n\n${"b".repeat(4997)}`;
    expect(formatSelection(source, { start: 0, end: source.length }, "bold")).toBeNull();
    const edit = formatSelection(source, { start: 0, end: source.length }, "italic")!;
    expect(edit.text.length).toBe(COMPOSER_LIMIT);
    expect(formatSelection(edit.text, edit, "italic")?.text).toBe(source);
  });

  it.each<FormatAction>(["bold", "italic", "strike", "code", "fence", "heading", "quote", "ordered", "unordered"])("selects an editable placeholder for %s", action => {
    const edit = formatSelection("", { start: 0, end: 0 }, action)!;
    expect(edit.text.slice(edit.start, edit.end)).toMatch(/^(текст|код|Заголовок|цитата|пункт списка)$/);
    expect(formatSelection(edit.text, edit, action)?.text).toBe(edit.text.slice(edit.start, edit.end));
  });

  it("keeps whitespace outside emphasis and nests italic inside bold", () => {
    expect(formatSelection(" text ", { start: 0, end: 6 }, "bold")).toEqual({ text: " **text** ", start: 3, end: 7 });
    const edit = formatSelection("**word**", { start: 2, end: 6 }, "italic")!;
    expect(edit.text).toBe("***word***");
    expect(formatSelection(edit.text, edit, "italic")?.text).toBe("**word**");
    expect(formatSelection("word", { start: 1, end: 3 }, "italic")?.text).toBe("w*or*d");
  });

  it.each<[FormatAction, string]>([
    ["heading", "## alpha\n## beta"], ["quote", "> alpha\n> beta"],
    ["ordered", "1. alpha\n2. beta"], ["unordered", "- alpha\n- beta"],
    ["fence", "```\nalpha\nbeta\n```"],
  ])("expands partial multiline %s selections and excludes a trailing boundary", (action, expected) => {
    const source = "before\nalpha\nbeta\nafter";
    const edit = formatSelection(source, { start: 9, end: 17 }, action)!;
    expect(edit.text).toBe(`before\n${expected}\nafter`);
    expect(formatSelection(edit.text, edit, action)?.text).toBe(source);
  });

  it("normalizes list types, preserves blank lines and indentation", () => {
    const source = "- alpha\n\n  * beta\n3. gamma";
    expect(formatSelection(source, { start: 0, end: source.length }, "ordered")?.text).toBe("1. alpha\n\n  2. beta\n3. gamma");
    expect(formatSelection("## one\n### two", { start: 0, end: 14 }, "heading")?.text).toBe("one\ntwo");
  });

  it("uses collision-free inline and block code delimiters", () => {
    const inline = formatSelection("a ` b", { start: 0, end: 5 }, "code")!;
    expect(inline.text).toBe("``a ` b``");
    expect(formatSelection(inline.text, inline, "code")?.text).toBe("a ` b");
    const source = "x\n```\ny";
    const block = formatSelection(source, { start: 0, end: source.length }, "fence")!;
    expect(block.text).toBe("````\nx\n```\ny\n````");
    expect(formatSelection(block.text, block, "fence")?.text).toBe(source);
    const padded = formatSelection("`edge", { start: 0, end: 5 }, "code")!;
    expect(padded.text).toBe("`` `edge ``");
    expect(formatSelection(padded.text, padded, "code")?.text).toBe("`edge");
  });

  it("removes selected fences including language and handles a leading empty line", () => {
    expect(formatSelection("```ts\nconst x = 1;\n```", { start: 0, end: 23 }, "fence")?.text).toBe("const x = 1;");
    expect(formatSelection("\nnext", { start: 0, end: 0 }, "quote")?.text).toBe("> цитата\nnext");
  });

  it.each<FormatAction>(["bold", "italic", "strike", "code", "fence", "heading", "quote", "ordered", "unordered"])("rejects %s over the limit without truncating", action => {
    expect(formatSelection("a".repeat(COMPOSER_LIMIT), { start: 0, end: COMPOSER_LIMIT }, action)).toBeNull();
  });

  it("allows the exact limit and removing markup at the limit", () => {
    expect(formatSelection("a".repeat(9996), { start: 0, end: 9996 }, "bold")?.text.length).toBe(10000);
    expect(formatSelection(`**${"a".repeat(9996)}**`, { start: 2, end: 9998 }, "bold")?.text.length).toBe(9996);
  });

  it.each(["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,test", "vbscript:test", "file:///c:/test", "//example.test", "/relative", "https://", "https:example.test", "https://user:pass@example.test", "https://exa mple.test", "https://example.test\\path", "java\nscript:alert(1)", "https://example.test/\u0000", "mailto:"])("rejects unsafe URL %s", value => {
    expect(safeComposerUrl(value)).toBeNull();
    expect(insertComposerLink("text", { start: 0, end: 4 }, "text", value)).toBeNull();
  });

  it.each(["https://example.test/path", "http://example.test/path", "mailto:support@example.test"])("accepts safe URL %s", value => {
    expect(safeComposerUrl(value)).toBe(value);
  });

  it("escapes Markdown link labels and destination parentheses, keeping text around it", () => {
    const edit = insertComposerLink("before word after", { start: 7, end: 11 }, "[x]*", "https://example.test/(path)")!;
    expect(edit.text).toBe("before [\\[x\\]\\*](https://example.test/%28path%29) after");
    expect(edit.text.slice(edit.start, edit.end)).toBe("\\[x\\]\\*");
    expect(insertComposerLink("a".repeat(10000), { start: 0, end: 0 }, "", "https://example.test")).toBeNull();
  });
});

describe("Composer undo and redo", () => {
  const undo = () => fireEvent.keyDown(area(), { key: "z", code: "KeyZ", ctrlKey: true });
  const redo = () => fireEvent.keyDown(area(), { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });
  const beforeInput = (inputType: string, cancelable = true, target: HTMLElement = area()) => {
    const event = new InputEvent("beforeinput", { bubbles: true, cancelable, inputType });
    fireEvent(target, event);
    return event;
  };
  const input = (value: string, inputType = "insertText", start = value.length, end = start) => {
    beforeInput(inputType);
    fireEvent.input(area(), { inputType, target: { value, selectionStart: start, selectionEnd: end } });
  };

  it.each([false, true])("undoes and redoes formatting and typing with selections in note=%s", note => {
    const { onSend } = setup();
    switchMode(note);
    area().focus();
    input("h");
    input("he");
    input("hello");
    select(1, 4);
    fireEvent.click(button("Полужирный"));
    expect(area().value).toBe("h**ell**o");
    undo();
    expect(area().value).toBe("hello");
    expect(selectedText()).toBe("ell");
    expect(document.activeElement).toBe(area());
    redo();
    expect(area().value).toBe("h**ell**o");
    expect(selectedText()).toBe("ell");
    undo();
    undo();
    expect(area().value).toBe("");
    redo();
    expect(area().value).toBe("hello");
    expect(area().selectionStart).toBe(5);
    expect(area().selectionEnd).toBe(5);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([false, true])("undoes a link atomically and leaves native undo alone in link fields in note=%s", note => {
    const { onSend } = setup();
    switchMode(note);
    writeDraft("before word after", 7, 11);
    fireEvent.click(button("Ссылка"));
    for (const name of ["Текст ссылки", "URL ссылки"]) {
      const field = screen.getByLabelText<HTMLInputElement>(name);
      field.focus();
      const event = createEvent.keyDown(field, { key: "я", code: "KeyZ", metaKey: true });
      fireEvent(field, event);
      expect(event.defaultPrevented).toBe(false);
      expect(beforeInput("historyUndo", true, field).defaultPrevented).toBe(false);
      expect(area().value).toBe("before word after");
    }
    fireEvent.change(screen.getByLabelText("Текст ссылки"), { target: { value: "guide" } });
    fireEvent.change(screen.getByLabelText("URL ссылки"), { target: { value: "https://example.test/guide" } });
    fireEvent.click(button("Применить"));
    const linked = "before [guide](https://example.test/guide) after";
    expect(area().value).toBe(linked);
    undo();
    expect(area().value).toBe("before word after");
    expect(selectedText()).toBe("word");
    redo();
    expect(area().value).toBe(linked);
    expect(selectedText()).toBe("guide");
    expect(screen.queryByLabelText("URL ссылки")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("undoes replacement typing after formatting before undoing the formatting itself", () => {
    setup();
    writeDraft("hello");
    fireEvent.click(button("Полужирный"));
    input("**new**", "insertText", 5);
    undo();
    expect(area().value).toBe("**hello**");
    expect(selectedText()).toBe("hello");
    undo();
    expect(area().value).toBe("hello");
    redo();
    redo();
    expect(area().value).toBe("**new**");
    expect(area().selectionStart).toBe(5);
    expect(area().selectionEnd).toBe(5);
  });

  it("does not add an undo step for cancelled links or remove attached files on text undo", () => {
    setup();
    writeDraft("caption");
    fireEvent.drop(area().closest("section")!, { dataTransfer: { files: [new File(["x"], "keep.txt")], types: ["Files"] } });
    fireEvent.click(button("Ссылка"));
    fireEvent.click(button("Отмена"));
    undo();
    expect(area().value).toBe("");
    expect(screen.getByText("keep.txt")).toBeTruthy();
    redo();
    expect(area().value).toBe("caption");
    expect(screen.getByText("keep.txt")).toBeTruthy();
  });

  it("handles Ctrl/Meta physical Russian Z, Shift Z and Y only in textarea", () => {
    const { onSend } = setup();
    writeDraft("text");
    fireEvent.click(button("Полужирный"));
    for (const modifier of ["ctrlKey", "metaKey"]) {
      for (const redoOptions of [{ key: "Я", code: "KeyZ", shiftKey: true }, { key: "н", code: "KeyY" }]) {
        fireEvent.keyDown(area(), { key: "я", code: "KeyZ", [modifier]: true });
        expect(area().value).toBe("text");
        fireEvent.keyDown(area(), { ...redoOptions, [modifier]: true });
        expect(area().value).toBe("**text**");
      }
    }
    const outside = createEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    fireEvent(document.body, outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(area().value).toBe("**text**");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("routes cancelable native history events and fallback input events through the same stacks", () => {
    setup();
    writeDraft("text");
    fireEvent.click(button("Полужирный"));
    expect(beforeInput("historyUndo").defaultPrevented).toBe(true);
    expect(area().value).toBe("text");
    expect(beforeInput("historyRedo").defaultPrevented).toBe(true);
    expect(area().value).toBe("**text**");
    expect(beforeInput("historyUndo", false).defaultPrevented).toBe(false);
    fireEvent.input(area(), { inputType: "historyUndo", target: { value: "native stale undo" } });
    expect(area().value).toBe("text");
    fireEvent.input(area(), { inputType: "historyRedo", target: { value: "native stale redo" } });
    expect(area().value).toBe("**text**");
    undo();
    undo();
    expect(beforeInput("historyUndo").defaultPrevented).toBe(true);
    expect(area().value).toBe("");
  });

  it("keeps mode histories independent and preserves redo through preview", () => {
    setup();
    writeDraft("reply");
    fireEvent.click(button("Полужирный"));
    undo();
    switchMode(true);
    writeDraft("note");
    fireEvent.click(button("Курсив"));
    switchMode(false);
    redo();
    expect(area().value).toBe("**reply**");
    switchMode(true);
    undo();
    expect(area().value).toBe("note");
    fireEvent.click(button("Предпросмотр"));
    fireEvent.click(button("Редактор"));
    redo();
    expect(area().value).toBe("*note*");
    switchMode(false);
    expect(area().value).toBe("**reply**");
  });

  it("drops redo only on new edits, separates paste and supports touch undo buttons", () => {
    const { onSend } = setup();
    input("text");
    input("text pasted", "insertFromPaste");
    fireEvent.click(button("Отменить изменение"));
    expect(area().value).toBe("text");
    expect(button("Повторить изменение").disabled).toBe(false);
    fireEvent.click(button("Повторить изменение"));
    expect(area().value).toBe("text pasted");
    undo();
    input("text!");
    expect(button("Повторить изменение").disabled).toBe(true);
    redo();
    expect(area().value).toBe("text!");
    undo();
    expect(area().value).toBe("text");
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(["false", "reject"])("retains undo/redo on %s sends and blocks undo while sending", async result => {
    let resolve!: (sent: boolean) => void;
    let reject!: (error: Error) => void;
    const onSend = vi.fn(() => new Promise<boolean>((yes, no) => { resolve = yes; reject = no; }));
    render(<Composer disabled={false} onSend={onSend} />);
    writeDraft("draft");
    fireEvent.click(button("Полужирный"));
    undo();
    fireEvent.keyDown(area(), { key: "Enter" });
    undo();
    beforeInput("historyUndo");
    expect(area().value).toBe("draft");
    expect(button("Отменить изменение").disabled).toBe(true);
    await act(async () => { if (result === "false") resolve(false); else reject(new Error("offline")); });
    redo();
    expect(area().value).toBe("**draft**");
    undo();
    expect(area().value).toBe("draft");
    redo();
    expect(area().value).toBe("**draft**");
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("clears only the successfully sent mode including redo in note=%s", async note => {
    const { onSend } = setup();
    writeDraft("reply");
    fireEvent.click(button("Полужирный"));
    switchMode(true);
    writeDraft("note");
    fireEvent.click(button("Полужирный"));
    switchMode(note);
    undo();
    expect(button("Повторить изменение").disabled).toBe(false);
    fireEvent.keyDown(area(), { key: "Enter" });
    await waitFor(() => expect(area().value).toBe(""));
    undo();
    redo();
    beforeInput("historyUndo");
    expect(area().value).toBe("");
    expect(button("Отменить изменение").disabled).toBe(true);
    expect(button("Повторить изменение").disabled).toBe(true);
    switchMode(!note);
    undo();
    expect(area().value).toBe(note ? "reply" : "note");
    redo();
    expect(area().value).toBe(note ? "**reply**" : "**note**");
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("blocks undo while disabled, previewing or composing without losing the history", () => {
    const { onSend, rerender } = setup();
    writeDraft("text");
    fireEvent.click(button("Полужирный"));
    rerender(<StrictMode><Composer disabled onSend={onSend} /></StrictMode>);
    undo();
    beforeInput("historyUndo");
    expect(area().value).toBe("**text**");
    rerender(<StrictMode><Composer disabled={false} onSend={onSend} /></StrictMode>);
    fireEvent.click(button("Предпросмотр"));
    undo();
    expect(area().value).toBe("**text**");
    fireEvent.click(button("Редактор"));
    fireEvent.compositionStart(area());
    undo();
    expect(area().value).toBe("**text**");
    fireEvent.compositionEnd(area());
    undo();
    expect(area().value).toBe("text");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("groups IME updates into one undoable edit", () => {
    setup();
    writeDraft("before ", 7, 7);
    fireEvent.compositionStart(area());
    input("before に", "insertCompositionText");
    input("before 日本", "insertCompositionText");
    fireEvent.compositionEnd(area());
    undo();
    expect(area().value).toBe("before ");
    expect(area().selectionStart).toBe(7);
    redo();
    expect(area().value).toBe("before 日本");
  });

  it("does not record rejected formatting or rejected oversized typing", () => {
    setup();
    writeDraft("x".repeat(10000));
    fireEvent.click(button("Полужирный"));
    input("x".repeat(10001));
    undo();
    expect(area().value).toBe("");
    redo();
    expect(area().value.length).toBe(10000);
  });
});

describe("Composer formatting integration", () => {
  it.each([false, true])("places formatting below the editor without moving submit in note=%s", note => {
    setup();
    switchMode(note);
    const form = area().closest("form")!;
    const row = form.querySelector(".composer-row")!;
    const tools = screen.getByRole("group", { name: "Форматирование Markdown" });
    const submitButton = button(note ? "Добавить заметку" : "Отправить ответ");
    const follows = (first: Node, second: Node) => expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    follows(screen.getByRole("group", { name: "Режим редактора" }), row);
    follows(row, tools);
    const bottom = form.querySelector(".composer-bottom")!;
    expect(bottom.contains(tools)).toBe(true);
    expect(bottom.contains(form.querySelector(".cf-status")!)).toBe(true);
    follows(tools, form.querySelector(".cf-status")!);
    expect(row.contains(area())).toBe(true);
    expect(row.contains(submitButton)).toBe(true);
    expect(tools.contains(button("Полужирный"))).toBe(true);
    writeDraft("word");
    fireEvent.click(button("Предпросмотр"));
    follows(screen.getByRole("region", { name: "Предпросмотр сообщения" }), tools);
    fireEvent.click(button("Редактор"));
    select(0, 4);
    fireEvent.click(button("Ссылка"));
    follows(tools, screen.getByRole("group", { name: "Вставка ссылки" }));
    expect(submitButton.disabled).toBe(true);
  });

  it("keeps reply label off-screen, note warning visible and status alongside tools", () => {
    setup();
    expect(screen.queryByText("Ответ пользователю")).toBeNull();
    expect(area().getAttribute("aria-label")).toBe("Текст сообщения");
    expect(screen.getByRole("tab", { name: "Публичный ответ" })).toBeTruthy();
    const status = area().closest("form")!.querySelector(".cf-status")!;
    expect(status.textContent).toContain("Будет отправлено пользователю");
    expect(status.textContent).toContain("0/10000");
    expect(status.querySelector(".composer-kb-toggle")).toBeTruthy();
    switchMode(true);
    expect(screen.getByText("Внутренняя заметка · не отправляется пользователю")).toBeTruthy();
    expect(area().getAttribute("aria-describedby")).toBe(screen.getByText("Внутренняя заметка · не отправляется пользователю").id);
    expect(status.textContent).toContain("Только для сотрудников");
    expect(status.querySelector(".composer-kb-toggle")).toBeNull();
  });

  it("uses matching undo and redo arrows", () => {
    setup();
    expect(button("Отменить изменение").querySelector("path")?.getAttribute("d")).toBe("M9 4 4 9l5 5M4 9h11a6 6 0 0 1 6 6");
    expect(button("Повторить изменение").querySelector("path")?.getAttribute("d")).toBe("m15 4 5 5-5 5m5-5H9a6 6 0 0 0-6 6");
  });

  it.each([false, true])("exposes every non-submit tool in note=%s and restores focus/selection", note => {
    const { onSend } = setup();
    switchMode(note);
    writeDraft("hello world", 6, 11);
    for (const tool of formattingTools) {
      expect(button(tool.label).type).toBe("button");
      expect(button(tool.label).title).toContain(tool.label);
      if (tool.shortcut) expect(button(tool.label).title).toContain(tool.shortcut);
    }
    fireEvent.click(button("Полужирный"));
    expect(area().value).toBe("hello **world**");
    expect(selectedText()).toBe("world");
    expect(document.activeElement).toBe(area());
    fireEvent.click(button("Полужирный"));
    expect(area().value).toBe("hello world");
    expect(onSend).not.toHaveBeenCalled();
  });

  const shortcuts = [
    { key: "b", shiftKey: false, expected: "**word**" },
    { key: "i", shiftKey: false, expected: "*word*" },
    { key: "X", shiftKey: true, expected: "~~word~~" },
    { key: "K", shiftKey: true, expected: "```\nword\n```" },
    { key: "&", code: "Digit7", shiftKey: true, expected: "1. word" },
    { key: "*", code: "Digit8", shiftKey: true, expected: "- word" },
    { key: "(", code: "Digit9", shiftKey: true, expected: "> word" },
  ];
  it.each([false, true])("handles Ctrl and Meta shortcuts only inside the editor in note=%s", note => {
    const { onSend } = setup();
    switchMode(note);
    for (const modifier of ["ctrlKey", "metaKey"]) {
      for (const shortcut of shortcuts) {
        writeDraft("word");
        const event = createEvent.keyDown(area(), { ...shortcut, [modifier]: true });
        fireEvent(area(), event);
        expect(event.defaultPrevented).toBe(true);
        expect(area().value).toBe(shortcut.expected);
      }
      writeDraft("word");
      fireEvent.keyDown(area(), { key: "k", [modifier]: true });
      expect(screen.getByRole("group", { name: "Вставка ссылки" })).toBeTruthy();
      fireEvent.keyDown(screen.getByLabelText("Текст ссылки"), { key: "b", [modifier]: true });
      expect(area().value).toBe("word");
      fireEvent.click(button("Отмена"));
    }
    const outside = createEvent.keyDown(document.body, { key: "b", ctrlKey: true });
    fireEvent(document.body, outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(area().value).toBe("word");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("supports physical shortcuts in a Cyrillic keyboard layout", () => {
    setup();
    writeDraft("текст");
    fireEvent.keyDown(area(), { key: "и", code: "KeyB", ctrlKey: true });
    expect(area().value).toBe("**текст**");
  });

  it.each(formattingTools.filter(tool => tool.action !== "link"))("inserts and selects $label placeholders through the toolbar without sending", tool => {
    const { onSend } = setup();
    fireEvent.click(button(tool.label));
    expect(selectedText()).toMatch(/^(текст|код|Заголовок|цитата|пункт списка)$/);
    expect(document.activeElement).toBe(area());
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not intercept AltGr, plain keys or unsupported shortcuts", () => {
    setup();
    writeDraft("word");
    for (const options of [{ key: "b" }, { key: "b", ctrlKey: true, altKey: true }, { key: "p", metaKey: true }]) {
      const event = createEvent.keyDown(area(), options);
      fireEvent(area(), event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(formattingShortcut({ key: "x", code: "KeyX", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(area().value).toBe("word");
  });

  it("preserves link selection while editing fields, rejects unsafe URLs and applies on Enter without submitting", () => {
    const { onSend, container } = setup();
    writeDraft("hello world!", 6, 11);
    fireEvent.click(button("Ссылка"));
    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByLabelText("Текст ссылки"));
    expect(screen.getByLabelText<HTMLInputElement>("Текст ссылки").value).toBe("world");
    expect(area().readOnly).toBe(true);
    const url = screen.getByLabelText("URL ссылки");
    fireEvent.change(url, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(button("Применить"));
    expect(screen.getByRole("alert").textContent).toContain("безопасный URL");
    expect(area().value).toBe("hello world!");
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Текст ссылки"), { target: { value: "guide" } });
    fireEvent.change(url, { target: { value: "https://example.test/guide" } });
    fireEvent.keyDown(url, { key: "Enter" });
    expect(area().value).toBe("hello [guide](https://example.test/guide)!");
    expect(selectedText()).toBe("guide");
    expect(document.activeElement).toBe(area());
    expect(screen.queryByRole("group", { name: "Вставка ссылки" })).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not turn keyboard activation of Cancel into Apply or intercept link IME", () => {
    const { onSend } = setup();
    writeDraft("draft");
    fireEvent.click(button("Ссылка"));
    const url = screen.getByLabelText("URL ссылки");
    fireEvent.change(url, { target: { value: "https://example.test" } });
    fireEvent.keyDown(url, { key: "Enter", isComposing: true });
    expect(area().value).toBe("draft");
    const enter = createEvent.keyDown(button("Отмена"), { key: "Enter" });
    fireEvent(button("Отмена"), enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(screen.getByLabelText("URL ссылки")).toBe(url);
    fireEvent.click(button("Отмена"));
    expect(area().value).toBe("draft");
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(["Escape", "Отмена"])("cancels link via %s without altering the draft", method => {
    setup();
    writeDraft("hello", 1, 4);
    fireEvent.click(button("Ссылка"));
    fireEvent.change(screen.getByLabelText("Текст ссылки"), { target: { value: "discard" } });
    if (method === "Escape") fireEvent.keyDown(screen.getByLabelText("URL ссылки"), { key: "Escape" });
    else fireEvent.click(button(method));
    expect(area().value).toBe("hello");
    expect(selectedText()).toBe("ell");
    expect(document.activeElement).toBe(area());
  });

  it("selects link placeholder and never carries an open link into another mode", () => {
    setup();
    writeDraft("", 0, 0);
    fireEvent.click(button("Ссылка"));
    fireEvent.change(screen.getByLabelText("URL ссылки"), { target: { value: "mailto:support@example.test" } });
    fireEvent.click(button("Применить"));
    expect(selectedText()).toBe("ссылка");
    fireEvent.click(button("Ссылка"));
    switchMode(true);
    expect(screen.queryByLabelText("URL ссылки")).toBeNull();
    expect(area().value).toBe("");
    switchMode(false);
    expect(area().value).toBe("[ссылка](mailto:support@example.test)");
  });

  it.each([false, true])("renders real Markdown preview without unmounting textarea in note=%s", note => {
    setup();
    switchMode(note);
    const text = "## Title\n\n**bold** and ~~gone~~\n\n- one\n- two\n\n```ts\nconst x = 1;\n```";
    writeDraft(text, 3, 8);
    const input = area();
    fireEvent.click(button("Предпросмотр"));
    const preview = screen.getByRole("region", { name: "Предпросмотр сообщения" });
    expect(area()).toBe(input);
    expect(input.hidden).toBe(true);
    expect(within(preview).getByRole("heading").textContent).toBe("Title");
    expect(preview.querySelector("strong")?.textContent).toBe("bold");
    expect(preview.querySelector("del")?.textContent).toBe("gone");
    expect(preview.querySelectorAll("li")).toHaveLength(2);
    expect(preview.querySelector("pre code")?.textContent).toContain("const x = 1;");
    expect(button("Полужирный").disabled).toBe(true);
    if (note) expect(screen.getByText("Внутренняя заметка · не отправляется пользователю")).toBeTruthy();
    fireEvent.click(button("Редактор"));
    expect(input.hidden).toBe(false);
    expect(input.value).toBe(text);
    expect(selectedText()).toBe("Title");
    expect(document.activeElement).toBe(input);
  });

  it("shows an empty preview and keeps reply/note drafts, selection and files independent", () => {
    setup();
    fireEvent.click(button("Предпросмотр"));
    expect(screen.getByText("Здесь появится предпросмотр сообщения")).toBeTruthy();
    fireEvent.click(button("Редактор"));
    writeDraft("reply", 1, 4);
    const file = new File(["x"], "reply.txt", { type: "text/plain" });
    fireEvent.drop(area().closest("section")!, { dataTransfer: { files: [file], types: ["Files"] } });
    fireEvent.click(button("Предпросмотр"));
    switchMode(true);
    expect(area().value).toBe("");
    expect(screen.queryByText("reply.txt")).toBeNull();
    writeDraft("note", 0, 4);
    fireEvent.click(button("Курсив"));
    switchMode(false);
    expect(area().value).toBe("reply");
    expect(selectedText()).toBe("epl");
    expect(screen.getByText("reply.txt")).toBeTruthy();
    switchMode(true);
    expect(area().value).toBe("*note*");
    expect(selectedText()).toBe("note");
  });

  it.each([false, true])("sends source Markdown from preview to the correct mode note=%s", async note => {
    const { onSend } = setup();
    switchMode(note);
    writeDraft("**message**");
    fireEvent.click(button("Предпросмотр"));
    fireEvent.click(button(note ? "Добавить заметку" : "Отправить ответ"));
    await waitFor(() => expect(area().value).toBe(""));
    expect(onSend).toHaveBeenCalledWith(note ? "note" : "reply", "**message**", []);
  });

  it.each([false, true])("sends the exact whitespace-sensitive source shown in preview in note=%s", async note => {
    const { onSend } = setup();
    switchMode(note);
    const source = "    const x = 1;\n    next();\n\n";
    writeDraft(source);
    fireEvent.click(button("Предпросмотр"));
    const preview = screen.getByRole("region", { name: "Предпросмотр сообщения" });
    expect(preview.querySelector("pre code")?.textContent).toBe("const x = 1;\nnext();\n");
    fireEvent.click(button(note ? "Добавить заметку" : "Отправить ответ"));
    await waitFor(() => expect(area().value).toBe(""));
    expect(onSend).toHaveBeenCalledWith(note ? "note" : "reply", source, []);
    fireEvent.click(button("Редактор"));
    const hardBreaks = "\nline  \nnext  \n\n";
    writeDraft(hardBreaks);
    fireEvent.keyDown(area(), { key: "Enter" });
    await waitFor(() => expect(area().value).toBe(""));
    expect(onSend).toHaveBeenLastCalledWith(note ? "note" : "reply", hardBreaks, []);
  });

  it.each([false, true])("still rejects whitespace-only drafts in note=%s", note => {
    const { onSend } = setup();
    switchMode(note);
    writeDraft(" \n\t  \n");
    expect(button(note ? "Добавить заметку" : "Отправить ответ").disabled).toBe(true);
    fireEvent.keyDown(area(), { key: "Enter" });
    fireEvent.submit(area().closest("form")!);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each<[string, string, string]>([["Полужирный", "**", "strong"], ["Курсив", "*", "em"], ["Зачёркнутый", "~~", "del"]])("renders separate %s paragraphs and restores selection after toggling", (label, marker, tag) => {
    setup();
    writeDraft("one\n\n \n two");
    fireEvent.click(button(label));
    expect(area().value).toBe(`${marker}one${marker}\n\n \n ${marker}two${marker}`);
    expect(selectedText()).toBe(area().value);
    fireEvent.click(button("Предпросмотр"));
    const preview = screen.getByRole("region", { name: "Предпросмотр сообщения" });
    expect(Array.from(preview.querySelectorAll(`p > ${tag}`), element => element.textContent)).toEqual(["one", "two"]);
    fireEvent.click(button("Редактор"));
    fireEvent.click(button(label));
    expect(area().value).toBe("one\n\n \n two");
    expect(selectedText()).toBe(area().value);
    expect(document.activeElement).toBe(area());
  });

  it.each([640, 360])("declares bounded scrolling and retains draft/link controls at 360x%s", async height => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    Object.defineProperties(window, { innerWidth: { configurable: true, value: 360 }, innerHeight: { configurable: true, value: height } });
    const style = document.createElement("style");
    const { readFileSync } = await vi.importActual<{ readFileSync: (path: string, encoding: "utf8") => string }>("node:fs");
    style.textContent = readFileSync("src/ComposerFormatting.css", "utf8");
    document.head.append(style);
    try {
      render(<div className="conversation-panel"><Composer disabled={false} onSend={vi.fn()} /></div>);
      Object.defineProperty(area(), "scrollHeight", { configurable: true, value: 2000 });
      writeDraft("long line\n".repeat(100));
      const composer = area().closest<HTMLElement>(".composer")!;
      const styles = getComputedStyle(composer);
      const rules = Array.from(style.sheet!.cssRules) as CSSStyleRule[];
      const declaration = (selector: string) => rules.find(rule => rule.selectorText === selector)!.style;
      expect(declaration(".conversation-panel:has(> .composer.composer-formatting)").maxHeight).toBe("100dvh");
      expect(getComputedStyle(composer.parentElement!).minHeight).toBe("0px");
      expect(styles.minHeight).toBe("0px");
      expect(styles.flexShrink).toBe("1");
      expect(declaration(".composer.composer-formatting").maxHeight).toBe("min(60dvh, 100%)");
      expect(styles.overflowY).toBe("auto");
       expect(declaration(".composer.composer-formatting textarea").maxHeight).toBe("45dvh");
       expect(declaration(".composer-formatting .composer-bottom").flexWrap).toBe("wrap");
       expect(declaration(".composer-formatting .composer-bottom").marginTop).toBe("3px");
       expect(declaration(".composer-formatting .cf-tools").borderTop).toBe("");
       expect(declaration(".composer-formatting .cf-tools").marginTop).toBe("");
       expect(area().style.overflowY).toBe("auto");
      expect(Number.parseFloat(area().style.height)).toBeLessThanOrEqual(height * 0.45);
      fireEvent.click(button("Ссылка"));
      for (const control of [screen.getByLabelText("Текст ссылки"), screen.getByLabelText("URL ссылки"), button("Применить"), button("Отмена"), button("Отправить ответ")]) {
        expect(composer.contains(control)).toBe(true);
        expect(control.closest("form")).toBe(area().closest("form"));
      }
      fireEvent.click(button("Отмена"));
      expect(area().value).toBe("long line\n".repeat(100));
      expect(button("Отправить ответ").disabled).toBe(false);
    } finally {
      style.remove();
      Object.defineProperties(window, { innerWidth: { configurable: true, value: viewport.width }, innerHeight: { configurable: true, value: viewport.height } });
    }
  });

  it("locks disabled and in-flight editors and preserves failed sends", async () => {
    let finish!: (sent: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const view = render(<Composer disabled={false} onSend={onSend} />);
    writeDraft("draft");
    view.rerender(<Composer disabled onSend={onSend} />);
    for (const tool of formattingTools) expect(button(tool.label).disabled).toBe(true);
    fireEvent.keyDown(area(), { key: "b", ctrlKey: true });
    fireEvent.submit(area().closest("form")!);
    expect(area().value).toBe("draft");
    expect(onSend).not.toHaveBeenCalled();
    view.rerender(<Composer disabled={false} onSend={onSend} />);
    select(0, 5);
    fireEvent.keyDown(area(), { key: "Enter" });
    expect(area().readOnly).toBe(true);
    expect(area().disabled).toBe(false);
    fireEvent.keyDown(area(), { key: "b", ctrlKey: true });
    fireEvent.keyDown(area(), { key: "Enter" });
    fireEvent.submit(area().closest("form")!);
    fireEvent.click(button("Полужирный"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(area().value).toBe("draft");
    await act(async () => { finish(false); });
    expect(area().value).toBe("draft");
    expect(area().readOnly).toBe(false);
    expect(button("Полужирный").disabled).toBe(false);
    expect(document.activeElement).toBe(area());
  });

  it("blocks an open link when disabled and never implicitly submits its inputs", () => {
    const { onSend, rerender } = setup();
    writeDraft("draft");
    fireEvent.click(button("Ссылка"));
    fireEvent.change(screen.getByLabelText("URL ссылки"), { target: { value: "https://example.test" } });
    fireEvent.submit(area().closest("form")!);
    expect(onSend).not.toHaveBeenCalled();
    rerender(<StrictMode><Composer disabled onSend={onSend} /></StrictMode>);
    expect(button("Применить").disabled).toBe(true);
    fireEvent.keyDown(screen.getByLabelText("URL ссылки"), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps IME Enter, legacy 229 and Shift+Enter from sending in note=%s", async note => {
    const { onSend } = setup();
    switchMode(note);
    writeDraft("message");
    fireEvent.compositionStart(area());
    fireEvent.keyDown(area(), { key: "Enter" });
    fireEvent.keyDown(area(), { key: "b", ctrlKey: true });
    expect(area().value).toBe("message");
    fireEvent.compositionEnd(area());
    fireEvent.keyDown(area(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(area(), { key: "Enter", keyCode: 229 });
    const newline = createEvent.keyDown(area(), { key: "Enter", shiftKey: true });
    fireEvent(area(), newline);
    expect(newline.defaultPrevented).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(area(), { key: "Enter" });
    await waitFor(() => expect(area().value).toBe(""));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("reports formatting, link, typing and paste length failures without truncating drafts", () => {
    setup();
    const text = "a".repeat(10000);
    writeDraft(text);
    fireEvent.click(button("Полужирный"));
    expect(screen.getByRole("alert").textContent).toContain("10000");
    expect(area().value).toBe(text);
    expect(area().maxLength).toBe(10000);
    select(10000, 10000);
    fireEvent.click(button("Ссылка"));
    fireEvent.change(screen.getByLabelText("URL ссылки"), { target: { value: "https://example.test" } });
    fireEvent.click(button("Применить"));
    expect(screen.getByRole("alert").textContent).toContain("10000");
    expect(area().value).toBe(text);
    fireEvent.click(button("Отмена"));
    fireEvent.change(area(), { target: { value: text + "a" } });
    expect(area().value).toBe(text);
    const paste = createEvent.paste(area(), { clipboardData: { files: [], items: [], getData: () => "extra" } });
    fireEvent(area(), paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("10000");
    expect(area().value).toBe(text);
  });

  it("keeps file paste, drop and picker working with formatting and never attaches to notes", () => {
    setup();
    writeDraft("caption");
    fireEvent.click(button("Полужирный"));
    const file = new File(["x"], "paste.png", { type: "image/png" });
    fireEvent.paste(area(), { clipboardData: { files: [file], items: [] } });
    const picker = area().closest("form")!.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(picker, { target: { files: [new File(["y"], "picker.txt")] } });
    expect(screen.getByText("paste.png")).toBeTruthy();
    expect(screen.getByText("picker.txt")).toBeTruthy();
    expect(area().value).toBe("**caption**");
    switchMode(true);
    fireEvent.paste(area(), { clipboardData: { files: [file], items: [] } });
    fireEvent.drop(area().closest("section")!, { dataTransfer: { files: [file], types: ["Files"] } });
    expect(screen.queryByText("paste.png")).toBeNull();
    switchMode(false);
    expect(screen.getAllByRole("button", { name: "Убрать вложение" })).toHaveLength(2);
  });

  const article: KbArticle = { article_id: "a", title: "Guide", body: "**Knowledge**", attachments: [], folder_id: null, is_active: true, created_at: "", updated_at: "", created_by: null, updated_by: null };
  it("retains KB hints and preparation locks before formatting the inserted article", async () => {
    let finish!: (files: File[]) => void;
    render(<Composer disabled={false} onSend={vi.fn()} kbArticles={[article]} onKbArticleInsert={() => new Promise(resolve => { finish = resolve; })} />);
    writeDraft("Guide");
    fireEvent.click(screen.getByRole("option"));
    expect(button("Полужирный").disabled).toBe(true);
    fireEvent.keyDown(area(), { key: "b", ctrlKey: true });
    expect(area().value).toBe("Guide");
    await act(async () => { finish([]); });
    expect(area().value).toBe("**Knowledge**");
    select(2, 11);
    fireEvent.click(button("Полужирный"));
    expect(area().value).toBe("Knowledge");
  });

  it("makes KB insertion undoable as one text edit while preserving its attachments", async () => {
    const file = new File(["kb"], "guide.txt");
    render(<Composer disabled={false} onSend={vi.fn()} kbArticles={[article]} onKbArticleInsert={async () => [file]} />);
    writeDraft("Guide", 1, 4);
    fireEvent.click(screen.getByRole("option"));
    await waitFor(() => expect(area().value).toBe(article.body));
    fireEvent.keyDown(area(), { key: "z", ctrlKey: true });
    expect(area().value).toBe("Guide");
    expect(selectedText()).toBe("uid");
    expect(screen.getByText("guide.txt")).toBeTruthy();
    fireEvent.keyDown(area(), { key: "y", ctrlKey: true });
    expect(area().value).toBe(article.body);
    expect(screen.getByText("guide.txt")).toBeTruthy();
  });

  it("rejects oversized KB content without replacing the draft or files", async () => {
    render(<Composer disabled={false} onSend={vi.fn()} kbArticles={[{ ...article, body: "a".repeat(10001) }]} />);
    writeDraft("Guide");
    fireEvent.click(screen.getByRole("option"));
    await screen.findByRole("alert");
    expect(area().value).toBe("Guide");
    expect(screen.getByRole("alert").textContent).toContain("10000");
  });
});
