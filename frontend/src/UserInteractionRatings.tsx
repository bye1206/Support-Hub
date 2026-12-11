import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import TicketId from "./TicketId";
import { interactionPayload, interactionRequest, validateInteractionPage, validateInteractionResolve, type InteractionRatingsPage } from "./user-interaction-model";

function useDialogFocus(onClose: () => void) {
  const root = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const dialog = root.current!;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const siblings: { element: HTMLElement; inert: boolean }[] = [];
    let branch: HTMLElement = dialog;
    while (branch.parentElement) {
      for (const element of branch.parentElement.children) {
        if (element !== branch && element instanceof HTMLElement) {
          siblings.push({ element, inert: element.inert });
          element.inert = true;
        }
      }
      branch = branch.parentElement;
    }
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const available = (element: HTMLElement) => !element.closest('[hidden], [inert], [aria-hidden="true"]');
    const scope = () => Array.from(dialog.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')).filter(available).at(-1) ?? dialog;
    const focusable = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]')).filter(element => element.tabIndex >= 0 && available(element));
    const focus = () => { const host = scope(); (focusable(host)[0] ?? host).focus(); };
    const onFocus = (event: FocusEvent) => { if (!scope().contains(event.target as Node)) focus(); };
    const onKey = (event: KeyboardEvent) => {
      const host = scope();
      if (event.key === "Escape" && host === dialog) { event.preventDefault(); event.stopPropagation(); close.current(); }
      if (event.key === "Tab") {
        const items = focusable(host);
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (event.shiftKey ? index <= 0 : index < 0 || index === items.length - 1) {
          event.preventDefault();
          (event.shiftKey ? items.at(-1) : items[0])?.focus();
        }
      }
    };
    focus();
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onKey, true);
      siblings.forEach(({ element, inert }) => { element.inert = inert; });
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return root;
}

type ResolveProps = {
  ticketId: string;
  token: string;
  categories: { category_id: string; name: string; parent_id: string | null; is_active: boolean }[];
  isCurrent: () => boolean;
  onClose: () => void;
  onResolved: () => void;
};

export function InteractionResolveDialog({ ticketId, token, categories, isCurrent, onClose, onResolved }: ResolveProps) {
  const root = useDialogFocus(onClose);
  const id = useId();
  const [category, setCategory] = useState("");
  const [theme, setTheme] = useState("");
  const [score, setScore] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const active = useRef(true);
  const request = useRef<{ category: string; payload: ReturnType<typeof interactionPayload>; busy: boolean } | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit() {
    if (!category || request.current?.busy || !isCurrent()) return;
    const frozen = request.current ?? { category: theme || category, payload: interactionPayload(score, comment), busy: false };
    request.current = frozen;
    frozen.busy = true;
    setBusy(true);
    setLocked(true);
    setError("");
    const valid = () => active.current && isCurrent();
    try {
      const result = await interactionRequest(token, `/tickets/${encodeURIComponent(ticketId)}/resolve`, {
        method: "POST", body: JSON.stringify({ category_id: frozen.category, ...frozen.payload }),
      });
      if (!valid()) return;
      validateInteractionResolve(result, ticketId, frozen.payload.interaction_rating ?? null);
      onResolved();
    } catch (cause) {
      if (valid()) setError(cause instanceof Error ? cause.message : "Не удалось закрыть обращение.");
    } finally {
      frozen.busy = false;
      if (valid()) setBusy(false);
    }
  }
  return <div className="modal-backdrop" role="presentation" onClick={onClose}>
    <div className="modal ad-modal interaction-resolve" ref={root} role="dialog" aria-modal="true" aria-label="Закрыть обращение" tabIndex={-1} onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
      <div className="modal-title">Закрыть обращение · #<TicketId id={ticketId} /></div>
      <label className="resolve-label" htmlFor={`${id}-category`}>Категория обращения
        <select id={`${id}-category`} value={category} disabled={locked} onChange={event => { setCategory(event.target.value); setTheme(""); }}>
          <option value="">Выберите категорию</option>
          {categories.filter(item => item.is_active && !item.parent_id).map(item => <option key={item.category_id} value={item.category_id}>{item.name}</option>)}
        </select>
      </label>
      <label className="resolve-label" htmlFor={`${id}-theme`}>Тема обращения
        <select id={`${id}-theme`} value={theme} disabled={!category || locked} onChange={event => setTheme(event.target.value)}>
          <option value="">Без темы</option>
          {categories.filter(item => item.is_active && item.parent_id === category).map(item => <option key={item.category_id} value={item.category_id}>{item.name}</option>)}
        </select>
      </label>
      <fieldset className="uir-picker" disabled={locked}>
        <legend>Оценка взаимодействия с пользователем</legend>
        <p id={`${id}-hint`}>Необязательно · только для сотрудников. Это не оценка работы поддержки.</p>
        <div className="uir-scores" role="radiogroup" aria-label="Оценка взаимодействия с пользователем" aria-describedby={`${id}-hint`}>
          {[1, 2, 3, 4, 5].map(value => <label key={value}><input type="radio" name={`${id}-score`} value={value} checked={score === value} onChange={() => setScore(value)} /><span>{value}</span></label>)}
        </div>
        <div className="uir-scale"><span>1 — сложно</span><span>5 — отлично</span></div>
        {score !== null && <><button type="button" className="uir-clear" onClick={() => { setScore(null); setComment(""); }}>Убрать оценку</button>
          <label className="uir-comment-label" htmlFor={`${id}-comment`}>Комментарий (необязательно)
            <textarea id={`${id}-comment`} value={comment} maxLength={10000} rows={3} onChange={event => setComment(event.target.value)} />
          </label><small>{comment.length} / 10000</small></>}
      </fieldset>
      {error && <div className="uir-error" role="alert">{error}<p>При повторе отправятся те же категория, оценка и комментарий.</p></div>}
      <button type="button" className="resolve-submit" disabled={!category || busy} onClick={() => void submit()}>{busy ? "Закрываем…" : "Закрыть"}</button>
      <button type="button" className="quiet-action" onClick={onClose}>Отмена</button>
    </div>
  </div>;
}

