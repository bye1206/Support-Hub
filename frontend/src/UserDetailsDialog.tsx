import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { initials } from "./workspace-model";
import UserInteractionRatings from "./UserInteractionRatings";
import "./UserDetailsDialog.css";

export type AdInfo = {
  available: boolean;
  login?: string;
  full_name?: string;
  email?: string;
  title?: string;
  department?: string;
  company?: string;
  phone?: string;
  mobile?: string;
  manager?: string;
  disabled?: boolean | null;
  locked?: boolean | null;
  password_changed_at?: string | null;
  password_expires_at?: string | null;
  groups?: { name: string; description?: string | null }[] | null;
  photo_url?: string;
  synced_at?: string | null;
  demo?: boolean;
  refresh_error?: string;
};

export type UserDetailsTarget = { userId: string; name: string; login?: string; photo?: string };
type Props = {
  user: UserDetailsTarget;
  token: string;
  load: (userId: string, signal: AbortSignal, force?: boolean) => Promise<AdInfo>;
  onClose: () => void;
  initialTab?: "profile" | "interaction";
  interactionRefreshKey?: string;
};

const refreshErrors: Record<string, string> = {
  not_configured: "AD не подключён: нет сервисной учётной записи.",
  no_identity: "Нет логина для поиска в AD.",
  not_found: "Пользователь не найден в AD.",
  unavailable: "AD недоступен. Попробуйте позже.",
};

function dateLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Неизвестно";
  return new Date(value).toLocaleString("ru-RU");
}

async function copyText(text: string, host: HTMLElement) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    if (!host.isConnected) throw new Error("dialog closed");
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.className = "udd-copy-buffer";
  host.append(input);
  try {
    input.select();
    if (!document.execCommand?.("copy")) throw new Error("copy failed");
  } finally {
    input.remove();
    active?.focus({ preventScroll: true });
    selection?.removeAllRanges();
    ranges.forEach(range => selection?.addRange(range));
  }
}

export default function UserDetailsDialog(props: Props) {
  return <UserDetailsSession key={`${props.token}:${props.user.userId}`} {...props} />;
}

