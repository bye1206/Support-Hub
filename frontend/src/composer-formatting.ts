export const COMPOSER_LIMIT = 10000;
export const COMPOSER_LIMIT_MESSAGE = "Не более 10000 символов. Сократите текст, чтобы добавить форматирование.";

export type TextSelection = { start: number; end: number };
export type FormattingEdit = TextSelection & { text: string };
export type FormatAction = "bold" | "italic" | "strike" | "heading" | "code" | "fence" | "quote" | "ordered" | "unordered";

export const formattingTools: { action: FormatAction | "link"; label: string; icon: string; shortcut?: string }[] = [
  { action: "bold", label: "Полужирный", icon: "B", shortcut: "B" },
  { action: "italic", label: "Курсив", icon: "I", shortcut: "I" },
  { action: "strike", label: "Зачёркнутый", icon: "S", shortcut: "Shift+X" },
  { action: "heading", label: "Заголовок", icon: "H" },
  { action: "link", label: "Ссылка", icon: "link", shortcut: "K" },
  { action: "code", label: "Код в строке", icon: "<>" },
  { action: "fence", label: "Блок кода", icon: "{ }", shortcut: "Shift+K" },
  { action: "quote", label: "Цитата", icon: "quote", shortcut: "Shift+9" },
  { action: "ordered", label: "Нумерованный список", icon: "ordered", shortcut: "Shift+7" },
  { action: "unordered", label: "Маркированный список", icon: "unordered", shortcut: "Shift+8" },
];

export function formattingShortcut(event: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): FormatAction | "link" | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = /^Key[BIXK]$/.test(event.code) ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
  if (!event.shiftKey) return ({ b: "bold", i: "italic", k: "link" } as const)[key as "b" | "i" | "k"] ?? null;
  if (key === "x") return "strike";
  if (key === "k") return "fence";
  if (event.code === "Digit7" || key === "7" || key === "&") return "ordered";
  if (event.code === "Digit8" || key === "8" || key === "*") return "unordered";
  if (event.code === "Digit9" || key === "9" || key === "(") return "quote";
  return null;
}

export const COMPOSER_HISTORY_LIMIT = 100;
export type HistoryDirection = "undo" | "redo";
type HistoryEntry = { before: FormattingEdit; after: FormattingEdit };

export function historyShortcut(event: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): HistoryDirection | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = /^Key[ZY]$/.test(event.code) ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  return key === "y" && !event.shiftKey ? "redo" : null;
}

export class ComposerHistory {
  current: FormattingEdit = { text: "", start: 0, end: 0 };
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private group: { kind: string; time: number } | null = null;

  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }

  breakGroup() {
    this.group = null;
  }

  select(selection: TextSelection) {
    const next = bounds(this.current.text, selection);
    if (this.group?.kind !== "composition" && (next.start !== this.current.start || next.end !== this.current.end)) this.breakGroup();
    this.current = { ...this.current, ...next };
  }

  record(next: FormattingEdit, kind = "command", time = Date.now()) {
    if (next.text.length > COMPOSER_LIMIT) return false;
    const after = { text: next.text, ...bounds(next.text, next) };
    if (after.text === this.current.text) {
      this.select(after);
      return true;
    }
    const last = this.past.at(-1);
    const grouping = ["insertText", "deleteContentBackward", "deleteContentForward", "composition"].includes(kind);
    const contiguous = last?.after.start === this.current.start && last?.after.end === this.current.end;
    if (grouping && last && this.group?.kind === kind && (kind === "composition" || (contiguous && time - this.group.time < 1000))) {
      last.after = after;
    } else {
      this.past.push({ before: { ...this.current }, after });
      if (this.past.length > COMPOSER_HISTORY_LIMIT) this.past.shift();
    }
    this.future = [];
    this.current = after;
    this.group = grouping ? { kind, time } : null;
    return true;
  }

  move(direction: HistoryDirection): FormattingEdit {
    this.breakGroup();
    const source = direction === "undo" ? this.past : this.future;
    const destination = direction === "undo" ? this.future : this.past;
    const entry = source.pop();
    if (entry) {
      destination.push(entry);
      this.current = { ...(direction === "undo" ? entry.before : entry.after) };
    }
    return { ...this.current };
  }

  clear() {
    this.current = { text: "", start: 0, end: 0 };
    this.past = [];
    this.future = [];
    this.breakGroup();
  }
}

