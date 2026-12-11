import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import AdminReviews, { type AdminReviewsProps } from "./AdminReviews";
import AdminAudit from "./AdminAudit";
import AdminStatistics from "./AdminStatistics";
import AdminDistribution from "./AdminDistribution";
import { RatingBadge } from "./RatingBadge";
import AdminCategories, { type Category, type CategoryRequest } from "./AdminCategories";
import "./AdminPanel.css";

type Role = "OPERATOR" | "SUPERVISOR" | "ADMIN";
type Props = { auth: { token: string }; selfId: string; role: Role; onRoleChange: (role: Role) => void; ratingInvalidation?: number };
type Operator = { operator_id: string; email: string; display_name: string | null; role: Role; is_active: boolean; presence_status?: string; max_active_tickets: number; avg_rating?: number | null };
type Tag = { tag_id: string; name: string; is_active: boolean };
type Overview = { tickets: number; active_operators: number };
type Section = "overview" | "stats" | "reviews" | "distribution" | "operators" | "categories" | "tags" | "audit";
const sections: [Section, string][] = [["overview", "Обзор"], ["stats", "Статистика"], ["reviews", "Отзывы и оценки"], ["distribution", "Распределение"], ["operators", "Сотрудники"], ["categories", "Категории"], ["tags", "Теги"], ["audit", "Аудит"]];
const roleLabels: Record<Role, string> = { OPERATOR: "Оператор", SUPERVISOR: "Супервайзер", ADMIN: "Администратор" };
const presenceLabels: Record<string, string> = { ACTIVE: "Активен", LUNCH: "Обед", BREAK: "Перерыв", OFFLINE: "Офлайн" };
const deactivateHint = "Отключить учётную запись: сотрудник не сможет войти, его открытые обращения будут переданы выбранному оператору";
const errorStatus = (cause: unknown) => cause instanceof Error && "status" in cause ? Number(cause.status) : 0;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : "Не удалось выполнить запрос";

async function api<T>(token: string, path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1${path}`, { method, signal, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error?.message || "Не удалось выполнить запрос"), { status: response.status });
  return data as T;
}

function Modal({ title, onClose, busy, error, wide = false, children }: { title: string; onClose: () => void; busy: boolean; error: string; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  return <div className="ap-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) close.current(); }}><div ref={ref} className={`ap-dialog${wide ? " ap-dialog-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onKeyDown={event => {
    if (event.key === "Escape" && !busy) { event.stopPropagation(); close.current(); }
    if (event.key === "Tab") {
      const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')).filter(node => node.getClientRects().length > 0);
      const first = nodes[0]; const last = nodes.at(-1);
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }}><header><h2>{title}</h2><button type="button" aria-label="Закрыть окно" disabled={busy} onClick={onClose}>×</button></header>{error && <p className="ap-error" role="alert">{error}</p>}{busy && <p role="status">Сохраняем…</p>}{children}</div></div>;
}