function UserDetailsSession({ user, token, load, onClose, initialTab = "profile", interactionRefreshKey }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [tab, setTab] = useState(initialTab === "interaction" ? 3 : 0);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<AdInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [copyNotice, setCopyNotice] = useState("");
  const [photo, setPhoto] = useState("");
  const [brokenPhoto, setBrokenPhoto] = useState("");
  const copyVersion = useRef(0);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [maximized, setMaximized] = useState(false);
  const drag = useRef<{ pointer: number; x: number; y: number; width: number; height: number } | null>(null);
  const mobile = viewport.width <= 600;
  const bounds = { width: Math.max(0, viewport.width - 48), height: Math.max(0, viewport.height - 48) };
  const constrain = (width: number, height: number) => ({
    width: Math.min(bounds.width, Math.max(600, width)),
    height: Math.min(bounds.height, Math.max(560, height)),
  });
  const dimensions = maximized ? bounds : constrain(size?.width ?? 880, size?.height ?? 760);
  useEffect(() => {
    const resize = () => {
      drag.current = null;
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useLayoutEffect(() => {
    const list = root.current?.querySelector<HTMLElement>(".udd-tabs");
    const selected = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !selected) return;
    const frame = list.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.right > frame.right) list.scrollLeft += item.right - frame.right;
    else if (item.left < frame.left) list.scrollLeft -= frame.left - item.left;
  }, [tab, dimensions.width, mobile]);
  const resizeKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Home") { setSize(null); setMaximized(false); }
    else if (event.key === "End") setMaximized(true);
    else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      const step = event.shiftKey ? 10 : 40;
      setSize(constrain(dimensions.width + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0), dimensions.height + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0)));
      setMaximized(false);
    } else return;
    event.preventDefault();
  };

  useLayoutEffect(() => {
    const dialog = root.current!;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const inert: { element: HTMLElement; value: boolean }[] = [];
    let branch: HTMLElement = dialog.parentElement!;
    while (branch.parentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && sibling instanceof HTMLElement) {
          inert.push({ element: sibling, value: sibling.inert });
          sibling.inert = true;
        }
      }
      branch = branch.parentElement;
    }
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled), [tabindex="0"]')).filter(element => !element.closest('[hidden], [inert]'));
    const focusInside = () => (focusable()[0] ?? dialog).focus();
    const onFocus = (event: FocusEvent) => {
      if (!dialog.contains(event.target as Node)) focusInside();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      } else if (event.key === "Tab") {
        const items = focusable();
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (event.shiftKey ? index <= 0 : index < 0 || index === items.length - 1) {
          event.preventDefault();
          (event.shiftKey ? items.at(-1) : items[0])?.focus();
        }
      }
    };
    dialog.querySelector<HTMLButtonElement>(".udd-close")?.focus();
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onKey, true);
    return () => {
      copyVersion.current++;
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onKey, true);
      inert.forEach(({ element, value }) => { element.inert = value; });
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setData(null);
    setError("");
    setExpanded(new Set());
    // Full details are fetched from AD on explicit open or refresh because
    // sensitive account fields are not stored in the organizational cache.
    void load(user.userId, controller.signal, true).then(info => {
      if (!controller.signal.aborted) setData(info);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить данные пользователя.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [user.userId, load, attempt]);

  useEffect(() => {
    if (!data?.available || !data.photo_url) return;
    const controller = new AbortController();
    let objectUrl = "";
    void fetch(`/api/v1/operator/users/${encodeURIComponent(user.userId)}/ad-photo`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    }).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setPhoto(objectUrl);
    }).catch(() => undefined);
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setPhoto("");
    };
  }, [data, token, user.userId]);

  const groups = data?.groups;
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase("ru-RU");
    return (groups ?? []).map((group, index) => ({ ...group, index })).filter(group =>
      group.name.toLocaleLowerCase("ru-RU").includes(term) || (group.description ?? "").toLocaleLowerCase("ru-RU").includes(term));
  }, [groups, query]);
  const name = data?.full_name || user.name;
  const login = data?.login || user.login;
  const avatar = photo || user.photo || "";
  const tabs = ["Профиль", "Учётная запись", `Группы · ${groups ? groups.length : "—"}`, "Отзывы"];
  const copy = async (value: string, label: string) => {
    const version = ++copyVersion.current;
    setCopyNotice("");
    try {
      await copyText(value, root.current!);
      if (version === copyVersion.current) setCopyNotice(`Скопировано: ${label}`);
    } catch {
      if (version === copyVersion.current) setCopyNotice("Не удалось скопировать. Выделите текст и скопируйте вручную.");
    }
  };
  const copyButton = (value: string, label: string, notice = label) => (
    <button type="button" className="udd-copy" aria-label={`Копировать ${label}`} title={`Копировать ${label}`} onClick={() => void copy(value, notice)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M15 8V4H4v11h4" /></svg>
    </button>
  );
  const fields = (rows: [string, string | undefined | null][]) => <dl className="udd-fields">{rows.map(([label, value]) => (
    <div key={label}><dt>{label}</dt><dd><span>{value || "Не указано"}</span>{value && copyButton(value, label)}</dd></div>
  ))}</dl>;
  const tabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  };

  return <div className="udd-backdrop" onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <div className="udd-dialog udd-user-details" style={mobile ? undefined : dimensions} ref={root} role="dialog" aria-modal="true" aria-label="Полная информация пользователя" tabIndex={-1} onKeyDown={event => event.stopPropagation()}>
      <header className="udd-header">
        <div className="udd-avatar">{avatar && avatar !== brokenPhoto ? <img src={avatar} alt="" onError={() => setBrokenPhoto(avatar)} /> : initials(name)}</div>
        <div className="udd-identity"><span>Информация пользователя</span><h2>{name}</h2><div>{login || "Логин не указан"}{login && copyButton(login, "логин")}</div></div>
        <button type="button" className="udd-maximize" hidden={mobile} aria-label={maximized ? "Восстановить размер окна" : "Развернуть окно"} title={maximized ? "Восстановить размер окна" : "Развернуть окно"} aria-pressed={maximized} onClick={() => setMaximized(value => !value)}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1" />{maximized && <path d="M9 5V2h13v13h-3" />}</svg></button>
        <button type="button" className="udd-close" aria-label="Закрыть информацию пользователя" onClick={onClose}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
      </header>
      <div className="udd-source">
        <div>{loading ? "Запрос данных из AD…" : data?.demo ? "Источник: демонстрационные данные" : data?.refresh_error && data.available ? "Источник: сохранённые данные AD" : data?.available ? "Источник: AD · ответ на запрос обновления" : "Источник: AD · данные недоступны"}
          {!loading && <small>Синхронизация профиля: {dateLabel(data?.synced_at)}</small>}
        </div>
        <button type="button" className="udd-action" disabled={loading} onClick={() => setAttempt(value => value + 1)}>{loading ? "Загрузка…" : error || !data?.available || data.refresh_error ? "Повторить" : "Обновить из AD"}</button>
      </div>
      {data?.refresh_error && <div className="udd-warning" role="alert">{refreshErrors[data.refresh_error] || "Не удалось обновить данные из AD."} {data.available ? "Показана сохранённая копия; данные могут быть устаревшими." : "Данные пользователя недоступны."}</div>}
      <div className="udd-tabs" role="tablist" aria-label="Разделы информации пользователя">{tabs.map((label, index) => <button type="button" key={index} id={`${id}-tab-${index}`} role="tab" aria-selected={tab === index} aria-controls={`${id}-panel`} tabIndex={tab === index ? 0 : -1} onClick={() => setTab(index)} onKeyDown={event => tabKey(event, index)}>{label}</button>)}</div>
      <div id={`${id}-panel`} className={`udd-panel${tab === 2 ? " udd-panel-groups" : ""}`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`} tabIndex={0} aria-busy={tab !== 3 && loading}>
        {tab === 3 ? <UserInteractionRatings userId={user.userId} token={token} refreshKey={interactionRefreshKey} onCopyTicket={ticketId => void copy(ticketId, "ID обращения")} /> : loading ? <div className="udd-loading" role="status"><span>Загружаем данные пользователя…</span>{Array.from({ length: 6 }, (_, index) => <div className="udd-skeleton" key={index} />)}</div> : error ? <div className="udd-empty" role="alert">{error}<p>Повторите запрос кнопкой «Повторить».</p></div> : !data?.available ? <div className="udd-empty">Данные пользователя не получены.<p>Проверьте подключение AD и повторите запрос.</p></div> : tab === 0 ? <div className="udd-profile">
          <section><h3>Организация</h3>{fields([["Должность", data.title], ["Подразделение", data.department], ["Компания", data.company], ["Руководитель", data.manager]])}</section>
          <section><h3>Контакты</h3>{fields([["Почта", data.email], ["Рабочий телефон", data.phone], ["Мобильный телефон", data.mobile]])}</section>
        </div> : tab === 1 ? <section className="udd-account"><h3>Состояние в AD</h3>{fields([
          ["Логин", data.login],
          ["Учётная запись", data.disabled === true ? "Отключена" : data.disabled === false ? "Включена" : "Неизвестно"],
          ["Блокировка", data.locked === true ? "Заблокирована" : data.locked === false ? "Не заблокирована" : "Неизвестно"],
          ["Пароль изменён", dateLabel(data.password_changed_at)],
          ["Пароль истекает", dateLabel(data.password_expires_at)],
        ])}<p className="udd-hint">Отсутствующие признаки и даты не означают активную учётную запись или бессрочный пароль. Данные доступа не сохраняются в кэше профиля.</p></section> : <>
          <div className="udd-group-tools"><p>Только прямое членство в AD</p><label htmlFor={`${id}-search`}>Поиск по названию и описанию</label><input id={`${id}-search`} type="search" value={query} placeholder="Найти группу…" onChange={event => setQuery(event.target.value)} /><span role="status">{groups ? `${filtered.length} из ${groups.length}` : "Количество неизвестно"}</span></div>
          <div className="udd-group-scroll" tabIndex={0} role="region" aria-label="Прямые группы пользователя">
            {!groups ? <div className="udd-empty">Сведения о группах не получены. Повторите обновление из AD.</div> : !groups.length ? <div className="udd-empty">Прямые группы не найдены в AD.</div> : !filtered.length ? <div className="udd-empty">По вашему запросу группы не найдены.</div> : <table className="udd-groups"><thead><tr><th scope="col">Название</th><th scope="col">Описание</th></tr></thead><tbody>{filtered.map(group => {
              const description = group.description || "Описание не указано";
              const long = description.length > 180;
              const open = expanded.has(group.index);
              return <tr key={group.index}><td><div className="udd-group-name"><span>{group.name}</span>{copyButton(group.name, `название группы ${group.name}`, "название группы")}</div></td><td><span id={`${id}-description-${group.index}`}>{long && !open ? `${description.slice(0, 180)}…` : description}</span>{long && <button type="button" className="udd-expand" aria-expanded={open} aria-controls={`${id}-description-${group.index}`} aria-label={`${open ? "Свернуть" : "Развернуть"} описание ${group.name}`} onClick={() => setExpanded(previous => { const next = new Set(previous); if (open) next.delete(group.index); else next.add(group.index); return next; })}>{open ? "Свернуть" : "Показать полностью"}</button>}</td></tr>;
            })}</tbody></table>}
          </div>
        </>}
      </div>
      <footer className="udd-footer">
        <span role="status">{copyNotice || "Корпоративный каталог · Support Hub"}</span>
        <div className="udd-size-tools" hidden={mobile}>
          <button type="button" className="udd-expand" onClick={() => { setSize(null); setMaximized(false); }}>Сбросить размер</button>
          <span id={`${id}-resize-help`} className="udd-visually-hidden">Перетащите угол или используйте стрелки для ширины и высоты. Shift — шаг 10 пикселей, Home — сброс, End — развернуть.</span>
          <button type="button" className="udd-resize" aria-label="Изменить размер окна" aria-describedby={`${id}-resize-help`} title="Изменить размер окна: перетащите или используйте стрелки" onKeyDown={resizeKey}
            onPointerDown={event => {
              if (event.button !== 0 || mobile) return;
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, ...dimensions };
            }}
            onPointerMove={event => {
              const start = drag.current;
              if (!start || start.pointer !== event.pointerId) return;
              setMaximized(false);
              setSize(constrain(start.width + (event.clientX - start.x) * 2, start.height + (event.clientY - start.y) * 2));
            }}
            onPointerUp={event => { if (drag.current?.pointer === event.pointerId) { drag.current = null; event.currentTarget.releasePointerCapture(event.pointerId); } }}
            onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
          ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20 20 4M11 20l9-9m-2 9 2-2" /></svg></button>
        </div>
      </footer>
    </div>
  </div>;
}