function replace(text: string, start: number, end: number, value: string, selectionStart = 0, selectionEnd = value.length): FormattingEdit | null {
  const next = text.slice(0, start) + value + text.slice(end);
  return next.length <= COMPOSER_LIMIT ? { text: next, start: start + selectionStart, end: start + selectionEnd } : null;
}

function bounds(text: string, selection: TextSelection): TextSelection {
  const start = Math.max(0, Math.min(text.length, selection.start));
  return { start, end: Math.max(start, Math.min(text.length, selection.end)) };
}

function lineBounds(text: string, start: number, end: number): TextSelection {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const newline = text.indexOf("\n", last);
  return { start: start === 0 ? 0 : from, end: newline < 0 ? text.length : newline };
}

function inline(text: string, start: number, end: number, marker: string, placeholder: string): FormattingEdit | null {
  const selected = text.slice(start, end);
  const italicAround = marker !== "*" || ((text.slice(0, start).match(/\*+$/)?.[0].length ?? 0) % 2 === 1 && (text.slice(end).match(/^\*+/)?.[0].length ?? 0) % 2 === 1);
  const italicInside = marker !== "*" || ((selected.match(/^\*+/)?.[0].length ?? 0) % 2 === 1 && (selected.match(/\*+$/)?.[0].length ?? 0) % 2 === 1);
  const surrounded = italicAround && start >= marker.length && text.slice(start - marker.length, start) === marker && text.slice(end, end + marker.length) === marker;
  if (/\r?\n[\t ]*\r?\n/.test(selected) && selected.trim()) {
    const from = surrounded ? start - marker.length : start;
    const to = surrounded ? end + marker.length : end;
    const parts = text.slice(from, to).split(/((?:\r?\n[\t ]*)+\r?\n)/);
    const edits = parts.map(part => part.trim()
      ? inline(part, part.length - part.trimStart().length, part.trimEnd().length, marker, placeholder)
      : { text: part, start: 0, end: part.length });
    if (edits.some(edit => !edit)) return null;
    const remove = edits.every((edit, index) => !parts[index].trim() || edit!.text.length < parts[index].length);
    const value = edits.map((edit, index) => !remove && edit!.text.length < parts[index].length ? parts[index] : edit!.text).join("");
    return replace(text, from, to, value);
  }
  if (surrounded) {
    return replace(text, start - marker.length, end + marker.length, selected);
  }
  if (italicInside && selected.length >= marker.length * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    return replace(text, start, end, selected.slice(marker.length, -marker.length));
  }
  const leading = selected.match(/^\s*/)?.[0] ?? "";
  const trailing = selected.trim() ? selected.match(/\s*$/)?.[0] ?? "" : "";
  const content = selected.trim() || placeholder;
  const value = leading + marker + content + marker + trailing;
  const from = leading.length + marker.length;
  return replace(text, start, end, value, from, from + content.length);
}

