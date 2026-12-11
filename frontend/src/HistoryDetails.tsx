import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useHistoryRead, type HistoryDetailState } from "./sharedHistoryDetails";
import UserDetailsDialog, { type AdInfo } from "./UserDetailsDialog";
import TicketId from "./TicketId";
import { historyDate, historyMoveLabel, historyRequest, historyStatusName, type HistoryDetail, type HistoryMove } from "./history-api";
import { operatorAuthorName, type SlaHistoryEvent } from "./workspace-model";
import { formatSlaHistoryEvent } from "./sla-history";

export type HistoryUserLoader = (userId: string, signal: AbortSignal, force?: boolean) => Promise<AdInfo>;

export function HistoryReadStatus({ loading, error, retry }: { loading: boolean; error: string; retry: () => void }) {
  return <>{loading && <p role="status">Загрузка…</p>}{error && <p role="alert">{error} <button type="button" onClick={retry}>Повторить</button></p>}</>;
}

function HistoryEvents({ token, ticketId, active }: { token: string; ticketId: string; active: boolean }) {
  const moves = useHistoryRead<{ events: HistoryMove[] }>(token, `/tickets/${ticketId}/assignment-history`, active);
  const sla = useHistoryRead<{ events: SlaHistoryEvent[] }>(token, `/tickets/${ticketId}/sla-history`, active);
  return <>
    <section><h3>Перемещения</h3><HistoryReadStatus {...moves} />
      {moves.data && !moves.data.events.length && <p>Перемещений нет.</p>}
      {moves.data?.events.map((move, index) => <p key={index}>{historyMoveLabel(move)}<time>{historyDate(move.created_at)}</time></p>)}
    </section>
    <section><h3>Статусы и SLA</h3><HistoryReadStatus {...sla} />
      {sla.data && !sla.data.events.length && <p>Событий нет.</p>}
      {sla.data?.events.map((event, index) => <p key={index}>{formatSlaHistoryEvent(event)}<time>{historyDate(event.changed_at)}</time></p>)}
    </section>
  </>;
}

const reasons: Record<string, string> = { operator_resolved: "Решено оператором", operator_closed: "Закрыто оператором", ai_resolved: "Решено ИИ", session_timeout: "Истекло время сессии" };
const priorities: Record<string, string> = { NORMAL: "Обычный", LOW: "Низкий", HIGH: "Высокий", URGENT: "Срочный", CRITICAL: "Критический" };