function AdminSession({ auth: { token }, selfId, role, onRoleChange, ratingInvalidation = 0, onForbidden }: Props & { onForbidden: (status: number) => void }) {
  const [section, setSection] = useState<Section>("overview");
  const [visited, setVisited] = useState<Set<Section>>(new Set(["overview"]));
  const [visible, setVisible] = useState(!document.hidden);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [operators, setOperators] = useState<Operator[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const resourceGeneration = useRef(0);
  const [employee, setEmployee] = useState<Operator | null>(null);
  const [reassignTo, setReassignTo] = useState("");
  const [limitDrafts, setLimitDrafts] = useState<Record<string, string>>({});
  const [statusDrafts, setStatusDrafts] = useState<Record<string, string>>({});
  const [employeeSearch, setEmployeeSearch] = useState("");
  const [tagName, setTagName] = useState("");
  const [editingTag, setEditingTag] = useState<Tag | null>(null);
  const [reviewRequest, setReviewRequest] = useState<AdminReviewsProps["openRequest"]>();
  const requestKey = useRef(0);
  const safeSection = section === "operators" && role !== "ADMIN" || role === "OPERATOR" && ["categories", "tags", "distribution"].includes(section) ? "overview" : section;
  const nav = sections.filter(([key]) => (key !== "operators" || role === "ADMIN") && (!["categories", "tags", "distribution"].includes(key) || role !== "OPERATOR"));

  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (safeSection !== section) setSection(safeSection);
  }, [safeSection, section]);
  useEffect(() => {
    return () => { mutation.current?.abort(); mutation.current = null; };
  }, []);
  useEffect(() => {
    mutation.current?.abort(); mutation.current = null;
    setPending(false); setEmployee(null); setError("");
  }, [role]);

  const employeeRevision = safeSection === "operators" ? ratingInvalidation : 0;
  useEffect(() => {
    if (!visible || ["stats", "reviews", "audit", "distribution"].includes(safeSection)) { setLoading(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    let inFlight = false;
    const load = async (quiet = false) => {
      if (inFlight || signal.aborted || document.hidden) return;
      inFlight = true;
      const generation = resourceGeneration.current;
      const current = () => !signal.aborted && !mutation.current && generation === resourceGeneration.current;
      if (!quiet) setLoading(true);
      try {
        if (safeSection === "overview") {
          const data = await api<Overview>(token, "/admin/overview", signal);
          if (current()) setOverview(data);
        } else if (safeSection === "operators" && role === "ADMIN") {
          const data = await api<{ operators: Operator[] }>(token, "/admin/operators", signal);
          if (current()) setOperators(data.operators);
        } else if (safeSection === "categories") {
          const data = await api<{ categories: Category[] }>(token, "/admin/categories", signal);
          if (current()) setCategories(data.categories);
        } else if (safeSection === "tags") {
          const data = await api<{ tags: Tag[] }>(token, "/admin/tags", signal);
          if (current()) setTags(data.tags);
        }
        if (current()) setLoadError("");
      } catch (cause) {
        if (signal.aborted) return;
        const status = errorStatus(cause);
        if (status === 401 || status === 403) { controller.abort(); onForbidden(status); }
        else if (current()) setLoadError(messageOf(cause));
      }
      finally { inFlight = false; if (!signal.aborted) setLoading(false); }
    };
    queueMicrotask(() => void load());
    const timer = safeSection === "operators" ? window.setInterval(() => { if (!mutation.current) void load(true); }, 15000) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [token, safeSection, role, visible, employeeRevision, reload, onForbidden]);

  function navigate(next: Section) {
    if (pending) return;
    setSection(next); setVisited(values => new Set([...values, next]));
    setError(""); setLoadError(""); setNotice("");
    setEmployee(null);
  }
  async function mutate(action: (signal: AbortSignal) => Promise<void>) {
    if (mutation.current) return;
    const controller = new AbortController(); mutation.current = controller;
    resourceGeneration.current += 1;
    setPending(true); setError(""); setNotice("");
    try { await action(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) {
        const status = errorStatus(cause);
        if (status === 401 || status === 403) onForbidden(status);
        else setError(messageOf(cause));
      }
    }
    finally { if (mutation.current === controller) { resourceGeneration.current += 1; mutation.current = null; setPending(false); } }
  }
  function replaceOperator(updated: Operator) {
    setOperators(items => items.map(item => item.operator_id === updated.operator_id ? updated : item));
  }
  function changeRole(operator: Operator, nextRole: Role) {
    if (role !== "ADMIN") return;
    void mutate(async signal => {
      const updated = await api<Operator>(token, `/admin/operators/${operator.operator_id}/role`, signal, "PATCH", { role: nextRole });
      if (signal.aborted) return;
      replaceOperator(updated);
      if (updated.operator_id === selfId) onRoleChange(updated.role);
    });
  }
  function changeLimit(operator: Operator) {
    if (role !== "ADMIN" || !(operator.operator_id in limitDrafts)) return;
    const limit = Number(limitDrafts[operator.operator_id]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) { setError("Лимит должен быть целым числом от 1 до 100."); return; }
    if (limit === operator.max_active_tickets) return;
    void mutate(async signal => {
      const updated = await api<Operator>(token, `/admin/operators/${operator.operator_id}/limit`, signal, "PATCH", { max_active_tickets: limit });
      if (!signal.aborted) { replaceOperator(updated); setLimitDrafts(values => { const next = { ...values }; delete next[operator.operator_id]; return next; }); }
    });
  }
  function changeStatus(operator: Operator, status: string) {
    if (role !== "ADMIN" || mutation.current || status === (operator.presence_status ?? "ACTIVE")) return;
    const name = operator.display_name || operator.email;
    setStatusDrafts(values => ({ ...values, [operator.operator_id]: status }));
    void mutate(async signal => {
      try {
        const updated = await api<Operator>(token, `/admin/operators/${operator.operator_id}/status`, signal, "PUT", { status });
        if (!signal.aborted) { replaceOperator(updated); setNotice(`Статус сотрудника «${name}»: ${presenceLabels[updated.presence_status || status] || status}`); }
      } catch (cause) {
        if (signal.aborted || [401, 403].includes(errorStatus(cause))) throw cause;
        throw new Error(`Не удалось изменить статус сотрудника «${name}». ${messageOf(cause)}`);
      } finally {
        setStatusDrafts(values => { const next = { ...values }; delete next[operator.operator_id]; return next; });
      }
    });
  }
  function deactivate() {
    if (role !== "ADMIN" || !employee || employee.operator_id === selfId) return;
    void mutate(async signal => {
      const updated = await api<Operator>(token, `/admin/operators/${employee.operator_id}/deactivate`, signal, "POST", { reassign_to: reassignTo || null });
      if (!signal.aborted) { replaceOperator(updated); setEmployee(null); setNotice("Профиль отключён. Обращения обработаны согласно выбранному переназначению."); }
    });
  }
  function saveTag(event: FormEvent, editing = false) {
    event.preventDefault();
    void mutate(async signal => {
      const tag = await api<Tag>(token, editing ? `/admin/tags/${editingTag?.tag_id}` : "/admin/tags", signal, editing ? "PUT" : "POST", { name: editing ? editingTag?.name : tagName });
      if (!signal.aborted) { setTags(items => [...items.filter(item => item.tag_id !== tag.tag_id), tag]); if (editing) setEditingTag(null); else setTagName(""); }
    });
  }
  function setDirectoryActive(kind: "categories" | "tags", id: string, active: boolean) {
    void mutate(async signal => {
      await api(token, `/admin/${kind}/${id}/${active ? "activate" : "deactivate"}`, signal, "POST");
      if (signal.aborted) return;
      if (kind === "categories") setCategories(items => items.map(item => item.category_id === id ? { ...item, is_active: active } : item));
      else setTags(items => items.map(item => item.tag_id === id ? { ...item, is_active: active } : item));
    });
  }
  function removeTag(tag: Tag) {
    void mutate(async signal => {
      let result: { links_removed: number };
      try { result = await api(token, `/admin/tags/${tag.tag_id}`, signal, "DELETE"); }
      catch (cause) {
        if (signal.aborted || !messageOf(cause).includes("принудительное")) throw cause;
        if (!window.confirm(`Тег «${tag.name}» привязан к обращениям. Удалить его и снять с этих обращений?`)) return;
        result = await api(token, `/admin/tags/${tag.tag_id}?force=true`, signal, "DELETE");
      }
      if (!signal.aborted) { setTags(items => items.filter(item => item.tag_id !== tag.tag_id)); setNotice(`Тег «${tag.name}» удалён${result.links_removed ? `, снят с ${result.links_removed} обращений` : ""}`); }
    });
  }
  const categoryRequest: CategoryRequest = <T,>(path: string, signal: AbortSignal, method?: string, body?: unknown) => api<T>(token, path, signal, method, body);
  const modalOpen = employee;
  const modalProps = { busy: pending, error };
  const active = (key: Section) => safeSection === key && visible;

  return <section className="admin-panel" aria-label="Административная панель">
    <header className="ap-header"><div><span>SUPPORT HUB / УПРАВЛЕНИЕ</span><h1>Панель управления</h1></div><span className="ap-role">{roleLabels[role]}</span></header>
    <div className="ap-layout">
      <nav className="ap-nav" aria-label="Разделы панели">{nav.map(([key, label]) => <button type="button" key={key} disabled={pending} aria-current={safeSection === key ? "page" : undefined} onClick={() => navigate(key)}>{label}</button>)}</nav>
      <label className="ap-mobile-nav">Раздел панели<select value={safeSection} disabled={pending} onChange={event => navigate(event.target.value as Section)}>{nav.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <main className="ap-main">
        {!modalOpen && safeSection !== "distribution" && (error || notice || loadError || loading || pending) && <div className="ap-feedback">{loadError && <p className="ap-error" role="alert">{loadError} <button onClick={() => setReload(value => value + 1)}>Повторить</button></p>}{error && <p className="ap-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{loading && <span role="status">Загружаем данные…</span>}{pending && <span role="status">Сохраняем…</span>}</div>}
        <div className="ap-page" hidden={safeSection !== "overview"}><h2>Обзор</h2><p className="ap-intro">Состояние рабочего пространства</p><div className="ap-cards"><article><span>Обращений в системе</span><strong>{overview?.tickets ?? "—"}</strong></article><article><span>Активных операторов</span><strong>{overview?.active_operators ?? "—"}</strong></article></div><div className="ap-note"><h3>Доступы</h3><p>Ваша роль: {roleLabels[role]}. Действия проверяются сервером.</p><p>Выберите раздел слева. Реестры отзывов и аудита загружаются только после поиска.</p></div></div>
        {visited.has("stats") && <div className="ap-page ap-stat-page" hidden={safeSection !== "stats"}><AdminStatistics token={token} active={active("stats")} ratingInvalidation={ratingInvalidation} onForbidden={onForbidden} openReviews={request => { setReviewRequest({ ...request, key: ++requestKey.current }); navigate("reviews"); }} /></div>}
        {visited.has("reviews") && <div className="ap-register" hidden={safeSection !== "reviews"}><AdminReviews token={token} active={active("reviews")} ratingInvalidation={ratingInvalidation} openRequest={reviewRequest} /></div>}
        {visited.has("audit") && <div className="ap-register" hidden={safeSection !== "audit"}><AdminAudit token={token} active={active("audit")} {...{ ratingInvalidation }} /></div>}
        <div className="ap-page" hidden={safeSection !== "operators" || role !== "ADMIN"}>
          <h2>Сотрудники</h2><p className="ap-intro">Профили, роли и лимиты нагрузки. Если лимит достигнут, передача обращения ожидает освобождения места.</p>
          {role === "ADMIN" && <><label className="ap-search">Поиск сотрудника<input type="search" value={employeeSearch} onChange={event => setEmployeeSearch(event.target.value)} placeholder="Имя или email" /></label><div className="ap-table-wrap" role="region" aria-label="Таблица сотрудников" tabIndex={0}><table className="ap-table"><colgroup><col className="ap-col-identity" /><col className="ap-col-role" /><col className="ap-col-rating" /><col className="ap-col-limit" /><col className="ap-col-status" /><col className="ap-col-action" /></colgroup><thead><tr><th>Сотрудник</th><th>Роль</th><th>Рейтинг оператора</th><th>Лимит</th><th>Статус</th><th>Действие</th></tr></thead><tbody>{operators.filter(operator => `${operator.display_name} ${operator.email}`.toLowerCase().includes(employeeSearch.trim().toLowerCase())).map(operator => <tr key={operator.operator_id}><td><strong>{operator.display_name || operator.email}</strong><span>{operator.email}</span></td><td><select aria-label={`Роль ${operator.email}`} value={operator.role} disabled={!operator.is_active || pending} onChange={event => changeRole(operator, event.target.value as Role)}>{Object.entries(roleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></td><td><RatingBadge value={operator.avg_rating} variant="contextual" /></td><td><input type="number" min={1} max={100} step={1} aria-label={`Лимит обращений ${operator.email}`} value={limitDrafts[operator.operator_id] ?? operator.max_active_tickets} disabled={!operator.is_active || pending} onChange={event => setLimitDrafts(values => ({ ...values, [operator.operator_id]: event.target.value }))} onBlur={() => changeLimit(operator)} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} /></td><td>{operator.is_active ? <select aria-label={`Статус ${operator.email}`} value={statusDrafts[operator.operator_id] ?? operator.presence_status ?? "ACTIVE"} disabled={pending} aria-busy={operator.operator_id in statusDrafts} onChange={event => changeStatus(operator, event.target.value)}>{Object.entries(presenceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select> : <span className="ap-state">Отключён</span>}</td><td>{operator.is_active && operator.operator_id !== selfId && <button disabled={pending} aria-label={`Отключить ${operator.email}`} title={deactivateHint} onClick={() => { setEmployee(operator); setReassignTo(""); setError(""); }}>Отключить</button>}</td></tr>)}</tbody></table></div>{!loading && !operators.length && <p className="ap-intro">Сотрудников пока нет</p>}</>}
        </div>
        {visited.has("distribution") && role !== "OPERATOR" && <div className="ap-page" hidden={safeSection !== "distribution"}><AdminDistribution token={token} selfId={selfId} active={active("distribution")} ratingInvalidation={ratingInvalidation} Dialog={Modal} onBusyChange={setPending} onForbidden={onForbidden} /></div>}
        <div className="ap-page" hidden={safeSection !== "categories"}><h2>Категории</h2><p className="ap-intro">Два уровня: категория → тема. Используются при решении обращений.</p><AdminCategories categories={categories} setCategories={setCategories} pending={pending} request={categoryRequest} mutate={mutate} onNotice={setNotice} onStale={setLoadError} /></div>
        <div className="ap-page" hidden={safeSection !== "tags"}><h2>Теги</h2><p className="ap-intro">Метки для группировки и поиска обращений.</p><form className="ap-form" onSubmit={event => saveTag(event)}><label>Название тега<input required maxLength={100} placeholder="Название тега" value={tagName} onChange={event => setTagName(event.target.value)} /></label><button disabled={pending} type="submit">Добавить</button></form><div className="ap-directory">{[...tags].sort((a, b) => a.name.localeCompare(b.name, "ru")).map(tag => <div className="ap-directory-row" key={tag.tag_id}>{editingTag?.tag_id === tag.tag_id ? <form className="ap-form" onSubmit={event => saveTag(event, true)}><label>Название<input required maxLength={100} value={editingTag.name} onChange={event => setEditingTag({ ...editingTag, name: event.target.value })} /></label><button disabled={pending} type="submit">Сохранить</button><button type="button" onClick={() => setEditingTag(null)}>Отмена</button></form> : <><div><strong>{tag.name}</strong><small>{tag.is_active ? "Активен" : "Отключён"}</small></div><div className="ap-actions">{tag.is_active && <button disabled={pending} onClick={() => setEditingTag(tag)}>Изменить</button>}<button disabled={pending} onClick={() => setDirectoryActive("tags", tag.tag_id, !tag.is_active)}>{tag.is_active ? "Отключить" : "Включить"}</button><button disabled={pending} onClick={() => removeTag(tag)}>Удалить</button></div></>}</div>)}</div></div>
      </main>
    </div>
    {employee && role === "ADMIN" && <Modal title="Отключение сотрудника" onClose={() => setEmployee(null)} {...modalProps}><p><strong>{employee.display_name || employee.email}</strong><br />{employee.email}</p><p>Сотрудник больше не сможет входить. Подтвердите отключение и выберите, кому передать активные обращения.</p><label>Кому переназначить обращения<select aria-label={`Кому переназначить обращения ${employee.email}`} value={reassignTo} disabled={pending} onChange={event => setReassignTo(event.target.value)}><option value="">Без переназначения</option>{operators.filter(candidate => candidate.is_active && candidate.operator_id !== employee.operator_id).map(candidate => <option key={candidate.operator_id} value={candidate.operator_id}>{candidate.display_name || candidate.email}</option>)}</select></label><div className="ap-actions"><button className="ap-danger" disabled={pending} onClick={deactivate}>Подтвердить отключение</button><button disabled={pending} onClick={() => setEmployee(null)}>Отмена</button></div></Modal>}
  </section>;
}

function AdminAccessSession(props: Props) {
  const { auth: { token }, role } = props;
  const [denied, setDenied] = useState(false);
  const check = useRef<AbortController | null>(null);
  const callback = useRef(props.onRoleChange);
  callback.current = props.onRoleChange;
  useEffect(() => () => check.current?.abort(), []);
  const onForbidden = useCallback((status: number) => {
    setDenied(true);
    if (check.current || status !== 403) return;
    const controller = new AbortController(); check.current = controller;
    void api<{ role: Role }>(token, "/operator/me", controller.signal)
      .then(profile => {
        if (!controller.signal.aborted && profile.role !== role && ["ADMIN", "SUPERVISOR", "OPERATOR"].includes(profile.role)) callback.current(profile.role);
      })
      .catch(() => {});
  }, [token, role]);
  if (denied) return <section className="admin-panel" aria-label="Административная панель"><div className="ap-page"><h1>Доступ запрещён</h1><p role="alert">Данные панели удалены. Проверьте роль или войдите заново.</p></div></section>;
  return <AdminSession {...props} onForbidden={onForbidden} />;
}

export function AdminPanel(props: Props) {
  return <AdminAccessSession key={JSON.stringify([props.auth.token, props.role])} {...props} />;
}
