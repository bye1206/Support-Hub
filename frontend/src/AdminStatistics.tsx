import { useEffect, useState } from "react";
import { RatingBadge } from "./RatingBadge";
import type { AdminReviewsProps } from "./AdminReviews";
import { moscowRange, moscowToday, type DateTimeRangeValue } from "./moscow-time";
import "./AdminStatistics.css";

type OperatorStat = { operator_id: string; name: string; email: string; avg_rating: number | null; ratings_count: number };
type Detail = { chats: number; avg_rating: number | null; ratings_count: number; sla_breached: number };
type Ai = { avg_rating: number | null; ratings_count: number; handoffs: number };
type Total = { chats_total: number; chats_open: number; chats_closed: number; avg_rating: number | null; ratings_count: number };
type Period = { mode: "day" | "month" | "all"; value: string };
type ReviewRequest = Omit<NonNullable<AdminReviewsProps["openRequest"]>, "key">;

function periodRange(period: Period): DateTimeRangeValue {
  if (period.mode === "all") return { startDate: "", endDate: "", startTime: "00:00", endTime: "23:59" };
  const startDate = period.mode === "day" ? period.value : `${period.value}-01`;
  const range = { startDate, endDate: startDate, startTime: "00:00", endTime: "23:59" };
  moscowRange(range);
  if (period.mode === "month") {
    const last = new Date(`${startDate}T00:00:00.000Z`);
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(0);
    range.endDate = last.toISOString().slice(0, 10);
  }
  return range;
}

