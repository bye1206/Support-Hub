import { memo, useEffect, useRef, useState } from "react";
import { formatMoscow } from "./moscow-time";
import MessageMarkdown from "./MessageMarkdown";
import {
  initials,
  operatorAuthorName,
  type Message,
  type MessageAttachmentInfo,
} from "./workspace-model";

export type TimelineEntry =
  | { kind: "message"; createdAt: string; item: Message }
  | { kind: "note"; createdAt: string; item: Note };

type Note = {
  note_id: string;
  conversation_id: string;
  author_id?: string | null;
  author_name?: string | null;
  body: string;
  created_at: string;
};

type Props = {
  active?: boolean;
  entries: TimelineEntry[];
  userLabel: string;
  operatorName: string;
  operatorId?: string;
  // Owner report (2026-11-20): the user's messages carry his real avatar
  // (AD, then Tag) instead of initials, like the header cards.
  userAvatarUrl?: string | null;
  // Owner (2026-11-19): downloads need the auth header, so the parent does
  // the fetch; the timeline only renders the cards.
  onDownloadAttachment: (attachment: MessageAttachmentInfo) => void;
  fetchAttachment: (attachment: MessageAttachmentInfo) => Promise<Blob>;
  onResize?: () => void;
};

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
    : `${(bytes / 1024).toFixed(0)} КБ`;

// Owner (2026-11-19): screenshots and photos open right in the dialog.
function AttachmentImage({
  attachment,
  fetchAttachment,
  onOpen,
}: {
  attachment: MessageAttachmentInfo;
  fetchAttachment: Props["fetchAttachment"];
  onOpen: (attachment: MessageAttachmentInfo) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    fetchAttachment(attachment)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, fetchAttachment]);
  if (failed) return null;
  if (!url)
    return (
      <div className="message-image message-image-loading">Загрузка…</div>
    );
  return (
    <button
      type="button"
      className="message-image-link"
      title="Открыть изображение"
      onClick={() => onOpen(attachment)}
    >
      <img className="message-image" src={url} alt={attachment.file_name} />
    </button>
  );
}

// Owner (2026-12-08): videos play right in the dialog — the generic
// "white file" chip forced a download and never opened in the browser.
function AttachmentVideo({
  attachment,
  fetchAttachment,
}: {
  attachment: MessageAttachmentInfo;
  fetchAttachment: Props["fetchAttachment"];
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    fetchAttachment(attachment)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, fetchAttachment]);
  if (failed) return null;
  if (!url)
    return (
      <div className="message-image message-image-loading">Загрузка…</div>
    );
  return (
    <video
      className="message-video"
      src={url}
      controls
      preload="metadata"
      title={attachment.file_name}
    />
  );
}