export default function HistoryDetails({ token, ticketId, active, loadUserDetails, detail: sharedDetail, headerAction }: { token: string; ticketId: string; active: boolean; loadUserDetails?: HistoryUserLoader; detail?: HistoryDetailState; headerAction?: ReactNode }) {
  const ownDetail = useHistoryRead<HistoryDetail>(token, `/tickets/${ticketId}?include_messages=false`, active && !sharedDetail);
  const detail = sharedDetail ?? ownDetail;
  const [eventsOpen, setEventsOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  // The read-only history dialog fetches full AD fields only when opened.
  const fallbackLoad = useCallback<HistoryUserLoader>(
    (userId, signal, force) =>
      historyRequest<AdInfo>(token, `/users/${encodeURIComponent(userId)}/ad-info${force ? "?force=true" : ""}`, signal),
    [token],
  );
  useEffect(() => { if (!active) setUserOpen(false); }, [active]);
  const ticket = detail.data;
  const completion = ticket?.completion;
  const summary = ticket?.sla_summary;
  return <aside className="hw-details" aria-label="Детали исторического обращения">
    <header className="hw-details-header"><h2>Детали обращения <TicketId id={ticketId} /></h2>{headerAction}</header>
    <HistoryReadStatus {...detail} />
    {ticket && <>
      <section><h3>Пользователь</h3><strong>{ticket.user_name || ticket.user_ad?.full_name || "Пользователь"}</strong>
        <dl><dt>Логин</dt><dd>{ticket.user_login || ticket.user_ad?.login || "—"}</dd><dt>Почта</dt><dd>{ticket.user_ad?.email || "—"}</dd><dt>Руководитель</dt><dd>{ticket.user_ad?.manager || "—"}</dd></dl>
        <button type="button" disabled={!active} onClick={() => setUserOpen(true)}>Полная информация</button>
      </section>
      <section><h3>Обращение</h3><dl>
        <dt>Статус</dt><dd>{historyStatusName[ticket.status]}</dd>
        <dt>Оператор</dt><dd>{ticket.assignee_name || "Без назначения"}</dd>
        <dt>Почта оператора</dt><dd>{ticket.assignee_email || "—"}</dd>
        <dt>Приоритет</dt><dd>{priorities[ticket.priority] || "Не указан"}</dd>
        <dt>Создано</dt><dd>{historyDate(ticket.created_at)}</dd>
        <dt>Обновлено</dt><dd>{historyDate(ticket.updated_at)}</dd>
        <dt>Последнее решение</dt><dd>{historyDate(ticket.resolved_at)}</dd>
        <dt>Последнее закрытие</dt><dd>{historyDate(ticket.closed_at)}</dd>
        <dt>Теги</dt><dd>{ticket.tags.join(", ") || "Без тегов"}</dd>
      </dl></section>
      <section><h3>Завершение обращения</h3>{completion ? <>
        <dl><dt>Результат</dt><dd>{historyStatusName[completion.status]}</dd>
          <dt>Завершено</dt><dd>{historyDate(completion.completed_at)}</dd>
          <dt>Причина</dt><dd>{completion.reason ? reasons[completion.reason] || "Причина не распознана" : "Причина не сохранена"}</dd>
          <dt>Категория при завершении</dt><dd>{completion.category_path === null ? "Историческая категория неизвестна" : completion.category_path.map(item => item.name).join(" → ") || "Без категории"}</dd>
          <dt>Ответственный при завершении</dt><dd>{completion.assignee ? completion.assignee.display_name || completion.assignee.email || "Оператор" : completion.snapshot_source === "legacy_unknown" ? "Исторический ответственный неизвестен" : "Без назначения"}</dd>
        </dl>{completion.snapshot_source === "legacy_unknown" && <p>Старое обращение: исторический снимок не сохранён.</p>}
      </> : <p>Сведения о завершении отсутствуют.</p>}</section>
      <section><h3>Исторические специалисты</h3>{ticket.historical_participants?.length ? ticket.historical_participants.map(person => <div key={person.participation_id} className="hw-participant">
        <strong>{person.display_name || person.email || operatorAuthorName(null, person.operator_id)}</strong>
        <p>Присоединился: {historyDate(person.joined_at)}</p><p>{person.left_at ? `Покинул чат: ${historyDate(person.left_at)}` : "Выход не зафиксирован"}</p>
        {person.snapshot_source === "legacy_unknown" && <small>Исторические данные сохранены не полностью.</small>}
      </div>) : <p>Участие специалистов не зафиксировано.</p>}</section>
      <section><h3>Исторический SLA</h3>{summary ? <><dl>
        <dt>Последний записанный срок</dt><dd>{summary.deadline_source === "recorded" ? historyDate(summary.last_deadline) : "Исторический срок неизвестен"}</dd>
        <dt>Соблюдён</dt><dd>{summary.recorded_met_events}</dd><dt>Нарушен</dt><dd>{summary.recorded_breach_events}</dd>
        <dt>Старые события без снимка</dt><dd>{summary.legacy_events}</dd>
      </dl>{(summary.legacy_events > 0 || summary.deadline_source === "legacy_unknown") && <p>Старые события не позволяют восстановить точный срок SLA.</p>}</> : <p>Исторические данные SLA отсутствуют.</p>}</section>
      <section><h3>Пользователь → поддержка</h3>{ticket.rating ? <>
        <strong>{ticket.rating.score}/5</strong><p className="hw-review">{ticket.rating.review || "Без пояснения"}</p>
        <p>Автор: {ticket.user_name || ticket.user_login || "Пользователь"}</p><time>{historyDate(ticket.rating.reviewed_at || ticket.rating.created_at)}</time>
        <p>Получатель: {ticket.rating.target === "AI" ? "ИИ" : "Поддержка"}</p>
        {ticket.rating.attributed_operator_id && <p>Оператор: {completion?.assignee?.operator_id === ticket.rating.attributed_operator_id ? completion.assignee.display_name || completion.assignee.email || ticket.rating.attributed_operator_id : ticket.rating.attributed_operator_id}</p>}
      </> : <p>Оценки поддержки нет.</p>}</section>
      <section><h3>Оператор → пользователь</h3>{ticket.interaction_rating ? <>
        <strong>{ticket.interaction_rating.score}/5</strong><p className="hw-review">{ticket.interaction_rating.comment || "Без пояснения"}</p>
        <p>Автор: {operatorAuthorName(ticket.interaction_rating.author_name, ticket.interaction_rating.author_id)}</p><time>{historyDate(ticket.interaction_rating.created_at)}</time>
      </> : <p>Оценки взаимодействия нет.</p>}</section>
      <details onToggle={event => setEventsOpen(event.currentTarget.open)}><summary>Перемещения, статусы и SLA</summary><HistoryEvents token={token} ticketId={ticketId} active={active && eventsOpen} /></details>
      {userOpen && active && <UserDetailsDialog user={{ userId: ticket.user_id, name: ticket.user_name || "Пользователь", login: ticket.user_login || undefined }} token={token} load={loadUserDetails || fallbackLoad} onClose={() => setUserOpen(false)} />}
    </>}
  </aside>;
}
