import { useEffect, useId, useState, type KeyboardEvent } from "react";
import HistoryConversation from "./HistoryConversation";
import HistoryDetails, { HistoryReadStatus } from "./HistoryDetails";
import { useHistoryRead } from "./sharedHistoryDetails";
import TicketId from "./TicketId";
import { historyDate, type HistoryDetail } from "./history-api";
import "./HistoryWorkspace.css";
import "./TeamTicketViewer.css";

export type TeamTicketViewerProps = {
  token: string;
  ticketId: string;
  conversationId: string;
  active?: boolean;
  refreshKey?: string | number;
  openFromReview?: boolean;
};

function TeamTicketSession({ token, ticketId, conversationId, active = true, refreshKey = 0, openFromReview = false }: TeamTicketViewerProps) {
  const [tab, setTab] = useState<"chat" | "details">("chat");
  const [reviewsOpen, setReviewsOpen] = useState(openFromReview);
  const id = useId();
  const detail = useHistoryRead<HistoryDetail>(token, `/tickets/${ticketId}?include_messages=false`, active && Boolean(token), refreshKey);
  useEffect(() => { if (openFromReview) { setReviewsOpen(true); setTab("chat"); } }, [openFromReview]);
  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? "chat" : event.key === "End" ? "details" : tab === "chat" ? "details" : "chat";
    setTab(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`[id="${id}-${next}-tab"]`)?.focus({ preventScroll: true });
  }
  const ticket = detail.data;
  const rating = ticket?.rating;
  const interaction = ticket?.interaction_rating;
  const customer = ticket?.user_name || ticket?.user_login || ticket?.user_ad?.full_name || "Пользователь";
  const attributed = rating?.attributed_operator_id;
  const historicalAuthor = ticket?.completion?.assignee;
  const recipient = rating?.target === "AI" ? "ИИ" : attributed ? historicalAuthor?.operator_id === attributed ? historicalAuthor.display_name || historicalAuthor.email || attributed : attributed : "Поддержка";
  return <section className="hw ttv" aria-label="Обращение команды" hidden={!active}>
    <header className="ttv-header"><h2>Обращение <TicketId id={ticketId} /></h2><span>Только чтение</span></header>
    <div className="ttv-tabs" role="tablist" aria-label="Просмотр обращения" onKeyDown={navigateTabs}>
      <button type="button" role="tab" id={`${id}-chat-tab`} aria-controls={`${id}-chat`} aria-selected={tab === "chat"} tabIndex={tab === "chat" ? 0 : -1} onClick={() => setTab("chat")}>Переписка</button>
      <button type="button" role="tab" id={`${id}-details-tab`} aria-controls={`${id}-details`} aria-selected={tab === "details"} tabIndex={tab === "details" ? 0 : -1} onClick={() => setTab("details")}>Детали</button>
    </div>
    <div className="ttv-chat" role="tabpanel" id={`${id}-chat`} aria-labelledby={`${id}-chat-tab`} hidden={tab !== "chat"}>
      <div className="ttv-review-status"><HistoryReadStatus {...detail} /></div>
      {ticket && <details className="ttv-reviews" open={reviewsOpen} onToggle={event => setReviewsOpen(event.currentTarget.open)}>
        <summary>Отзывы об обращении <span>{rating ? `Пользователь → поддержка · ${rating.score}/5` : "Оценки поддержки нет"}{interaction && ` · Оператор → пользователь · ${interaction.score}/5`}</span></summary>
        <div className="ttv-review-body">
          <section aria-label="Пользователь → поддержка"><h3>Пользователь → поддержка{rating && ` · ${rating.score}/5`}</h3>
            {rating ? <><p className="ttv-review-text">{rating.review?.trim() ? rating.review : "Без текста отзыва"}</p><p>Автор: {customer}</p><p>Получатель: {recipient}</p><time>{historyDate(rating.reviewed_at || rating.created_at)}</time></> : <p>Оценки поддержки нет.</p>}
          </section>
          {interaction && <section aria-label="Оператор → пользователь"><h3>Оператор → пользователь · {interaction.score}/5</h3><p className="ttv-review-text">{interaction.comment?.trim() ? interaction.comment : "Без текста отзыва"}</p><p>Автор: {interaction.author_name?.trim() || interaction.author_id || "Оператор"}</p><p>Получатель: {customer}</p><time>{historyDate(interaction.created_at)}</time></section>}
        </div>
      </details>}
      <HistoryConversation token={token} ticketId={ticketId} conversationId={conversationId} active={active && Boolean(token) && tab === "chat"} refreshKey={refreshKey} />
    </div>
    <div className="ttv-details" role="tabpanel" id={`${id}-details`} aria-labelledby={`${id}-details-tab`} hidden={tab !== "details"}>
      <HistoryDetails token={token} ticketId={ticketId} active={active && Boolean(token) && tab === "details"} detail={detail} />
    </div>
  </section>;
}

export function TeamTicketViewer(props: TeamTicketViewerProps) {
  return <TeamTicketSession key={JSON.stringify([props.token, props.ticketId, props.conversationId])} {...props} />;
}

export default TeamTicketViewer;