// Owner (2026-11-19): the full-screen photo viewer — zoom in/out, reset,
// download. The backdrop click closes; the photo fetches its own blob so
// the viewer survives the inline preview unmounting.
function ImageViewer({
  attachment,
  fetchAttachment,
  onClose,
}: {
  attachment: MessageAttachmentInfo;
  fetchAttachment: Props["fetchAttachment"];
  onClose: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{ pointer: number; x: number; y: number; panX: number; panY: number } | null>(null);
  const suppressClick = useRef(false);
  const clampPan = (x: number, y: number, scale: number) => {
    const stage = stageRef.current;
    const image = imageRef.current;
    if (!stage || !image || scale <= 1) return { x: 0, y: 0 };
    const styles = getComputedStyle(stage);
    const width = stage.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
    const height = stage.clientHeight - parseFloat(styles.paddingTop) - parseFloat(styles.paddingBottom);
    const maxX = Math.max(0, (image.offsetWidth * scale - width) / 2);
    const maxY = Math.max(0, (image.offsetHeight * scale - height) / 2);
    return { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) };
  };
  useEffect(() => {
    setPan(current => clampPan(current.x, current.y, zoom));
    if (zoom <= 1) {
      dragRef.current = null;
      setDragging(false);
    }
  }, [zoom, url]);
  useEffect(() => {
    const onResize = () => setPan(current => clampPan(current.x, current.y, zoom));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [zoom, url]);
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    dragRef.current = null;
    setDragging(false);
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    fetchAttachment(attachment)
      .then((blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, fetchAttachment]);
  // Owner (2026-12-09): mouse-wheel zoom over the open photo (operator
  // request) — a non-passive listener so the page never scrolls behind it.
  useEffect(() => {
    const host = viewerRef.current;
    if (!host) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setZoom((z) =>
        Math.min(5, Math.max(0.25, z + (event.deltaY < 0 ? 0.25 : -0.25))),
      );
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, []);
  return (
    <div ref={viewerRef} className="image-viewer" onClick={event => {
      if (suppressClick.current) { suppressClick.current = false; return; }
      if (event.target === event.currentTarget || event.target === stageRef.current) onClose();
    }} role="dialog">
      <div
        className="image-viewer-toolbar"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          aria-label="Приблизить"
          title="Приблизить"
          onClick={() => setZoom((z) => Math.min(5, z + 0.25))}
        >
          +
        </button>
        <button
          type="button"
          aria-label="Отдалить"
          title="Отдалить"
          onClick={() => setZoom((z) => Math.max(0.25, z - 0.25))}
        >
          −
        </button>
        <button
          type="button"
          title="Сбросить масштаб"
          onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}
        >
          1:1
        </button>
        {url && (
          <a href={url} download={attachment.file_name} title="Скачать">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3v12" />
              <path d="m7 10 5 5 5-5" />
              <path d="M5 21h14" />
            </svg>
          </a>
        )}
        <button type="button" aria-label="Закрыть" onClick={onClose}>
          ×
        </button>
      </div>
      <div ref={stageRef} className="image-viewer-stage" onPointerDown={event => {
        if (event.target === event.currentTarget) suppressClick.current = false;
      }}>
        {url ? (
          <img
            ref={imageRef}
            src={url}
            alt={attachment.file_name}
            draggable={false}
            className={`${zoom > 1 ? "is-pannable" : ""}${dragging ? " is-dragging" : ""}`}
            style={{ transform: pan.x || pan.y ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : `scale(${zoom})` }}
            onLoad={() => setPan(current => clampPan(current.x, current.y, zoom))}
            onDragStart={event => event.preventDefault()}
            onPointerDown={event => {
              if (zoom <= 1 || event.button !== 0 || dragRef.current) return;
              event.preventDefault();
              suppressClick.current = false;
              dragRef.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
              event.currentTarget.setPointerCapture?.(event.pointerId);
              setDragging(true);
            }}
            onPointerMove={event => {
              const drag = dragRef.current;
              if (!drag || drag.pointer !== event.pointerId) return;
              const dx = event.clientX - drag.x;
              const dy = event.clientY - drag.y;
              if (Math.hypot(dx, dy) >= 3) suppressClick.current = true;
              setPan(clampPan(drag.panX + dx, drag.panY + dy, zoom));
            }}
            onPointerUp={event => {
              if (dragRef.current?.pointer !== event.pointerId) return;
              dragRef.current = null;
              setDragging(false);
              if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => { dragRef.current = null; setDragging(false); }}
            onLostPointerCapture={() => { dragRef.current = null; setDragging(false); }}
          />
        ) : (
          <div className="image-viewer-loading">Загрузка…</div>
        )}
      </div>
    </div>
  );
}

// Owner (2026-11-19): shared renderer for read-only message lists (history
// modal, history page, team modal) — mirrors the workspace rules: operator
// right, user left, AI/system centered, real names + attachments shown.
export function HistoryMessages({
  messages,
  onDownload,
}: {
  messages: Message[];
  onDownload: (attachment: MessageAttachmentInfo) => void;
}) {
  return (
    <>
      {messages.map((message) => {
        const author = message.author_type.toUpperCase();
        const heading =
          author === "USER"
            ? message.author_name || "Пользователь"
            : author === "OPERATOR"
              ? operatorAuthorName(message.author_name, message.author_operator_id)
              : author === "AI"
                ? "AI-помощник"
                : "";
        return (
          <div
            key={message.message_id}
            className={[
              "message",
              author === "OPERATOR" ? "from-operator" : "",
              author === "SYSTEM" ? "system" : "",
              author === "AI" ? "history-ai" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            <div className="message-content">
              <div className="message-heading">
                <strong>{heading}</strong>
                <time>
                  {formatMoscow(message.created_at)}
                </time>
              </div>
              <div className="message-bubble"><MessageMarkdown text={message.text} /></div>
              {message.attachments && message.attachments.length > 0 && (
                <div className="message-files">
                  {message.attachments.map((attachment) => (
                    <button
                      type="button"
                      key={attachment.id}
                      className="message-file"
                      onClick={() => onDownload(attachment)}
                      title="Скачать вложение"
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12 3v12" />
                        <path d="m7 10 5 5 5-5" />
                        <path d="M5 21h14" />
                      </svg>
                      <span className="message-file-name">
                        {attachment.file_name}
                      </span>
                      <span className="message-file-size">
                        {formatSize(attachment.size_bytes)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

// Memoized conversation history (decomposition round 2026-11-17): the
// timeline used to re-render wholesale on every poll/sync tick.
function TimelineImpl({
  active = true,
  entries,
  userLabel,
  operatorName,
  operatorId,
  userAvatarUrl,
  onDownloadAttachment,
  fetchAttachment,
  onResize,
}: Props) {
  // Owner (2026-11-19): the open full-screen photo, if any.
  const [viewer, setViewer] = useState<MessageAttachmentInfo | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) setViewer(null);
  }, [active]);
  useEffect(() => {
    if (!list.current || !onResize || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(onResize);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [onResize]);
  return (
    <div className="message-list" ref={list}>
      {entries.map((entry) => {
        if (entry.kind === "note")
          return (
            <article className="note-card" key={entry.item.note_id}>
              <div className="note-icon">✎</div>
              <div>
                <div className="message-heading">
                  <strong>Внутренняя заметка</strong>
                  <time>
                    {formatMoscow(entry.item.created_at)}
                  </time>
                </div>
                <MessageMarkdown text={entry.item.body} />
                {/* Owner (2026-11-18): the timeline must show which operator
                    wrote the note. */}
                <p className="note-author">
                  {operatorAuthorName(entry.item.author_name, entry.item.author_id, operatorId, operatorName)}
                </p>
              </div>
            </article>
          );
        const m = entry.item;
        const author = m.author_type.toUpperCase();
        return (
          <article
            key={m.message_id}
            className={
              author === "OPERATOR"
                ? "message from-operator"
                : // Owner (2026-11-26): system events are right-aligned,
                  // pink and signed (owner request).
                  author === "SYSTEM"
                  ? "message from-system"
                  : "message"
            }
          >
            {author !== "SYSTEM" && (
              <div
                className={
                  author === "AI"
                    ? "message-avatar ai"
                    : // Owner (2026-11-20): the operator avatar must not
                      // look like the user's — violet tint + their initials.
                      author === "OPERATOR"
                      ? "message-avatar operator"
                      : "message-avatar user"
                }
              >
                {author === "AI" ? (
                  "✦"
                ) : author === "OPERATOR" ? (
                  // Owner (2026-11-25): specialists write here too — show
                  // the message author's own initials, not the current
                  // operator's (that made Ivan's messages look like mine).
                  initials(operatorAuthorName(m.author_name, m.author_operator_id, operatorId, operatorName))
                ) : userAvatarUrl ? (
                  <img
                    className="message-avatar-photo"
                    src={userAvatarUrl}
                    alt=""
                  />
                ) : (
                  initials(userLabel)
                )}
              </div>
            )}
            <div className="message-content">
              <div className="message-heading">
                <strong>
                  {author === "USER"
                    ? userLabel
                    : author === "AI"
                      ? "AI-помощник"
                      : author === "SYSTEM"
                        ? "Системное сообщение"
                        : operatorAuthorName(m.author_name, m.author_operator_id, operatorId, operatorName)}
                </strong>
                <time>
                  {formatMoscow(m.created_at)}
                </time>
              </div>
              <div className="message-bubble">
                <MessageMarkdown text={m.text} />
                {m.attachments && m.attachments.length > 0 && (
                  <div className="message-files">
                    {m.attachments.map((attachment) =>
                      // Owner (2026-11-19): images open right in the dialog.
                      attachment.mime_type.toLowerCase().startsWith("image/") ? (
                        <AttachmentImage
                          key={attachment.id}
                          attachment={attachment}
                          fetchAttachment={fetchAttachment}
                          onOpen={setViewer}
                        />
                      ) : // Owner (2026-12-08): videos play inline.
                      attachment.mime_type.toLowerCase().startsWith("video/") ? (
                        <AttachmentVideo
                          key={attachment.id}
                          attachment={attachment}
                          fetchAttachment={fetchAttachment}
                        />
                      ) : (
                        <button
                          type="button"
                          key={attachment.id}
                          className="message-file"
                          onClick={() => onDownloadAttachment(attachment)}
                          title="Скачать вложение"
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M12 3v12" />
                            <path d="m7 10 5 5 5-5" />
                            <path d="M5 21h14" />
                          </svg>
                          <span className="message-file-name">
                            {attachment.file_name}
                          </span>
                          <span className="message-file-size">
                            {formatSize(attachment.size_bytes)}
                          </span>
                        </button>
                      ),
                    )}
                  </div>
                )}
              </div>
            </div>
          </article>
        );
      })}
      {!entries.length && <div className="empty-history">Сообщений пока нет</div>}
      {viewer && (
        <ImageViewer
          attachment={viewer}
          fetchAttachment={fetchAttachment}
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  );
}

export const Timeline = memo(TimelineImpl);