function useStat<T>(token: string, path: string | null, active: boolean, revision: number, onForbidden: (status: number) => void) {
  const scope = JSON.stringify([token, path]);
  const [state, setState] = useState<{ scope: string | null; data?: T; loading: boolean; error: string }>({ scope: null, loading: false, error: "" });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || !path) return;
    const controller = new AbortController();
    setState(previous => ({ scope, data: previous.scope === scope ? previous.data : undefined, loading: true, error: "" }));
    void Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      return fetch(`/api/v1/admin${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    })
      .then(async response => {
        const body = await response.json().catch(() => null);
        if (!response.ok) throw Object.assign(new Error(body?.error?.message || "Не удалось загрузить статистику"), { status: response.status });
        return body as T;
      })
      .then(data => { if (!controller.signal.aborted) setState({ scope, data, loading: false, error: "" }); })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        const status = cause instanceof Error && "status" in cause ? Number(cause.status) : 0;
        const denied = status === 401 || status === 403;
        setState(previous => ({ scope, data: !denied && previous.scope === scope ? previous.data : undefined, loading: false, error: cause instanceof Error ? cause.message : "Не удалось загрузить статистику" }));
        if (denied) { controller.abort(); onForbidden(status); }
      });
    return () => controller.abort();
  }, [token, path, scope, active, revision, retry, onForbidden]);
  return { ...state, data: state.scope === scope ? state.data : undefined, retry: () => setRetry(value => value + 1) };
}

function Status({ loading, error, retry }: { loading: boolean; error: string; retry: () => void }) {
  return <div className="ast-status" aria-live="polite">{loading && <span>Обновляем данные…</span>}{error && <span role="alert">{error} <button type="button" onClick={retry}>Повторить</button></span>}</div>;
}

function duration(seconds?: number) {
  if (seconds === undefined) return "—";
  const minutes = Math.floor(seconds / 60);
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

export default function AdminStatistics({ token, active, ratingInvalidation, openReviews, onForbidden }: { token: string; active: boolean; ratingInvalidation: number; openReviews: (request: ReviewRequest) => void; onForbidden: (status: number) => void }) {
  const [view, setView] = useState<"people" | "ai" | "total">("people");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<OperatorStat | null>(null);
  const [period, setPeriod] = useState<Period>({ mode: "all", value: "" });
  let range: DateTimeRangeValue | undefined;
  let periodError = "";
  try { range = periodRange(period); }
  catch (cause) { periodError = cause instanceof Error ? cause.message : "Проверьте период"; }
  const query = period.mode === "day" ? `period=day&date=${encodeURIComponent(period.value)}` : period.mode === "month" ? `period=month&month=${encodeURIComponent(period.value)}` : "period=all";
  const people = useStat<{ operators: OperatorStat[] }>(token, "/stats/operators?summary_only=true", active && view === "people", ratingInvalidation, onForbidden);
  const detail = useStat<Detail>(token, selected && range ? `/stats/operator/${selected.operator_id}?${query}&summary_only=true` : null, active && view === "people", ratingInvalidation, onForbidden);
  const presence = useStat<Record<string, number>>(token, selected && range ? `/stats/operator/${selected.operator_id}/presence?${query}` : null, active && view === "people", ratingInvalidation, onForbidden);
  const ai = useStat<Ai>(token, "/stats/ai?summary_only=true", active && view === "ai", ratingInvalidation, onForbidden);
  const total = useStat<Total>(token, "/stats/total", active && view === "total", ratingInvalidation, onForbidden);
  const current = people.data?.operators.find(item => item.operator_id === selected?.operator_id) || selected;
  const operators = people.data?.operators.filter(item => `${item.name} ${item.email}`.toLocaleLowerCase("ru").includes(search.trim().toLocaleLowerCase("ru"))) || [];
  return <section className="ast" aria-label="Статистика поддержки">
    <header className="ast-header"><div><h2>Статистика</h2><p>Нагрузка, качество поддержки и присутствие</p></div><div className="ast-switch" role="group" aria-label="Вид статистики">{([["people", "Сотрудники"], ["ai", "ИИ-бот"], ["total", "Вся поддержка"]] as const).map(([key, label]) => <button type="button" key={key} aria-pressed={view === key} onClick={() => setView(key)}>{label}</button>)}</div></header>
    <div hidden={view !== "people"} className="ast-people">
      <aside className="ast-picker" aria-label="Выбор сотрудника">
        <label>Поиск сотрудника<input type="search" placeholder="Поиск: ФИО, логин или почта" value={search} onChange={event => setSearch(event.target.value)} /></label>
        <p className="ast-caption">Рейтинг в списке — за всё время</p><Status {...people} />
        <div className="ast-list">{operators.map(operator => <button type="button" key={operator.operator_id} className="ast-person" aria-pressed={selected?.operator_id === operator.operator_id} onClick={() => setSelected(operator)}><strong>{operator.name || operator.email}</strong><span>{operator.email}</span><RatingBadge value={operator.avg_rating} variant="compact" /></button>)}{people.data && !operators.length && <p className="ast-caption">Сотрудники не найдены</p>}</div>
      </aside>
      <div className="ast-detail" aria-label="Показатели сотрудника">
        {current ? <><h3>{current.name || current.email}</h3><p className="ast-caption">{current.email}</p>
          <div className="ast-period" role="group" aria-label="Общий период показателей">
            {([["day", "За день"], ["month", "За месяц"], ["all", "За всё время"]] as const).map(([mode, label]) => <button type="button" key={mode} aria-pressed={period.mode === mode} onClick={() => setPeriod({ mode, value: mode === "day" ? moscowToday() : mode === "month" ? moscowToday().slice(0, 7) : "" })}>{label}</button>)}
            {period.mode !== "all" && <label>{period.mode === "day" ? "Дата" : "Месяц"}<input type={period.mode === "day" ? "date" : "month"} aria-label={period.mode === "day" ? "Дата показателей" : "Месяц показателей"} value={period.value} onChange={event => setPeriod({ ...period, value: event.target.value || (period.mode === "day" ? moscowToday() : moscowToday().slice(0, 7)) })} /></label>}
          </div>
          <p className="ast-caption">Период: {period.mode === "all" ? "За всё время" : period.value}. Один период для всех карточек и присутствия.</p>
          {periodError && <p className="ap-error" role="alert">{periodError}</p>}
          <Status {...detail} />
          <div className="ast-cards" aria-busy={detail.loading}>
            <article><span>Завершённые обращения</span><strong>{detail.data?.chats ?? "—"}</strong><p>Решённые и закрытые обращения, закреплённые за сотрудником сейчас; период по дате обновления. Не число лично закрытых обращений.</p></article>
            <article><span>Рейтинг оператора</span><RatingBadge value={detail.data?.avg_rating} variant="contextual" />{detail.data && <small>{detail.data.ratings_count} оценок</small>}<p>По сохранённому получателю и времени создания оценки.</p></article>
            <article><span>События нарушения SLA</span><strong>{detail.data?.sla_breached ?? "—"}</strong><p>События в периоде по обращениям, назначенным сотруднику сейчас; не доля обращений.</p></article>
          </div>
          <section className="ast-presence" aria-label="Присутствие"><h3>Присутствие за выбранный период</h3><Status {...presence} /><dl>{([["ACTIVE", "Активен"], ["LUNCH", "На обеде"], ["BREAK", "На перерыве"], ["OFFLINE", "Офлайн"]] as const).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{duration(presence.data?.[key])}</dd></div>)}</dl><p className="ast-caption">Сумма длительностей статусов, не средняя продолжительность рабочего дня.</p></section>
        </> : <div className="ast-empty">Выберите сотрудника слева. Список и поиск останутся доступны.</div>}
      </div>
    </div>
    <div hidden={view !== "ai"} className="ast-ai"><p className="ast-caption">ИИ-бот · за всё время</p><Status {...ai} /><div className="ast-cards"><article><span>Средняя оценка ИИ</span><RatingBadge value={ai.data?.avg_rating} variant="contextual" label="Средняя оценка ИИ" /><small>{ai.data ? `${ai.data.ratings_count} оценок ИИ` : "Нет данных"}</small></article><article><span>Диалоги с принятой передачей оператору</span><strong>{ai.data?.handoffs ?? "—"}</strong><p>Количество диалогов с подтверждённой передачей от ИИ оператору за всё время.</p></article></div><p className="ast-caption">Число обращений, решённых именно ИИ без передачи, этим API не определяется.</p><button type="button" onClick={() => openReviews({})}>Открыть реестр</button></div>
    <div hidden={view !== "total"} className="ast-total"><p className="ast-caption">Вся поддержка · текущее состояние и итоги за всё время</p><Status {...total} /><div className="ast-cards"><article><span>Всего обращений за всё время</span><strong>{total.data?.chats_total ?? "—"}</strong></article><article><span>Открыто сейчас</span><strong>{total.data?.chats_open ?? "—"}</strong><p>Все нетерминальные статусы, включая обработку ИИ.</p></article><article><span>Завершённые за всё время</span><strong>{total.data?.chats_closed ?? "—"}</strong><p>Обращения, которые сейчас решены или закрыты.</p></article><article><span>Средняя оценка поддержки за всё время</span><RatingBadge value={total.data?.avg_rating} variant="contextual" label="Средняя оценка поддержки" /><small>{total.data ? `${total.data.ratings_count} оценок` : "Нет данных"}</small><p>Пользователь → поддержка. Оценки пользователей операторами не включены.</p></article></div></div>
  </section>;
}