export function formatSelection(text: string, selection: TextSelection, action: FormatAction): FormattingEdit | null {
  const { start, end } = bounds(text, selection);
  if (action === "bold") return inline(text, start, end, "**", "текст");
  if (action === "italic") return inline(text, start, end, "*", "текст");
  if (action === "strike") return inline(text, start, end, "~~", "текст");
  if (action === "code") {
    const selected = text.slice(start, end);
    const before = text.slice(0, start).match(/(`+)( ?)$/);
    const after = text.slice(end).match(/^( ?)(`+)/);
    if (before && after && before[1] === after[2] && before[2] === after[1]) {
      return replace(text, start - before[0].length, end + after[0].length, selected);
    }
    const wrapped = selected.match(/^(`+)([\s\S]*?)\1$/);
    if (wrapped && !wrapped[2].startsWith("`") && !wrapped[2].endsWith("`")) {
      const content = wrapped[2].startsWith(" ") && wrapped[2].endsWith(" ") && wrapped[2].trim() ? wrapped[2].slice(1, -1) : wrapped[2];
      return replace(text, start, end, content);
    }
    const content = selected || "код";
    const marker = "`".repeat(Math.max(0, ...Array.from(content.matchAll(/`+/g), match => match[0].length)) + 1);
    const padding = /^[` ]|[` ]$/.test(content) ? " " : "";
    const from = marker.length + padding.length;
    return replace(text, start, end, marker + padding + content + padding + marker, from, from + content.length);
  }
  const range = lineBounds(text, start, end);
  const selected = text.slice(range.start, range.end);
  if (action === "fence") {
    const wrapped = selected.match(/^(`{3,})[^\n`]*\n([\s\S]*?)\n\1$/);
    if (wrapped) return replace(text, range.start, range.end, wrapped[2]);
    const before = text.slice(0, range.start).match(/(^|\n)(`{3,})[^\n`]*\n$/);
    const after = text.slice(range.end).match(/^\n(`{3,})(?=\n|$)/);
    if (before && after && before[2] === after[1]) {
      return replace(text, range.start - before[0].length + before[1].length, range.end + after[0].length, selected);
    }
    const content = selected || "код";
    const marker = "`".repeat(Math.max(2, ...Array.from(content.matchAll(/`+/g), match => match[0].length)) + 1);
    const prefix = marker + "\n";
    return replace(text, range.start, range.end, prefix + content + "\n" + marker, prefix.length, prefix.length + content.length);
  }
  const patterns = { heading: /^#{1,6}\s+/, quote: /^>\s?/, ordered: /^\d+[.)]\s+/, unordered: /^[-+*]\s+/ };
  const pattern = patterns[action];
  const lines = (selected || (action === "heading" ? "Заголовок" : action === "quote" ? "цитата" : "пункт списка")).split("\n");
  const remove = lines.every(line => !line.trim() || pattern.test(line.trimStart()));
  let number = 0;
  const changed = lines.map(line => {
    const indent = line.match(/^\s*/)?.[0] ?? "";
    const body = line.slice(indent.length);
    if (!body) return line;
    if (remove) return indent + body.replace(pattern, "");
    const prefix = action === "heading" ? "## " : action === "quote" ? "> " : action === "ordered" ? `${++number}. ` : "- ";
    const clean = action === "ordered" || action === "unordered" ? body.replace(/^(?:\d+[.)]|[-+*])\s+/, "") : body.replace(pattern, "");
    return indent + prefix + clean;
  }).join("\n");
  const placeholderStart = !selected ? changed.length - lines[0].length : 0;
  return replace(text, range.start, range.end, changed, placeholderStart);
}

export function safeComposerUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /[\s\\<>]/.test(trimmed) || Array.from(trimmed).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      if (!/^https?:\/\//i.test(trimmed) || !url.hostname || url.username || url.password) return null;
    } else if (url.protocol !== "mailto:" || !/^[^@?]+@[^@?]+$/.test(url.pathname)) return null;
    return url.href.replace(/[()]/g, char => char === "(" ? "%28" : "%29");
  } catch {
    return null;
  }
}

export function insertComposerLink(text: string, selection: TextSelection, label: string, url: string): FormattingEdit | null {
  const safe = safeComposerUrl(url);
  if (!safe) return null;
  const { start, end } = bounds(text, selection);
  const caption = (label.trim() || "ссылка").replace(/\s+/g, " ").replace(/[\\`*_[\]<>!]/g, "\\$&");
  return replace(text, start, end, `[${caption}](${safe})`, 1, 1 + caption.length);
}
