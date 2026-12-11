import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UserDetailsDialog, { type AdInfo } from "./UserDetailsDialog";
import styles from "./UserDetailsDialog.css?raw";

const user = { userId: "user-a", name: "Анна", login: "anna" };
const card: AdInfo = { available: true, full_name: "Анна Иванова", login: "anna", title: "Инженер", department: "Поддержка", company: "Компания", manager: "Руководитель", email: "anna@test", phone: "123", mobile: "456", disabled: false, locked: false, groups: [], synced_at: "2026-11-20T10:00:00Z" };
const loadCard = () => vi.fn().mockResolvedValue(card);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const openGroups = () => fireEvent.click(screen.getByRole("tab", { name: /Группы/ }));
const openAccount = () => fireEvent.click(screen.getByRole("tab", { name: "Учётная запись" }));
const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("structured user details", () => {
  it("keeps scoped SVG header controls and profile structure inside history ancestors", async () => {
    render(<div className="hw"><aside className="hw-details"><UserDetailsDialog user={user} token="token" load={loadCard()} onClose={vi.fn()} /></aside></div>);
    await screen.findByText("Инженер");
    const dialog = screen.getByRole("dialog");
    expect(dialog.matches(".udd-user-details.udd-dialog")).toBe(true);
    expect(styles).toContain('.udd-user-details.udd-dialog[role="dialog"] {');
    const controls = /& \.udd-close, & \.udd-maximize \{([^}]+)\}/.exec(styles)![1];
    for (const rule of ["display: grid", "place-items: center", "width: 36px", "height: 36px", "padding: 0", "line-height: 1;"]) expect(controls).toContain(rule);
    const svg = /& \.udd-close svg, & \.udd-maximize svg, & \.udd-resize svg \{([^}]+)\}/.exec(styles)![1];
    for (const rule of ["display: block", "width: 20px", "height: 20px"]) expect(svg).toContain(rule);
    expect(styles).not.toContain("!important");
    for (const name of ["Закрыть информацию пользователя", "Развернуть окно"]) {
      const button = within(dialog).getByRole("button", { name });
      expect(button.textContent).toBe("");
      expect(button.querySelector('svg[viewBox="0 0 24 24"][aria-hidden="true"]')).not.toBeNull();
    }
    expect(dialog.querySelectorAll(".udd-profile > section > .udd-fields")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Развернуть окно" }));
    expect(screen.getByRole("button", { name: "Восстановить размер окна" }).getAttribute("aria-pressed")).toBe("true");
  });
  it("opens on the profile with grouped fields, no flat group list and only supplied synchronization time", async () => {
    const load = vi.fn().mockResolvedValue({ ...card, groups: [{ name: "Hidden group" }] });
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    expect(screen.getByText("Загружаем данные пользователя…")).toBeTruthy();
    await screen.findByText("Инженер");
    expect(screen.getByRole("tab", { name: "Профиль" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Организация")).toBeTruthy();
    expect(screen.getByText("Контакты")).toBeTruthy();
    expect(screen.queryByText("Hidden group")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/Синхронизация профиля:/).textContent).toContain(new Date(card.synced_at!).toLocaleString("ru-RU"));
    expect(load.mock.calls[0][0]).toBe(user.userId);
  });

  it.each([undefined, null])("does not interpret absent cached flags (%s) as active, unlocked or password never expires", async missing => {
    const load = vi.fn().mockResolvedValue({ available: true, title: "Кэш", disabled: missing, locked: missing, refresh_error: "unavailable" });
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    await screen.findByText("Кэш");
    expect(screen.getByRole("alert").textContent).toContain("устаревшими");
    expect(screen.getByText(/Источник: сохранённые данные AD/)).toBeTruthy();
    expect(screen.getByText("Синхронизация профиля: Неизвестно")).toBeTruthy();
    openAccount();
    expect(within(screen.getByRole("tabpanel")).getAllByText("Неизвестно")).toHaveLength(4);
    expect(screen.queryByText(/^(Активна|Включена|Не заблокирована)$/)).toBeNull();
    openGroups();
    expect(screen.getByText(/Сведения о группах не получены/)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Группы · —" })).toBeTruthy();
  });

  it("shows explicit flags and invalid or past password dates without fabricated days", async () => {
    const load = vi.fn().mockResolvedValue({ ...card, disabled: true, locked: true, password_changed_at: "invalid", password_expires_at: "2025-01-01T00:00:00Z" });
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    openAccount();
    expect(screen.getByText("Отключена")).toBeTruthy();
    expect(screen.getByText("Заблокирована")).toBeTruthy();
    expect(screen.getByText(new Date("2025-01-01T00:00:00Z").toLocaleString("ru-RU"))).toBeTruthy();
    expect(screen.queryByText(/Invalid Date|через -/)).toBeNull();
  });

  it("searches ALL names and full descriptions case-insensitively, preserves totals, expands long descriptions and copies full names", async () => {
    const groups = Array.from({ length: 350 }, (_, index) => ({ name: `Группа-${index}-${"LongName".repeat(10)}`, description: `Описание ${index} ` + "Подробности ".repeat(30) + (index === 349 ? "ХвОсТоВоЙ ПоИсК" : "") }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const load = vi.fn().mockResolvedValue({ ...card, groups });
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    openGroups();
    expect(screen.getAllByRole("row")).toHaveLength(351);
    expect(screen.getByText("350 из 350")).toBeTruthy();
    search(" хвостовой поиск ");
    expect(screen.getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText("1 из 350")).toBeTruthy();
    expect(screen.queryByText(groups[349].description)).toBeNull();
    const expand = screen.getByRole("button", { name: /Развернуть описание/ });
    fireEvent.click(expand);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(groups[349].description)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `Копировать название группы ${groups[349].name}` }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(groups[349].name));
    search("ГРУППА-348-");
    expect(screen.getByText(groups[348].name)).toBeTruthy();
    search("missing");
    expect(screen.getByText("0 из 350")).toBeTruthy();
    expect(screen.getByText(/По вашему запросу/)).toBeTruthy();
    search("");
    expect(screen.getAllByRole("row")).toHaveLength(351);
  });

  it("distinguishes an empty group list and demo source", async () => {
    render(<UserDetailsDialog user={user} token="token" load={vi.fn().mockResolvedValue({ ...card, demo: true })} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    expect(screen.getByText("Источник: демонстрационные данные")).toBeTruthy();
    openGroups();
    expect(screen.getByText("Прямые группы не найдены в AD.")).toBeTruthy();
    expect(screen.getByText("0 из 0")).toBeTruthy();
  });

  it.each(["not_configured", "no_identity", "not_found", "unavailable"])("offers retry for unavailable data (%s)", async refresh_error => {
    const load = vi.fn().mockResolvedValueOnce({ available: false, refresh_error }).mockResolvedValue(card);
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    await screen.findByText("Данные пользователя не получены.");
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await screen.findByText("Инженер");
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders a request failure locally and retries with a skeleton instead of stale access data", async () => {
    const pending = deferred<AdInfo>();
    const load = vi.fn().mockRejectedValueOnce(new Error("Ошибка 403")).mockResolvedValueOnce(card).mockReturnValueOnce(pending.promise);
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Ошибка 403");
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await screen.findByText("Инженер");
    openAccount();
    expect(screen.getByText("Включена")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Обновить из AD" }));
    expect(screen.queryByText("Включена")).toBeNull();
    expect(screen.getByRole("tabpanel").getAttribute("aria-busy")).toBe("true");
    await act(async () => pending.resolve({ available: true, refresh_error: "unavailable" }));
    expect(screen.queryByText("Включена")).toBeNull();
  });
});

describe("user details lifecycle and keyboard", () => {
  it.each([false, true])("guards A to B races including stale failures (%s)", async fail => {
    const a = deferred<AdInfo>();
    const b = deferred<AdInfo>();
    const load = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const view = render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    const signal = load.mock.calls[0][1] as AbortSignal;
    view.rerender(<UserDetailsDialog user={{ userId: "user-b", name: "Борис" }} token="token" load={load} onClose={vi.fn()} />);
    expect(screen.queryByText("Анна")).toBeNull();
    expect(signal.aborted).toBe(true);
    await act(async () => b.resolve({ ...card, full_name: "Борис", login: "boris", title: "Другой профиль" }));
    await act(async () => { if (fail) a.reject(new Error("stale error")); else a.resolve(card); });
    expect(screen.getByText("Другой профиль")).toBeTruthy();
    expect(screen.queryByText("Инженер")).toBeNull();
    expect(screen.queryByText("stale error")).toBeNull();
  });

  it("clears previously loaded data immediately on user or auth changes", async () => {
    const pending = deferred<AdInfo>();
    const load = vi.fn().mockResolvedValueOnce(card).mockReturnValue(pending.promise);
    const view = render(<UserDetailsDialog user={user} token="old-auth" load={load} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    view.rerender(<UserDetailsDialog user={{ userId: "b", name: "Борис" }} token="old-auth" load={load} onClose={vi.fn()} />);
    expect(screen.queryByText("Инженер")).toBeNull();
    const signal = load.mock.calls[1][1] as AbortSignal;
    view.rerender(<UserDetailsDialog user={{ userId: "b", name: "Борис" }} token="new-auth" load={load} onClose={vi.fn()} />);
    expect(signal.aborted).toBe(true);
    expect(screen.queryByText("Инженер")).toBeNull();
  });

  it("ignores pending responses after close/reopen and restores profile/search defaults", async () => {
    const old = deferred<AdInfo>();
    const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ ...card, groups: [{ name: "New group" }] });
    function Host() {
      const [open, setOpen] = useState(false);
      return <><button type="button" onClick={() => setOpen(true)}>Открыть</button>{open && <UserDetailsDialog user={user} token="token" load={load} onClose={() => setOpen(false)} />}</>;
    }
    render(<Host />);
    fireEvent.click(screen.getByText("Открыть"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect((load.mock.calls[0][1] as AbortSignal).aborted).toBe(true);
    fireEvent.click(screen.getByText("Открыть"));
    await screen.findByText("Инженер");
    await act(async () => old.resolve({ ...card, title: "Old response" }));
    expect(screen.queryByText("Old response")).toBeNull();
    openGroups();
    search("old");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByText("Открыть"));
    await screen.findByText("Инженер");
    expect(screen.queryByRole("searchbox")).toBeNull();
    openGroups();
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
  });

  it("authenticates photo requests, ignores late photos and revokes object URLs", async () => {
    const pending = deferred<Blob>();
    const createObjectURL = vi.fn(() => "blob:current-photo");
    const revokeObjectURL = vi.fn();
    class PhotoURL extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    }
    vi.stubGlobal("URL", PhotoURL);
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, blob: () => pending.promise }).mockResolvedValue({ ok: true, blob: async () => new Blob(["photo"]) });
    vi.stubGlobal("fetch", fetchMock);
    const load = vi.fn().mockResolvedValue({ ...card, photo_url: "/api/v1/operator/users/user-a/ad-photo" });
    const view = render(<UserDetailsDialog user={user} token="old-token" load={load} onClose={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/operator/users/user-a/ad-photo");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer old-token");
    view.rerender(<UserDetailsDialog user={{ userId: "user-b", name: "Борис" }} token="new-token" load={load} onClose={vi.fn()} />);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/v1/operator/users/user-b/ad-photo");
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer new-token");
    await act(async () => pending.resolve(new Blob(["old"])));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:current-photo");
  });

  it("survives StrictMode effect replay and ignores the aborted request", async () => {
    const old = deferred<AdInfo>();
    const load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(card);
    render(<StrictMode><UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} /></StrictMode>);
    await screen.findByText("Инженер");
    expect((load.mock.calls[0][1] as AbortSignal).aborted).toBe(true);
    await act(async () => old.resolve({ ...card, title: "Old" }));
    expect(screen.queryByText("Old")).toBeNull();
  });

  it("supports roving tabs, focus trapping, Escape and focus restoration without submitting a parent form", async () => {
    const submit = vi.fn(event => event.preventDefault());
    const load = loadCard();
    function Host() {
      const [open, setOpen] = useState(false);
      return <form onSubmit={submit}><button type="button" onClick={() => setOpen(true)}>Открыть</button>{open && <UserDetailsDialog user={user} token="token" load={load} onClose={() => setOpen(false)} />}</form>;
    }
    render(<Host />);
    const trigger = screen.getByText("Открыть");
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByText("Инженер");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Закрыть информацию пользователя" }));
    const profile = screen.getByRole("tab", { name: "Профиль" });
    profile.focus();
    fireEvent.keyDown(profile, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Учётная запись" }));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Отзывы" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(profile);
    fireEvent.keyDown(profile, { key: "ArrowLeft" });
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(profile);
    const dialog = screen.getByRole("dialog");
    const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input, [tabindex="0"]'));
    items.at(-1)!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(items.at(-1));
    trigger.focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(Array.from(dialog.querySelectorAll("button")).every(button => button.type === "button")).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe("");
  });
});

describe("user details window sizing", () => {
  const viewport = (width: number, height: number) => {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", height);
    fireEvent(window, new Event("resize"));
  };

  it("resizes both dimensions with labelled keyboard controls, constrains extremes, maximizes and resets all tabs without reloading", async () => {
    viewport(1440, 1000);
    const load = vi.fn().mockResolvedValue({ ...card, groups: [{ name: "Группа" }] });
    render(<UserDetailsDialog user={user} token="token" load={load} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    const dialog = screen.getByRole("dialog");
    const handle = screen.getByRole("button", { name: "Изменить размер окна" });
    expect(dialog.classList.contains("udd-user-details")).toBe(true);
    expect(dialog.style.width).toBe("880px");
    expect(dialog.style.height).toBe("760px");
    expect(document.getElementById(handle.getAttribute("aria-describedby")!)?.textContent).toContain("стрелки");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(dialog.style.width).toBe("920px");
    expect(dialog.style.height).toBe("770px");
    openGroups();
    const region = screen.getByRole("region", { name: "Прямые группы пользователя" });
    expect(region.tabIndex).toBe(0);
    expect(region.parentElement?.classList.contains("udd-panel-groups")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Развернуть окно" }));
    expect(dialog.style.width).toBe("1392px");
    expect(dialog.style.height).toBe("952px");
    expect(screen.getByRole("button", { name: "Восстановить размер окна" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Восстановить размер окна" }));
    expect(dialog.style.width).toBe("920px");
    expect(dialog.style.height).toBe("770px");
    for (let i = 0; i < 30; i++) { fireEvent.keyDown(handle, { key: "ArrowLeft" }); fireEvent.keyDown(handle, { key: "ArrowUp" }); }
    expect(dialog.style.width).toBe("600px");
    expect(dialog.style.height).toBe("560px");
    for (let i = 0; i < 30; i++) { fireEvent.keyDown(handle, { key: "ArrowRight" }); fireEvent.keyDown(handle, { key: "ArrowDown" }); }
    expect(dialog.style.width).toBe("1392px");
    expect(dialog.style.height).toBe("952px");
    fireEvent.click(screen.getByRole("button", { name: "Сбросить размер" }));
    expect(dialog.style.width).toBe("880px");
    expect(dialog.style.height).toBe("760px");
    fireEvent.keyDown(handle, { key: "End" });
    viewport(800, 650);
    expect(dialog.style.width).toBe("752px");
    expect(dialog.style.height).toBe("602px");
    fireEvent.keyDown(handle, { key: "Home" });
    openAccount();
    expect(dialog.style.width).toBe("752px");
    expect(load).toHaveBeenCalledOnce();
  });

  it("resizes with the captured corner pointer, clamps to the viewport and stops after release or cancel", async () => {
    viewport(1440, 1000);
    vi.stubGlobal("PointerEvent", MouseEvent);
    render(<UserDetailsDialog user={user} token="token" load={loadCard()} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    const handle = screen.getByRole("button", { name: "Изменить размер окна" });
    const dialog = screen.getByRole("dialog");
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { clientX: 150, clientY: 150 });
    expect(dialog.style.width).toBe("980px");
    expect(dialog.style.height).toBe("860px");
    expect(document.activeElement).toBe(handle);
    fireEvent.pointerMove(handle, { clientX: 10000, clientY: 10000 });
    expect(dialog.style.width).toBe("1392px");
    expect(dialog.style.height).toBe("952px");
    fireEvent.pointerUp(handle);
    fireEvent.pointerMove(handle, { clientX: 0, clientY: 0 });
    expect(dialog.style.width).toBe("1392px");
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerCancel(handle);
    fireEvent.pointerMove(handle, { clientX: 0, clientY: 0 });
    expect(dialog.style.width).toBe("1392px");
  });

  it("switches to fixed mobile sizing and excludes hidden resize controls from the focus trap", async () => {
    viewport(1440, 900);
    render(<UserDetailsDialog user={user} token="token" load={loadCard()} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    fireEvent.click(screen.getByRole("button", { name: "Развернуть окно" }));
    viewport(390, 740);
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.width).toBe("");
    expect(dialog.style.height).toBe("");
    expect(screen.queryByRole("button", { name: "Изменить размер окна" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Восстановить размер окна" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Сбросить размер" })).toBeNull();
    openGroups();
    const region = screen.getByRole("region", { name: "Прямые группы пользователя" });
    region.focus();
    fireEvent.keyDown(region, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Копировать логин" }));
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(region);
  });
});

describe("user details clipboard", () => {
  it.each(["missing", "denied"])("uses a safe HTTP fallback when clipboard is %s", async mode => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "missing" ? undefined : { writeText } });
    const execCommand = vi.fn(() => {
      expect(document.querySelector<HTMLTextAreaElement>(".udd-copy-buffer")?.value).toBe(card.email);
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    render(<UserDetailsDialog user={user} token="token" load={loadCard()} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    const button = screen.getByRole("button", { name: "Копировать Почта" });
    button.focus();
    fireEvent.click(button);
    await screen.findByText("Скопировано: Почта");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector(".udd-copy-buffer")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("reports fallback failure without throwing or leaving a textarea", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn(() => false) });
    render(<UserDetailsDialog user={user} token="token" load={loadCard()} onClose={vi.fn()} />);
    await screen.findByText("Инженер");
    fireEvent.click(screen.getByRole("button", { name: "Копировать Почта" }));
    await screen.findByText(/Не удалось скопировать/);
    expect(document.querySelector(".udd-copy-buffer")).toBeNull();
  });
});
