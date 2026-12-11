import { useRef, useState } from "react";
import "./TicketId.css";

export type TicketIdProps = { id: string; copy?: boolean; className?: string };

async function copyId(id: string, host: HTMLElement) {
  if (navigator.clipboard?.writeText) {
    const copied = await navigator.clipboard.writeText(id).then(() => true, () => false);
    if (copied) return;
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const buffer = document.createElement("textarea");
  buffer.value = id;
  buffer.className = "ticket-id-copy-buffer";
  buffer.setAttribute("readonly", "");
  host.appendChild(buffer);
  try {
    buffer.select();
    if (!document.execCommand("copy")) throw new Error("copy");
  } finally {
    buffer.remove();
    previous?.focus({ preventScroll: true });
  }
}

export function TicketId({ id, copy = false, className = "" }: TicketIdProps) {
  const host = useRef<HTMLSpanElement>(null);
  const [status, setStatus] = useState("");
  return <span ref={host} className={`ticket-id ${className}`}><span className="ticket-id-value">{id}</span>{copy && <><button type="button" aria-label={`Копировать ID обращения ${id}`} onClick={() => { void copyId(id, host.current!).then(() => setStatus("ID скопирован"), () => setStatus("Не удалось скопировать. Выделите ID вручную.")); }}>Копировать ID</button><span role="status">{status}</span></>}</span>;
}

export default TicketId;
