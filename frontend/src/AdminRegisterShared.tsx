import { useLayoutEffect, useRef } from "react";
import TeamTicketViewer from "./TeamTicketViewer";
import { HistoryReadStatus } from "./HistoryDetails";
import { useHistoryRead } from "./sharedHistoryDetails";
import type { HistoryDetail } from "./history-api";

export type RegisterTicket = { ticketId: string; conversationId?: string };
export function AdminRegisterTicket({ token, ticket, active, onBack, refreshKey }: { token: string; ticket: RegisterTicket; active: boolean; onBack: () => void; refreshKey?: number }) {
  const back = useRef<HTMLButtonElement>(null);
  const metadata = useHistoryRead<HistoryDetail>(token, `/tickets/${encodeURIComponent(ticket.ticketId)}?include_messages=false`, active && !ticket.conversationId, refreshKey);
  const conversation = ticket.conversationId || metadata.data?.conversation_id;
  useLayoutEffect(() => { if (active) back.current?.focus({ preventScroll: true }); }, [active]);
  return <section className="arx-viewer" hidden={!active} aria-label="Связанное обращение">
    <div className="arx-viewer-bar"><button type="button" ref={back} onClick={onBack}>Назад в реестр</button><span>Независимый просмотр · только чтение</span></div>
    {!ticket.conversationId && <HistoryReadStatus loading={metadata.loading && active} error={metadata.error} retry={metadata.retry} />}
    {conversation ? <TeamTicketViewer token={token} ticketId={ticket.ticketId} conversationId={conversation} active={active} refreshKey={refreshKey} /> : !metadata.loading && !metadata.error && <p role="status">Переписка не найдена. ID можно скопировать в реестре.</p>}
  </section>;
}
export function AdminRegisterPaging({ page, active, onWindow }: { page: { loading: boolean; error: string; more: boolean; capped: boolean; windowIndex: number; refreshing: boolean; load: () => void }; active: boolean; onWindow: (direction: "next" | "previous") => void }) {
  return <div className="arx-paging">
    {page.loading && <span role="status">{page.refreshing ? "Обновление результатов…" : "Загрузка…"}</span>}
    {page.error && <div role="alert"><span>{page.error}</span><button type="button" disabled={!active || page.loading} onClick={page.load}>Повторить</button></div>}
    {page.windowIndex > 0 && <button type="button" disabled={!active || page.loading || page.refreshing} onClick={() => onWindow("previous")}>Предыдущий диапазон</button>}
    {!page.error && page.more && <button type="button" disabled={!active || page.loading || page.refreshing} onClick={() => page.capped ? onWindow("next") : page.load()}>{page.capped ? "Следующий диапазон" : "Загрузить ещё"}</button>}
    {page.capped && <small>В памяти до 500 записей. Следующий диапазон заменит список; к предыдущему можно вернуться.</small>}
  </div>;
}
