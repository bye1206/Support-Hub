import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { clipboardFiles, stripKbAttachmentReferences, type KbArticle } from "./knowledge-base-model";
import MessageMarkdown from "./MessageMarkdown";
import { COMPOSER_LIMIT, COMPOSER_LIMIT_MESSAGE, ComposerHistory, formatSelection, formattingShortcut, formattingTools, historyShortcut, insertComposerLink, safeComposerUrl, type FormatAction, type FormattingEdit, type HistoryDirection, type TextSelection } from "./composer-formatting";
import "./ComposerFormatting.css";

type Mode = "reply" | "note";
type Draft = { text: string; files: File[] };

type Props = {
  disabled: boolean;
  // Return true when the message actually went through — the draft is
  // cleared only then.
  onSend: (mode: Mode, text: string, files: File[]) => Promise<boolean>;
  dropZoneRef?: RefObject<HTMLElement>;
  // Owner (2026-11-23, plan item 8): knowledge base articles for the
  // auto-reply insert and the typing hints.
  kbArticles?: KbArticle[];
  onKbArticleInsert?: (article: KbArticle, signal: AbortSignal) => Promise<File[]>;
};

// Owns its own draft state (decomposition round 2026-11-17): typing used to
// re-render the whole App (queue of ~200 rows, all modals) per keystroke.
function ComposerImpl({
  disabled,
  onSend,
  dropZoneRef,
  kbArticles = [],
  onKbArticleInsert,
}: Props) {
  const [mode, setMode] = useState<Mode>("reply");
  const [drafts, setDrafts] = useState<Record<Mode, Draft>>({
    reply: { text: "", files: [] },
    note: { text: "", files: [] },
  });
  const { text, files } = drafts[mode];
  const [dragOver, setDragOver] = useState(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const preparation = useRef<AbortController | null>(null);
  const [draftError, setDraftError] = useState("");
  const [hintsDismissed, setHintsDismissed] = useState(false);
  const [preview, setPreview] = useState(false);
  const [formattingError, setFormattingError] = useState("");
  const [link, setLink] = useState<(TextSelection & { label: string; url: string; source: string }) | null>(null);
  const selections = useRef<Record<Mode, TextSelection>>({ reply: { start: 0, end: 0 }, note: { start: 0, end: 0 } });
  const [histories] = useState(() => ({ reply: new ComposerHistory(), note: new ComposerHistory() }));
  const pendingSelection = useRef<(TextSelection & { focus: boolean }) | null>(null);
  const composing = useRef(false);
  const editorId = useId();
  const locked = disabled || sending || preparing;
  const sectionRef = useRef<HTMLElement>(null);
  const acceptsFiles = useRef(false);
  acceptsFiles.current = !locked && mode === "reply";
  const addFiles = (outgoing: File[]) => {
    if (!acceptsFiles.current || sendingRef.current || preparation.current) return;
    setDrafts((prev) => ({
      ...prev,
      reply: { ...prev.reply, files: [...prev.reply.files, ...outgoing] },
    }));
  };
  const changeMode = (next: Mode) => {
    if (next === mode || sendingRef.current) return;
    preparation.current?.abort();
    preparation.current = null;
    setPreparing(false);
    setDraftError("");
    rememberSelection();
    histories[mode].breakGroup();
    histories[next].breakGroup();
    pendingSelection.current = { ...selections.current[next], focus: false };
    setLink(null);
    setFormattingError("");
    setPreview(false);
    composing.current = false;
    setMode(next);
  };
  useEffect(() => () => {
    preparation.current?.abort();
    preparation.current = null;
  }, []);
  useEffect(() => {
    if (!disabled) return;
    preparation.current?.abort();
    preparation.current = null;
    setPreparing(false);
  }, [disabled]);
  // Owner (2026-11-23, plan item 8): typing hints from the knowledge base.
  // The toggle is personal and survives reloads (localStorage).
  const [hintsOff, setHintsOff] = useState(() => {
    try {
      return localStorage.getItem("sh-kb-hints-off") === "1";
    } catch {
      return false;
    }
  });
  const toggleHints = () => {
    setHintsOff((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("sh-kb-hints-off", next ? "1" : "0");
      } catch {
        // storage unavailable — the toggle still works for the session
      }
      return next;
    });
  };
  const needle = text.trim().toLowerCase();
  const suggestions =
    !hintsOff && !hintsDismissed && mode === "reply" && !locked && needle.length >= 2
      ? kbArticles
          .filter(
            (article) =>
              article.title.toLowerCase().includes(needle) ||
              article.body.toLowerCase().includes(needle),
          )
          .slice(0, 4)
      : [];
  // Owner (2026-11-18): Telegram-style input — starts pill-narrow, grows
  // upward while typing up to ~half the screen, then scrolls its contents.
  // The scrollbar appears ONLY once the cap is reached.
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rememberSelection = () => {
    const area = areaRef.current;
    if (area && !preview && !link) {
      selections.current[mode] = { start: area.selectionStart, end: area.selectionEnd };
      histories[mode].select(selections.current[mode]);
    }
    return selections.current[mode];
  };
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    const area = areaRef.current;
    if (!selection || !area || preview) return;
    pendingSelection.current = null;
    area.setSelectionRange(selection.start, selection.end);
    selections.current[mode] = { start: area.selectionStart, end: area.selectionEnd };
    if (selection.focus && !locked) area.focus({ preventScroll: true });
  });
  const restoreHistory = (direction: HistoryDirection) => {
    if (locked || sendingRef.current || preparation.current || preview || link || composing.current) return;
    const edit = histories[mode].move(direction);
    pendingSelection.current = { start: edit.start, end: edit.end, focus: true };
    setDrafts(prev => ({ ...prev, [mode]: { ...prev[mode], text: edit.text } }));
    setFormattingError("");
    setDraftError("");
    setHintsDismissed(true);
  };
  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const beforeInput = (event: InputEvent) => {
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        if (event.cancelable) {
          event.preventDefault();
          if (!event.isComposing) restoreHistory(event.inputType === "historyUndo" ? "undo" : "redo");
        }
      } else rememberSelection();
    };
    area.addEventListener("beforeinput", beforeInput);
    return () => area.removeEventListener("beforeinput", beforeInput);
  });
  const applyEdit = (edit: FormattingEdit | null) => {
    if (locked || sendingRef.current || preparation.current || preview) return false;
    if (!edit) {
      setFormattingError(COMPOSER_LIMIT_MESSAGE);
      return false;
    }
    histories[mode].select(link ?? rememberSelection());
    histories[mode].record(edit);
    pendingSelection.current = { start: edit.start, end: edit.end, focus: true };
    setDrafts(prev => ({ ...prev, [mode]: { ...prev[mode], text: edit.text } }));
    setFormattingError("");
    setDraftError("");
    setHintsDismissed(true);
    return true;
  };
  const format = (action: FormatAction | "link") => {
    if (locked || sendingRef.current || preparation.current || preview || link || composing.current) return;
    const selection = rememberSelection();
    setFormattingError("");
    if (action === "link") {
      histories[mode].breakGroup();
      setLink({ ...selection, label: text.slice(selection.start, selection.end), url: "", source: text });
    } else applyEdit(formatSelection(text, selection, action));
  };
  const cancelLink = () => {
    if (link) pendingSelection.current = { start: link.start, end: link.end, focus: true };
    setLink(null);
    setFormattingError("");
  };
  const applyLink = () => {
    if (!link || locked || sendingRef.current || preparation.current) return;
    if (!safeComposerUrl(link.url)) {
      setFormattingError("Введите безопасный URL: https://, http:// или mailto: без логина и пароля.");
      return;
    }
    if (link.source !== text) {
      setFormattingError("Черновик изменился. Отмените вставку и выделите текст снова.");
      return;
    }
    if (applyEdit(insertComposerLink(text, link, link.label, link.url))) setLink(null);
  };
  const changeView = (next: boolean) => {
    if (link || next === preview) return;
    histories[mode].breakGroup();
    if (next) rememberSelection();
    else pendingSelection.current = { ...selections.current[mode], focus: true };
    setFormattingError("");
    setPreview(next);
  };
  useEffect(() => {
    const zone = dropZoneRef?.current ?? sectionRef.current;
    if (!zone) return;
    let depth = 0;
    const clear = () => { depth = 0; setDragOver(false); };
    const isFileDrag = (event: DragEvent) => !!event.dataTransfer && (
      Array.from(event.dataTransfer.types ?? []).includes("Files") ||
      Array.from(event.dataTransfer.items ?? []).some(item => item.kind === "file") ||
      !!event.dataTransfer.files?.length
    );
    const allowed = () => acceptsFiles.current && !sendingRef.current && !preparation.current;
    const enter = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      depth++;
      setDragOver(allowed());
    };
    const over = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = allowed() ? "copy" : "none";
      setDragOver(allowed());
    };
    const leave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node) {
        if (!zone.contains(event.relatedTarget)) clear();
        else depth = Math.max(0, depth - 1);
      } else if (--depth <= 0) clear();
    };
    const drop = (event: DragEvent) => {
      clear();
      if (!isFileDrag(event) || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (!allowed()) return;
      const outgoing = clipboardFiles(event.dataTransfer);
      if (outgoing.length) setDrafts(prev => ({ ...prev, reply: { ...prev.reply, files: [...prev.reply.files, ...outgoing] } }));
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") clear(); };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", over);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    window.addEventListener("drop", clear, true);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", clear);
    return () => {
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", over);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
      window.removeEventListener("drop", clear, true);
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", clear);
      clear();
    };
  }, [dropZoneRef, locked, mode]);
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxHeight = Math.floor(window.innerHeight * 0.45);
    const needed = el.scrollHeight + 2;
    el.style.height = `${Math.min(needed, maxHeight)}px`;
    el.style.overflowY = "auto";
  }, [text, mode, preview]);
  const insertArticle = async (article: KbArticle) => {
    if (locked || sendingRef.current || preparation.current || mode !== "reply") return;
    rememberSelection();
    histories.reply.breakGroup();
    setHintsDismissed(true);
    setDraftError("");
    const controller = new AbortController();
    preparation.current = controller;
    setPreparing(true);
    try {
      if (article.attachments.length && !onKbArticleInsert) {
        throw new Error("Загрузка вложений статьи недоступна");
      }
      const outgoing = await onKbArticleInsert?.(article, controller.signal) ?? [];
      if (controller.signal.aborted || preparation.current !== controller) return;
      const body = stripKbAttachmentReferences(article.body, article.attachments);
      if (body.length > COMPOSER_LIMIT) throw new Error(COMPOSER_LIMIT_MESSAGE);
      histories.reply.record({ text: body, start: body.length, end: body.length });
      setDrafts((prev) => ({
        ...prev,
        reply: { text: body, files: [...prev.reply.files, ...outgoing] },
      }));
    } catch (cause) {
      if (!controller.signal.aborted && preparation.current === controller) {
        setDraftError(cause instanceof Error ? cause.message : "Не удалось подготовить статью");
        controller.abort();
      }
    } finally {
      if (preparation.current === controller) {
        preparation.current = null;
        setPreparing(false);
      }
    }
  };
  useEffect(() => {
    if (!preparing && hintsDismissed) areaRef.current?.focus();
  }, [preparing, hintsDismissed]);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (locked || preparation.current || sendingRef.current || link || composing.current || (!text.trim() && files.length === 0)) return;
    if (text.length > COMPOSER_LIMIT) {
      setFormattingError(COMPOSER_LIMIT_MESSAGE);
      return;
    }
    histories[mode].breakGroup();
    sendingRef.current = true;
    const hadFocus = areaRef.current !== null && document.activeElement === areaRef.current;
    setSending(true);
    setDraftError("");
    setFormattingError("");
    try {
      const sent = await onSend(mode, text, files);
      if (sent) {
        histories[mode].clear();
        selections.current[mode] = { start: 0, end: 0 };
        setDrafts((prev) => ({
          ...prev,
          [mode]: {
            text: "",
            files: prev[mode].files.filter((file) => !files.includes(file)),
          },
        }));
      }
    } catch (cause) {
      setDraftError(cause instanceof Error ? cause.message : "Отправка не удалась");
    } finally {
      sendingRef.current = false;
      setSending(false);
      if (hadFocus) {
        const area = areaRef.current;
        const active = document.activeElement;
        if (area?.isConnected && (active === area || active === null || active === document.body)) area.focus({ preventScroll: true });
      }
    }
  };
  return (
    <section
      ref={sectionRef}
      className={[
        "composer composer-formatting",
        mode === "note" ? "note-mode" : "",
        dragOver && !locked && mode === "reply" ? "drag-over" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onPaste={(event) => {
        if (event.defaultPrevented || !acceptsFiles.current || sendingRef.current || preparation.current) return;
        const outgoing = clipboardFiles(event.clipboardData);
        if (!outgoing.length) return;
        event.preventDefault();
        event.stopPropagation();
        addFiles(outgoing);
      }}
    >
      <form onSubmit={submit} aria-busy={preparing || sending}>
        {preparing && <div role="status">Подготовка статьи и вложений…</div>}
        {draftError && <div className="error-banner" role="alert">{draftError}</div>}
        {files.length > 0 && (
          <div className="composer-file-chips">
            {files.map((file, index) => (
              <div
                className="composer-file-chip"
                key={`${file.name}-${index}`}
              >
                <span className="composer-file-name" title={file.name}>
                  {file.name}
                </span>
                <span className="composer-file-size">
                  {(file.size / 1024).toFixed(0)} КБ
                </span>
                <button
                  type="button"
                  className="composer-file-remove"
                  aria-label="Убрать вложение"
                  disabled={locked}
                  onClick={() =>
                    setDrafts((prev) => ({
                      ...prev,
                      [mode]: { ...prev[mode], files: prev[mode].files.filter((_, i) => i !== index) },
                    }))
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {!preview && !link && suggestions.length > 0 && (
          <div className="composer-kb" role="listbox" aria-label="Подсказки базы знаний">
            {suggestions.map((article) => (
              <button
                type="button"
                key={article.article_id}
                role="option"
                aria-selected={false}
                className="composer-kb-item"
                onClick={() => void insertArticle(article)}
              >
                <strong>{article.title}</strong>
                <span>{stripKbAttachmentReferences(article.body, article.attachments)}</span>
              </button>
            ))}
          </div>
        )}
        <div className="cf-header">
          {mode === "note" && <span className="cf-mode-label" id={`${editorId}-mode`}>Внутренняя заметка · не отправляется пользователю</span>}
          <div className="cf-view" role="group" aria-label="Режим редактора">
            <button type="button" aria-pressed={!preview} disabled={!!link} onClick={() => changeView(false)}>Редактор</button>
            <button type="button" aria-pressed={preview} disabled={!!link} onClick={() => changeView(true)}>Предпросмотр</button>
          </div>
        </div>
        <div className="composer-row">
          <div className="composer-modes" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "reply"}
              aria-label="Публичный ответ"
              title="Публичный ответ"
              className={
                mode === "reply" ? "composer-mode-btn active" : "composer-mode-btn"
              }
              disabled={sending}
              onClick={() => changeMode("reply")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "note"}
              aria-label="Внутренняя заметка"
              title="Внутренняя заметка"
              className={
                mode === "note" ? "composer-mode-btn active" : "composer-mode-btn"
              }
              disabled={sending}
              onClick={() => changeMode("note")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
              </svg>
            </button>
            {!disabled && mode === "reply" && (
              <button
                type="button"
                aria-label="Прикрепить файл"
                title="Прикрепить файл (до 25 МБ)"
                disabled={locked}
                className="composer-mode-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
            )}
            <input
              ref={fileInputRef}
              type="file"
              hidden
              multiple
              disabled={locked}
              onChange={(e) => {
                const selected = Array.from(e.target.files ?? []);
                if (!locked && mode === "reply" && selected.length)
                  addFiles(selected);
                e.target.value = "";
              }}
            />
          </div>
          <textarea
            ref={areaRef}
            id={editorId}
            hidden={preview}
            value={text}
            onSelect={rememberSelection}
            onBlur={() => { rememberSelection(); histories[mode].breakGroup(); }}
            onPaste={event => {
              if (locked || link || preview || clipboardFiles(event.clipboardData).length) return;
              const pasted = event.clipboardData.getData("text/plain");
              const area = event.currentTarget;
              if (text.length - (area.selectionEnd - area.selectionStart) + pasted.length > COMPOSER_LIMIT) {
                event.preventDefault();
                setFormattingError(COMPOSER_LIMIT_MESSAGE);
              }
            }}
            onCompositionStart={() => { rememberSelection(); histories[mode].breakGroup(); composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; histories[mode].breakGroup(); }}
            onChange={(e) => {
              if (locked || link || preview || sendingRef.current || preparation.current) return;
              const inputType = (e.nativeEvent as InputEvent).inputType;
              if (inputType === "historyUndo" || inputType === "historyRedo") {
                restoreHistory(inputType === "historyUndo" ? "undo" : "redo");
                return;
              }
              const value = e.target.value;
              if (value.length > COMPOSER_LIMIT) { setFormattingError(COMPOSER_LIMIT_MESSAGE); return; }
              selections.current[mode] = { start: e.target.selectionStart, end: e.target.selectionEnd };
              const kind = composing.current || inputType === "insertCompositionText" || inputType === "insertFromComposition" ? "composition" : inputType || "input";
              histories[mode].record({ text: value, ...selections.current[mode] }, kind);
              setDrafts((prev) => ({ ...prev, [mode]: { ...prev[mode], text: value } }));
              if (mode === "reply") setHintsDismissed(false);
              setDraftError("");
              setFormattingError("");
            }}
            onKeyDown={(e) => {
              if (e.defaultPrevented || composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              const direction = historyShortcut(e);
              if (direction) {
                e.preventDefault();
                restoreHistory(direction);
                return;
              }
              rememberSelection();
              const action = formattingShortcut(e);
              if (action) {
                if (locked || preview || link) return;
                e.preventDefault();
                format(action);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!preview) void submit();
              }
            }}
            disabled={disabled || preparing}
            readOnly={sending || !!link}
            aria-busy={sending || undefined}
            placeholder={
              disabled
                ? "Чат не назначен сотруднику — печатать нельзя"
                : mode === "reply"
                  ? "Напишите ответ пользователю…"
                  : "Заметка видна только команде поддержки…"
            }
            rows={1}
            maxLength={COMPOSER_LIMIT}
            aria-label="Текст сообщения"
            aria-describedby={[mode === "note" ? `${editorId}-mode` : "", formattingError ? `${editorId}-feedback` : ""].filter(Boolean).join(" ") || undefined}
          />
          {preview && (
            <div className="cf-preview" role="region" aria-label="Предпросмотр сообщения" aria-describedby={mode === "note" ? `${editorId}-mode` : undefined} tabIndex={0}>
              {text.trim() ? <MessageMarkdown text={text} className="cf-markdown" /> : <span className="cf-empty">Здесь появится предпросмотр сообщения</span>}
            </div>
          )}
          <button
            type="submit"
            className={mode === "note" ? "note-send" : "send-button"}
            disabled={locked || !!link || (!text.trim() && files.length === 0)}
            aria-label={mode === "reply" ? "Отправить ответ" : "Добавить заметку"}
            title={mode === "reply" ? "Отправить ответ" : "Добавить заметку"}
          >
            {sending ? (
              "…"
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M22 2 11 13" />
                <path d="M22 2 15 22l-4-9-9-4Z" />
              </svg>
            )}
          </button>
        </div>
        <div className="composer-bottom">
          <div className="cf-tools" role="group" aria-label="Форматирование Markdown">
            {formattingTools.map(tool => (
              <button
                key={tool.action}
                type="button"
                className={`cf-tool cf-tool-${tool.action}`}
                aria-label={tool.label}
                title={`${tool.label}${tool.shortcut ? ` (Ctrl/⌘+${tool.shortcut})` : ""}`}
                aria-keyshortcuts={tool.shortcut ? `Control+${tool.shortcut} Meta+${tool.shortcut}` : undefined}
                aria-controls={editorId}
                aria-expanded={tool.action === "link" ? !!link : undefined}
                disabled={locked || preview || !!link}
                onMouseDown={event => event.preventDefault()}
                onClick={() => format(tool.action)}
              >
                {tool.icon === "link" ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" /></svg>
                ) : tool.icon === "quote" ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14M10 7h10M10 12h8M10 17h10" /></svg>
                ) : tool.icon === "ordered" || tool.icon === "unordered" ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 6h11M10 12h11M10 18h11" />{tool.icon === "ordered" ? <path d="M3 4h1v5M3 13h3l-3 6h3" /> : <path d="M3 6h1M3 12h1M3 18h1" />}</svg>
                ) : <span aria-hidden="true">{tool.icon}</span>}
              </button>
            ))}
            <button type="button" className="cf-tool" aria-label="Отменить изменение" title="Отменить (Ctrl/⌘+Z)" aria-keyshortcuts="Control+Z Meta+Z" disabled={locked || preview || !!link || !histories[mode].canUndo} onMouseDown={event => event.preventDefault()} onClick={() => restoreHistory("undo")}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4 4 9l5 5M4 9h11a6 6 0 0 1 6 6" /></svg>
            </button>
            <button type="button" className="cf-tool" aria-label="Повторить изменение" title="Повторить (Ctrl/⌘+Shift+Z, Ctrl/⌘+Y)" aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y Meta+Y" disabled={locked || preview || !!link || !histories[mode].canRedo} onMouseDown={event => event.preventDefault()} onClick={() => restoreHistory("redo")}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 4 5 5-5 5m5-5H9a6 6 0 0 0-6 6" /></svg>
            </button>
          </div>
          <div className="cf-status">
            {mode === "reply" && !disabled && (
              <button
                type="button"
                className={`composer-kb-toggle ${hintsOff ? "off" : ""}`}
                title={hintsOff ? "Подсказки из базы знаний выключены — включить" : "Подсказки из базы знаний включены — выключить"}
                aria-pressed={!hintsOff}
                onClick={toggleHints}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M5 3h10l4 4v14H5V3Z" />
                  <path d="M15 3v4h4" />
                  <path d="M8.5 16.5l6.8-6.8 2 2-6.8 6.8H8.5v-2Z" fill="currentColor" stroke="none" />
                </svg>
              </button>
            )}
            <div className="composer-hint">
              {disabled ? "Сначала назначьте сотрудника в распределении" : mode === "reply" ? "Будет отправлено пользователю" : "Только для сотрудников"}
              <span className="character-count">{text.length}/10000</span>
            </div>
          </div>
        </div>
        {link && (
          <div className="cf-link" role="group" aria-label="Вставка ссылки" onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); applyLink(); }
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelLink(); }
          }}>
            <label>Текст ссылки<input autoFocus value={link.label} maxLength={COMPOSER_LIMIT} disabled={locked} onChange={event => setLink({ ...link, label: event.target.value })} /></label>
            <label>URL ссылки<input type="text" inputMode="url" placeholder="https://" value={link.url} maxLength={COMPOSER_LIMIT} disabled={locked} aria-invalid={!!formattingError} aria-describedby={formattingError ? `${editorId}-feedback` : undefined} onChange={event => { setLink({ ...link, url: event.target.value }); setFormattingError(""); }} /></label>
            <div className="cf-link-actions">
              <button type="button" disabled={locked} onClick={applyLink}>Применить</button>
              <button type="button" onClick={cancelLink}>Отмена</button>
            </div>
          </div>
        )}
        {formattingError && <div className="cf-feedback" id={`${editorId}-feedback`} role="alert">{formattingError}</div>}
      </form>
    </section>
  );
}

export const Composer = memo(ComposerImpl);
