import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import MessageMarkdown from "./MessageMarkdown";
import { historyDate, historyRequest, historyResponse, saveHistoryBlob, type HistoryMessagePage, type HistoryNote as HistoryNoteDTO } from "./history-api";
import { authorLabels, mergeMessages, operatorAuthorName, type MessageAttachmentInfo } from "./workspace-model";

type HistoryNote = HistoryNoteDTO & { author_id?: string | null };

const imageScopes: HTMLElement[] = [];
const imageInert = new Map<Element, { count: number; inert: string | null; hidden: string | null }>();
let imageOverflow = "";
let imageOverflowPriority = "";

function imageScopeVisible(element: HTMLElement) {
  if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}

function HistoryImageViewer({ url, name, opener, active, onClose }: { url: string; name: string; opener: HTMLButtonElement | null; active: boolean; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const download = useRef<HTMLAnchorElement>(null);
  const latestActive = useRef(active);
  latestActive.current = active;
  useLayoutEffect(() => {
    const scope = root.current;
    if (!active || !scope) return;
    if (!imageScopeVisible(scope)) { onClose(); return; }
    if (!imageScopes.length) {
      imageOverflow = document.body.style.getPropertyValue("overflow");
      imageOverflowPriority = document.body.style.getPropertyPriority("overflow");
      document.body.style.setProperty("overflow", "hidden", "important");
    }
    imageScopes.push(scope);
    const branches = new Set<Element>();
    const isolate = () => {
      for (let node: Element = scope; node.parentElement && node !== document.body; node = node.parentElement) {
        for (const sibling of node.parentElement.children) {
          if (sibling === node || branches.has(sibling)) continue;
          branches.add(sibling);
          const saved = imageInert.get(sibling);
          if (saved) saved.count += 1;
          else {
            imageInert.set(sibling, { count: 1, inert: sibling.getAttribute("inert"), hidden: sibling.getAttribute("aria-hidden") });
            sibling.setAttribute("inert", "");
            sibling.setAttribute("aria-hidden", "true");
          }
        }
      }
    };
    const topmost = () => imageScopes.at(-1) === scope;
    const keyboard = (event: KeyboardEvent) => {
      if (!topmost() || !imageScopeVisible(scope)) return;
      if (event.key !== "Tab" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") onClose();
      else {
        const controls = [close.current, download.current];
        const index = controls.findIndex(control => control === document.activeElement);
        controls[index < 0 ? event.shiftKey ? 1 : 0 : (index + 1) % 2]?.focus({ preventScroll: true });
      }
    };
    const focus = (event: FocusEvent) => {
      if (!topmost() || !imageScopeVisible(scope) || scope.contains(event.target as Node)) return;
      event.stopImmediatePropagation();
      close.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", keyboard, true);
    window.addEventListener("focusin", focus, true);
    close.current?.focus({ preventScroll: true });
    isolate();
    const observer = new MutationObserver(() => {
      if (!imageScopeVisible(scope)) { onClose(); return; }
      isolate();
    });
    for (let node: HTMLElement | null = scope; node; node = node.parentElement) {
      observer.observe(node, { childList: true, attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden", "style", "class"] });
    }
    return () => {
      const ownedFocus = scope.contains(document.activeElement) || document.activeElement === document.body;
      observer.disconnect();
      window.removeEventListener("keydown", keyboard, true);
      window.removeEventListener("focusin", focus, true);
      imageScopes.splice(imageScopes.indexOf(scope), 1);
      branches.forEach(branch => {
        const saved = imageInert.get(branch);
        if (!saved || --saved.count) return;
        if (saved.inert === null) branch.removeAttribute("inert"); else branch.setAttribute("inert", saved.inert);
        if (saved.hidden === null) branch.removeAttribute("aria-hidden"); else branch.setAttribute("aria-hidden", saved.hidden);
        imageInert.delete(branch);
      });
      if (!imageScopes.length && document.body.style.overflow === "hidden" && document.body.style.getPropertyPriority("overflow") === "important") {
        if (imageOverflow) document.body.style.setProperty("overflow", imageOverflow, imageOverflowPriority);
        else document.body.style.removeProperty("overflow");
      }
      queueMicrotask(() => {
        if (ownedFocus && !scope.isConnected && latestActive.current && opener && imageScopeVisible(opener)
          && (document.activeElement === document.body || document.activeElement === opener || scope.contains(document.activeElement))) opener.focus({ preventScroll: true });
      });
    };
  }, [active, onClose, opener]);
  return <div ref={root} className="hw-image-viewer" role="dialog" aria-label={name} aria-modal="true" hidden={!active}>
    <button ref={close} className="hw-image-control" type="button" onClick={onClose}>Закрыть изображение</button>
    <a ref={download} className="hw-image-control" href={url} download={name}>Скачать</a>
    <img src={url} alt={name} />
  </div>;
}

function HistoryAttachment({ token, attachment, active }: { token: string; attachment: MessageAttachmentInfo; active: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [retry, setRetry] = useState(0);
  const download = useRef<AbortController | null>(null);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const closePreview = useCallback(() => setPreview(false), []);
  const image = attachment.mime_type.toLowerCase().startsWith("image/");
  useEffect(() => {
    if (!active || url) return;
    const controller = new AbortController();
    setError("");
    if (image) {
      void historyResponse(token, `/attachments/${attachment.id}/file`, controller.signal)
        .then(response => response.blob()).then(blob => {
          if (controller.signal.aborted) return;
           setUrl(URL.createObjectURL(blob));
        }).catch((cause: unknown) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить изображение");
        });
    }
    return () => {
      controller.abort();
    };
  }, [token, attachment.id, image, retry, active, url]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  useEffect(() => {
    if (!active) {
      setPreview(false);
      setBusy(false);
    }
    return () => download.current?.abort();
  }, [active]);
  async function save() {
    if (!active || busy) return;
    download.current?.abort();
    const controller = new AbortController();
    download.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await historyResponse(token, `/attachments/${attachment.id}/file`, controller.signal);
      const blob = await response.blob();
      if (!controller.signal.aborted) saveHistoryBlob(blob, attachment.file_name);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось скачать файл");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <div className="hw-attachment">
    {image && url && <button type="button" ref={previewTrigger} onClick={() => setPreview(true)} aria-label={`Открыть ${attachment.file_name}`}><img src={url} alt={attachment.file_name} /></button>}
    {image && !url && !error && <span role="status">Загрузка изображения…</span>}
    <button type="button" disabled={busy} onClick={() => void save()}>Скачать {attachment.file_name} ({Math.ceil(attachment.size_bytes / 1024)} КБ)</button>
    {error && <div role="alert">{error} {image && <button type="button" onClick={() => setRetry(value => value + 1)}>Повторить изображение</button>}</div>}
    {preview && url && <HistoryImageViewer url={url} name={attachment.file_name} opener={previewTrigger.current} active={active} onClose={closePreview} />}
  </div>;
}

type HistoryConversationProps = { token: string; ticketId: string; conversationId: string; active?: boolean; refreshKey?: string | number };
type ScrollAnchor = { height: number; top: number; bottom: boolean; node?: Element; offset?: number; prepend?: boolean };

export default function HistoryConversation(props: HistoryConversationProps) {
  return <HistoryConversationSession key={JSON.stringify([props.token, props.ticketId, props.conversationId])} {...props} />;
}

function HistoryConversationSession({ token, ticketId, conversationId, active = true, refreshKey }: HistoryConversationProps) {
  const [page, setPage] = useState<HistoryMessagePage | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [notes, setNotes] = useState<HistoryNote[] | null>(null);
  const [noteError, setNoteError] = useState("");
  const [noteRetry, setNoteRetry] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const anchor = useRef<ScrollAnchor | null>(null);
  const older = useRef<AbortController | null>(null);
  const olderError = useRef(false);
  const loadedPage = useRef(false);
  const loadedNotes = useRef("");
  const latestRefresh = useRef(refreshKey);
  latestRefresh.current = refreshKey;
  const refresh = useRef<(() => void) | null>(null);
  const remember = useCallback((prepend = false) => {
    const root = scroll.current;
    if (!root) return;
    const bounds = root.getBoundingClientRect();
    const node = Array.from(root.querySelectorAll("article")).find(item => item.getBoundingClientRect().bottom > bounds.top);
    anchor.current = { height: root.scrollHeight, top: root.scrollTop, bottom: root.clientHeight > 0 && root.scrollHeight - root.scrollTop - root.clientHeight < 64, node, offset: node ? node.getBoundingClientRect().top - bounds.top : undefined, prepend };
  }, []);
  const restore = useCallback(() => {
    const root = scroll.current;
    const saved = anchor.current;
    if (!root) return;
    if (!saved || saved.bottom) root.scrollTop = root.scrollHeight;
    else if (saved.node?.isConnected && saved.offset !== undefined) root.scrollTop += saved.node.getBoundingClientRect().top - root.getBoundingClientRect().top - saved.offset;
    else root.scrollTop = saved.top + (saved.prepend ? root.scrollHeight - saved.height : 0);
    remember();
  }, [remember]);
  useEffect(() => {
    if (!active) setBusy(false);
    return () => older.current?.abort();
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let running = false;
    let completed: string | number | undefined;
    let hasCompleted = loadedPage.current && latestRefresh.current === undefined && retry === 0;
    const load = async () => {
      if (running || controller.signal.aborted || (hasCompleted && Object.is(completed, latestRefresh.current))) return;
      running = true;
      const requested = latestRefresh.current;
      setError("");
      olderError.current = false;
      try {
        const data = await historyRequest<HistoryMessagePage>(token, `/tickets/${ticketId}/messages?limit=100`, controller.signal);
        if (controller.signal.aborted) return;
        if (loadedPage.current) remember();
        loadedPage.current = true;
        setPage(current => {
          if (!current) return data;
          return { ...current, messages: mergeMessages(current.messages, data.messages) };
        });
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить переписку");
      } finally {
        running = false;
        completed = requested;
        hasCompleted = true;
        if (!controller.signal.aborted && !Object.is(requested, latestRefresh.current)) void load();
      }
    };
    refresh.current = () => { void load(); };
    void load();
    return () => { controller.abort(); refresh.current = null; };
  }, [token, ticketId, retry, active, remember]);
  useEffect(() => { refresh.current?.(); }, [refreshKey]);
  useEffect(() => {
    const key = `${token}:${conversationId}:${noteRetry}`;
    if (!active || loadedNotes.current === key) return;
    const controller = new AbortController();
    setNotes(null);
    setNoteError("");
    void historyRequest<{ notes: HistoryNote[] }>(token, `/conversations/${conversationId}/notes`, controller.signal)
      .then(data => { if (!controller.signal.aborted) { if (loadedPage.current) remember(); loadedNotes.current = key; setNotes(data.notes); } })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setNoteError(cause instanceof Error ? cause.message : "Не удалось загрузить заметки"); });
    return () => controller.abort();
  }, [token, conversationId, noteRetry, active, remember]);
  useLayoutEffect(() => {
    if (page && active) restore();
  }, [page, notes, active, restore]);
  useEffect(() => {
    const root = scroll.current;
    if (!active || !page || !root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (root.clientHeight > 0) restore(); });
    observer.observe(root);
    root.querySelectorAll("article").forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [page, notes, active, restore]);
  async function loadOlder() {
    if (!active || !page?.message_page.has_more || !page.message_page.before_sequence || busy || (older.current && !older.current.signal.aborted)) return;
    const controller = new AbortController();
    older.current = controller;
    setBusy(true);
    setError("");
    try {
      const data = await historyRequest<HistoryMessagePage>(token, `/tickets/${ticketId}/messages?limit=100&before_sequence=${page.message_page.before_sequence}`, controller.signal);
      if (controller.signal.aborted) return;
      remember(true);
      setPage(current => current ? { ...data, messages: [...data.messages.filter(message => !current.messages.some(item => item.message_id === message.message_id)), ...current.messages] } : data);
    } catch (cause) {
      if (!controller.signal.aborted) { olderError.current = true; setError(cause instanceof Error ? cause.message : "Не удалось загрузить ранние сообщения"); }
    } finally {
      if (older.current === controller) older.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const entries = [
    ...(page?.messages ?? []).map(message => ({ kind: "message" as const, at: message.created_at, message })),
    ...(notes ?? []).filter(note => !page?.message_page.has_more || note.created_at >= (page.messages[0]?.created_at ?? "")).map(note => ({ kind: "note" as const, at: note.created_at, note })),
  ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime() || (a.kind === "message" && b.kind === "message" ? a.message.sequence_no - b.message.sequence_no : 0));
  return <>
    <div className="hw-conversation-status">
      {!page && !error && <p role="status">Загрузка переписки…</p>}
      {error && <p role="alert">{error} <button type="button" onClick={() => olderError.current ? void loadOlder() : setRetry(value => value + 1)}>Повторить переписку</button></p>}
      {!notes && !noteError && <span role="status">Загрузка заметок…</span>}
      {noteError && <p role="alert">Заметки: {noteError} <button type="button" onClick={() => setNoteRetry(value => value + 1)}>Повторить заметки</button></p>}
    </div>
    <div className="hw-messages" ref={scroll} onScroll={() => { if (active) remember(); }} aria-label="Сообщения истории" tabIndex={0}>
      {page?.message_page.has_more && <button className="hw-older" type="button" disabled={busy} onClick={() => void loadOlder()}>{busy ? "Загрузка ранних сообщений…" : "Загрузить более ранние сообщения"}</button>}
      {entries.map(entry => entry.kind === "note" ? <article className="hw-note" key={entry.note.note_id}>
        <header><strong>Внутренняя заметка · {operatorAuthorName(entry.note.author_name, entry.note.author_id)}</strong><time>{historyDate(entry.at)}</time></header><MessageMarkdown text={entry.note.body} />
      </article> : <article className={`hw-message hw-author-${entry.message.author_type.toLowerCase()}`} key={entry.message.message_id}>
        <header><strong>{entry.message.author_type.toUpperCase() === "OPERATOR" ? operatorAuthorName(entry.message.author_name, entry.message.author_operator_id) : entry.message.author_name || authorLabels[entry.message.author_type] || entry.message.author_type}</strong><time>{historyDate(entry.at)}</time></header>
        <MessageMarkdown text={entry.message.text} />
        {entry.message.attachments?.map(attachment => <HistoryAttachment key={attachment.id} token={token} attachment={attachment} active={active} />)}
      </article>)}
      {page && !entries.length && <p>Сообщений нет.</p>}
    </div>
  </>;
}
