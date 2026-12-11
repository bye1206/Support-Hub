import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import DateTimeRangePicker, { type DateTimeRangeValue } from "./DateTimeRangePicker";
import HistoryOperatorFilter from "./HistoryOperatorFilter";
import TicketId from "./TicketId";
import { formatMoscow } from "./moscow-time";
import { AdminRegisterPaging, AdminRegisterTicket, type RegisterTicket } from "./AdminRegisterShared";
import { useAdminRegisterPaging, useRegisterScroll } from "./AdminRegisterPaging";
import { decodeReviews, emptyReviewFilters, reviewDirectionLabel, reviewIdentity, reviewPeople, reviewQuery, type AdminReview, type ReviewDirection, type ReviewFilters } from "./admin-registers-api";
import "./AdminRegisters.css";

const summaryLabel: Record<ReviewDirection, string> = { support: "Оценки поддержки пользователями (по выборке)", interaction: "Оценки пользователей операторами (по выборке)" };

export type AdminReviewsProps = { token: string; active: boolean; ratingInvalidation?: number; openRequest?: { key: number; operatorId?: string; direction?: ReviewDirection; range?: DateTimeRangeValue } };

function AdminReviewsSession({ token, active, ratingInvalidation = 0, openRequest, handled }: AdminReviewsProps & { handled: MutableRefObject<number | null> }) {
  const [filters, setFilters] = useState<ReviewFilters>({ ...emptyReviewFilters });
  const [applied, setApplied] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<AdminReview | null>(null);
  const [ticket, setTicket] = useState<RegisterTicket | null>(null);
  const [scrollKey, setScrollKey] = useState(0);
  const opener = useRef<HTMLButtonElement | null>(null);
  const returning = useRef(false);
  const page = useAdminRegisterPaging(token, applied === null ? null : `/reviews?${applied}&limit=50`, active, decodeReviews, reviewIdentity, ratingInvalidation, 10, generation);
  const visible = active && (!ticket || Boolean(page.authorizationStatus));
  const scroll = useRegisterScroll(visible, scrollKey);
  useLayoutEffect(() => {
    if (!page.authorizationGeneration) return;
    setSelected(null); setTicket(null); setError("");
    opener.current = null; returning.current = false;
  }, [page.authorizationGeneration]);
  useEffect(() => {
    if (!active || !openRequest || handled.current === openRequest.key) return;
    handled.current = openRequest.key;
    const next: ReviewFilters = { ...emptyReviewFilters, operatorId: openRequest.operatorId || "", direction: openRequest.direction || "all", range: { ...(openRequest.range || emptyReviewFilters.range) } };
    setFilters(next); setTicket(null); setSelected(null); setScrollKey(value => value + 1);
    try { setApplied(reviewQuery(next).toString()); setGeneration(value => value + 1); setError(""); }
    catch (cause) { setApplied(null); setError(cause instanceof Error ? cause.message : "Проверьте фильтры."); }
  }, [active, openRequest, handled]);
  useLayoutEffect(() => {
    if (visible && returning.current) { opener.current?.focus({ preventScroll: true }); returning.current = false; }
  }, [visible]);
  function apply() {
    if (!visible) return;
    try {
      const query = reviewQuery(filters).toString();
      setApplied(query); setGeneration(value => value + 1); setSelected(null); setError(""); setScrollKey(value => value + 1);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Проверьте фильтры."); }
  }
  function reset() {
    setFilters({ ...emptyReviewFilters }); setApplied(null); setSelected(null); setError(""); setGeneration(value => value + 1); setScrollKey(value => value + 1);
  }
  const current = selected && !page.authorizationStatus ? page.items.find(item => item.record_key === selected.record_key) || selected : null;
  const people = current ? reviewPeople(current) : null;
  return <section className="arx" hidden={!active} aria-label="Реестр отзывов">
    <div className="arx-registry" hidden={Boolean(ticket) && !page.authorizationStatus}>
      <header className="arx-header"><div><h1>Отзывы</h1><p>Два направления оценки — отдельные показатели, единый реестр.</p></div><span className="arx-badge">Только чтение</span></header>
      <form className="arx-filters" onSubmit={event => { event.preventDefault(); apply(); }}>
        <label>Направление<select disabled={!visible} value={filters.direction} onChange={event => setFilters({ ...filters, direction: event.target.value as ReviewFilters["direction"], target: "" })}><option value="all">Оба направления</option><option value="support">Пользователь → поддержка</option><option value="interaction">Оператор → пользователь</option></select></label>
        <DateTimeRangePicker label="Период создания" disabled={!visible || Boolean(page.authorizationStatus)} value={filters.range} onChange={range => setFilters({ ...filters, range })} />
        <label>Оценка<select disabled={!visible} value={filters.score} onChange={event => setFilters({ ...filters, score: event.target.value })}><option value="">Все оценки</option><option value="low">Низкие · 1–3</option>{[1, 2, 3, 4, 5].map(score => <option key={score} value={score}>Ровно {score}</option>)}</select></label>
        <label>Текст отзыва<select disabled={!visible} value={filters.hasText} onChange={event => setFilters({ ...filters, hasText: event.target.value as ReviewFilters["hasText"] })}><option value="">Любой</option><option value="true">С текстом</option><option value="false">Без текста</option></select></label>
        <div className="arx-operator"><HistoryOperatorFilter key={page.authorizationGeneration} token={token} active={visible && !page.authorizationStatus} uuidOnly value={filters.operatorId} onChange={operatorId => setFilters({ ...filters, operatorId })} />{filters.direction !== "all" && <small>{filters.direction === "support" ? "Получатель оценки поддержки" : "Автор оценки пользователя"}</small>}</div>
        <label>Пользователь<input type="search" disabled={!visible} value={filters.user} maxLength={500} placeholder="UUID, имя, логин или email" onChange={event => setFilters({ ...filters, user: event.target.value })} /></label>
        <label>ID обращения<input disabled={!visible} value={filters.ticketId} placeholder="Полный UUID" onChange={event => setFilters({ ...filters, ticketId: event.target.value })} /></label>
        {filters.direction === "support" && <label>Получатель поддержки<select disabled={!visible} value={filters.target} onChange={event => setFilters({ ...filters, target: event.target.value as ReviewFilters["target"] })}><option value="">Все получатели</option><option value="AI">ИИ</option><option value="OPERATOR">Оператор</option><option value="unknown">Неизвестно</option></select></label>}
        <div className="arx-actions"><button className="arx-primary" type="submit" disabled={!visible}>Найти</button><button type="button" disabled={!visible} onClick={reset}>Сбросить</button></div>
      </form>
      {error && <p className="arx-error" role="alert">{error}</p>}
      <div className="arx-summary" aria-label="Показатели по применённым фильтрам" aria-busy={page.loading}>
        {(["support", "interaction"] as const).map(direction => { const summary = page.summary?.[direction]; return <article key={direction}><h2>{summaryLabel[direction]}</h2><strong>{summary?.average == null ? "—" : summary.average.toLocaleString("ru-RU", { maximumFractionDigits: 2 })}<small> / 5</small></strong><p>{summary ? `${summary.count} оценок · ${summary.with_text} с текстом` : "Показатели появятся после поиска"}</p></article>; })}
      </div>
      <div className="arx-columns">
        <section className="arx-results" aria-label="Результаты отзывов">
          <header className="arx-section-header"><h2>Оценки</h2><small>{page.loaded ? `В диапазоне: ${page.items.length}` : "По 50 записей"}</small></header>
          <div className="arx-scroll" {...scroll} tabIndex={0}>
            {applied === null && <p className="arx-empty">Выберите период или нажмите «Найти», чтобы посмотреть последние отзывы.</p>}
            {page.items.map(item => { const attribution = reviewPeople(item); return <button type="button" className="arx-review" key={item.record_key} aria-pressed={current?.record_key === item.record_key} onClick={() => setSelected(item)}><span className="arx-review-top"><span className="arx-direction">{reviewDirectionLabel[item.direction]}</span><strong className={item.score <= 3 ? "arx-score arx-score-low" : "arx-score"}>{item.score}/5</strong></span><strong>{attribution.author} → {attribution.recipient}</strong><span className="arx-preview">{item.comment?.trim() ? item.comment : "Без текста отзыва"}</span><span className="arx-review-bottom"><TicketId id={item.ticket_id} /><time>{formatMoscow(item.created_at)}</time></span></button>; })}
            {applied !== null && page.loaded && !page.items.length && <p className="arx-empty">Отзывы по заданным фильтрам не найдены.</p>}
            <AdminRegisterPaging page={page} active={visible} onWindow={direction => { page.changeWindow(direction); setScrollKey(value => value + 1); }} />
          </div>
        </section>
        <aside className="arx-detail" aria-label="Выбранный отзыв">
          {current && people ? <><header className="arx-section-header"><h2>{reviewDirectionLabel[current.direction]}</h2><strong className="arx-score">{current.score}/5</strong></header><div className="arx-detail-scroll"><dl><dt>Автор</dt><dd>{people.author}</dd><dt>Получатель</dt><dd>{people.recipient}</dd><dt>Пользователь</dt><dd>{current.user_login || "Логин неизвестен"}<TicketId id={current.user_id} /></dd>{current.operator_id && <><dt>{current.direction === "support" ? "ID получателя-оператора" : "ID автора-оператора"}</dt><dd><TicketId id={current.operator_id} /></dd></>}<dt>Создано</dt><dd>{formatMoscow(current.created_at)}</dd><dt>Текст обновлён</dt><dd>{formatMoscow(current.reviewed_at)}</dd><dt>Обращение</dt><dd><TicketId id={current.ticket_id} copy /></dd></dl><h3>Полный отзыв</h3><p className="arx-full-text">{current.comment?.trim() ? current.comment : "Без текста отзыва"}</p><button type="button" disabled={!visible} onClick={event => { opener.current = event.currentTarget; setTicket({ ticketId: current.ticket_id, conversationId: current.conversation_id }); }}>Открыть обращение</button></div></> : <p className="arx-empty">Выберите отзыв, чтобы прочитать полный текст и открыть обращение.</p>}
        </aside>
      </div>
    </div>
    {ticket && !page.authorizationStatus && <AdminRegisterTicket key={ticket.ticketId} token={token} ticket={ticket} active={active} refreshKey={ratingInvalidation} onBack={() => { returning.current = true; setTicket(null); }} />}
  </section>;
}

export default function AdminReviews(props: AdminReviewsProps) {
  const handled = useRef<number | null>(null);
  return <AdminReviewsSession key={props.token} {...props} handled={handled} />;
}