type RatingsProps = {
  userId: string;
  token: string;
  refreshKey?: string;
  compact?: boolean;
  active?: boolean;
  onCopyTicket?: (ticketId: string) => void;
};

export default function UserInteractionRatings(props: RatingsProps) {
  return <RatingsSession key={`${props.token}:${props.userId}:${Boolean(props.compact)}`} {...props} />;
}

type RatingEntry = InteractionRatingsPage["items"][number];
type RatingFilter = "all" | "low";
type LowState = {
  items: RatingEntry[];
  offset: number;
  hasMore: boolean;
  target: number;
  loading: boolean;
  summary?: InteractionRatingsPage;
  error?: string;
};

const LOW_SCORE = 3;
const PAGE_SIZE = 20;
const LOW_SCAN_PAGES = 10;
const freshLow = (): LowState => ({ items: [], offset: 0, hasMore: true, target: PAGE_SIZE, loading: true });

function RatingScore({ score }: { score: number }) {
  return <span className={`uir-score${score <= LOW_SCORE ? " uir-score--low" : ""}`}>Оценка <span className="uir-score-value">{score}/5</span></span>;
}

function RatingsSession({ userId, token, refreshKey = "", compact = false, active = true, onCopyTicket }: RatingsProps) {
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<RatingFilter>("all");
  const [low, setLow] = useState<LowState>(freshLow);
  const lowController = useRef<AbortController | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const [result, setResult] = useState<{ key: string; page?: InteractionRatingsPage; error?: string } | null>(null);
  const key = `${refreshKey}:${offset}:${attempt}`;
  const loadLow = useRef<(state: LowState) => Promise<void>>(async () => undefined);
  loadLow.current = async (state: LowState) => {
    lowController.current?.abort();
    const controller = new AbortController();
    lowController.current = controller;
    let current: LowState = { ...state, loading: true, error: undefined };
    setLow(current);
    try {
      let requests = 0;
      while (current.hasMore && current.items.length < current.target && requests < LOW_SCAN_PAGES) {
        const requested = current.offset;
        const value = await interactionRequest(token, `/users/${encodeURIComponent(userId)}/interaction-ratings?limit=${PAGE_SIZE}&offset=${requested}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const next = validateInteractionPage(value, userId, requested);
        requests += 1;
        const seen = new Set(current.items.map(item => item.ticket_id));
        current = {
          ...current,
          items: [...current.items, ...next.items.filter(item => item.score <= LOW_SCORE && !seen.has(item.ticket_id))],
          offset: requested + PAGE_SIZE,
          hasMore: next.has_more,
          summary: next,
        };
        setLow(current);
      }
      if (!controller.signal.aborted) setLow({ ...current, loading: false });
    } catch (cause) {
      if (!controller.signal.aborted) setLow({ ...current, loading: false, error: cause instanceof Error ? cause.message : "Не удалось загрузить оценки." });
    }
  };
  useEffect(() => {
    if (compact || filter !== "low" || !active || !visible) return;
    void loadLow.current(freshLow());
    return () => { lowController.current?.abort(); };
  }, [compact, filter, refreshKey, attempt, active, visible]);
  useEffect(() => {
    const visibility = () => {
      const next = document.visibilityState !== "hidden";
      setVisible(next);
      if (next) setAttempt(value => value + 1);
    };
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!active || !visible || (!compact && filter === "low")) { setResult(null); return; }
    const controller = new AbortController();
    setResult(null);
    void interactionRequest(token, `/users/${encodeURIComponent(userId)}/interaction-ratings?limit=20&offset=${offset}`, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) setResult({ key, page: validateInteractionPage(value, userId, offset) });
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) setResult({ key, error: cause instanceof Error ? cause.message : "Не удалось загрузить оценки." });
      });
    return () => controller.abort();
  }, [token, userId, offset, key, active, visible, compact, filter]);
  const page = result?.key === key ? result.page : undefined;
  const error = result?.key === key ? result.error : undefined;
  const lowMode = !compact && filter === "low";
  const stats = lowMode ? low.summary : page;
  const summary = stats && (stats.ratings_count === 0 ? <span>Пока нет оценок</span> : <><strong>{stats.average_score!.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} / 5</strong><span aria-label={`Оценок: ${stats.ratings_count}`}>{compact ? `(${stats.ratings_count})` : `Оценок: ${stats.ratings_count}`}</span></>);
  if (compact) return <div className="uir-section uir-inline" role="group" aria-label="Оценка пользователя">
    <span className="uir-label">Средняя оценка пользователя</span>
    <div className="uir-value">
      {summary}
      {!page && !error && <span role="status">Загрузка…</span>}
      {error && <span className="uir-error" role="alert"><button type="button" className="uir-link" title={error} aria-label={`Оценка недоступна: ${error}. Повторить оценки`} onClick={() => setAttempt(value => value + 1)}>Ошибка · повторить</button></span>}
    </div>
  </div>;
  const selectFilter = (next: RatingFilter) => {
    if (next === filter) return;
    lowController.current?.abort();
    setLow(freshLow());
    setOffset(0);
    setFilter(next);
  };
  const entries = (items: RatingEntry[]) => <div className="uir-list">{items.map(item => <article key={item.ticket_id} className={`uir-entry${item.score <= LOW_SCORE ? " uir-entry--low" : ""}`}>
    <div className="uir-ticket-id"><TicketId id={item.ticket_id} /><RatingScore score={item.score} />{onCopyTicket && <button type="button" aria-label={`Копировать ID обращения ${item.ticket_id}`} onClick={() => onCopyTicket(item.ticket_id)}>Копировать ID</button>}</div>
    <strong>{item.author_name || item.author_id}</strong>
    <p>{item.comment || "Без пояснения"}</p>
  </article>)}</div>;
  const scanned = low.summary ? Math.min(low.offset, low.summary.ratings_count) : 0;
  return <section className="uir-section" aria-label="Отзывы">
    <div className="uir-summary"><span>Оценка пользователя</span>{summary}</div>
    <div className="uir-filters" role="group" aria-label="Фильтр отзывов">
      <button type="button" className="uir-chip" aria-pressed={filter === "all"} onClick={() => selectFilter("all")}>Все</button>
      <button type="button" className="uir-chip" aria-pressed={filter === "low"} onClick={() => selectFilter("low")}>Плохие (1–3)</button>
    </div>
    {lowMode ? <>
      {low.items.length > 0 && entries(low.items)}
      {low.loading && <p role="status">Загрузка оценок…</p>}
      {low.error && <div className="uir-error" role="alert">{low.error} <button type="button" onClick={() => void loadLow.current({ ...low, error: undefined })}>Повторить оценки</button></div>}
      {!low.loading && !low.error && !low.items.length && !low.hasMore && <p className="uir-empty">Плохих оценок нет</p>}
      {!low.loading && low.summary && low.hasMore && <p className="uir-hint">Просмотрено оценок: {scanned} из {low.summary.ratings_count}</p>}
      {!low.loading && !low.error && low.hasMore && <div className="uir-pagination"><button type="button" onClick={() => void loadLow.current({ ...low, target: low.items.length + PAGE_SIZE })}>Показать ещё</button></div>}
    </> : <>
      {!page && !error && <p role="status">Загрузка оценок…</p>}
      {error && <div className="uir-error" role="alert">{error} <button type="button" onClick={() => setAttempt(value => value + 1)}>Повторить оценки</button></div>}
      {page && <>
        {entries(page.items)}
        {!page.items.length && page.ratings_count > 0 && <p>На этой странице оценок нет.</p>}
      </>}
      <nav className="uir-pagination" aria-label="Страницы оценок">
        <button type="button" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 20))}>Назад</button>
        <span>Страница {offset / 20 + 1}</span>
        <button type="button" disabled={!page?.has_more} onClick={() => setOffset(value => value + 20)}>Далее</button>
      </nav>
    </>}
  </section>;
}
