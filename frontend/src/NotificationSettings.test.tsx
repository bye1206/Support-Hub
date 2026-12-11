import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NotificationSettings from "./NotificationSettings";
import { useNotificationAlerts } from "./notification-alerts";
import type { NotificationAlerts } from "./notification-alerts";

function model(patch: Partial<NotificationAlerts> = {}): NotificationAlerts {
  return {
    settings: { volume: 65, preset: "classic", desktopEnabled: false },
    setVolume: vi.fn(), setPreset: vi.fn(), desktopStatus: "default", setDesktopEnabled: vi.fn(),
    requestDesktopPermission: vi.fn(), requestingPermission: false, previewSound: vi.fn(),
    soundStatus: "locked", persistenceBlocked: false, notify: vi.fn(), ...patch,
  };
}
function expand() { fireEvent.click(screen.getByRole("button", { name: /Настройки оповещений/ })); }
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("NotificationSettings", () => {
  it.each([
    [true, "granted", "Рабочий стол: включён"],
    [true, "denied", "Рабочий стол: запрещён браузером"],
    [true, "default", "Рабочий стол: нужно разрешение"],
    [true, "unsupported", "Рабочий стол: недоступен"],
    [true, "error", "Рабочий стол: недоступен"],
    [false, "granted", "Рабочий стол: выключен в профиле"],
  ] as const)("distinguishes opt-in %s from browser permission %s in summary and footer", (enabled, status, summary) => {
    render(<NotificationSettings alerts={model({ desktopStatus: status, settings: { volume: 65, preset: "classic", desktopEnabled: enabled } })} />);
    expect(screen.getByRole("button", { name: /Настройки оповещений/ }).textContent).toContain(summary);
    expand();
    expect(screen.getByText(new RegExp(`Настройка профиля: ${enabled ? "включена" : "выключена"}`))).toBeTruthy();
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(enabled);
    expect(screen.getByText(/Доставка возможна только с разрешением браузера/)).toBeTruthy();
  });

  it("uses a collapsed accessible button with hidden controls compatible with the center focus trap", () => {
    const { container } = render(<NotificationSettings alerts={model()} />);
    const toggle = screen.getByRole("button", { name: /Настройки оповещений/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("details")).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    const body = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(body?.hidden).toBe(true);
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expand();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("slider", { name: "Громкость" })).toBeTruthy();
    expand();
    expect(body?.hidden).toBe(true);
    expect(screen.queryByRole("button", { name: "Проверить звук" })).toBeNull();
  });

  it("exposes classic presets and five exclusive MP3s, a labeled volume range and explicit preview", () => {
    const alerts = model();
    render(<NotificationSettings alerts={alerts} />);
    expand();
    const volume = screen.getByRole("slider", { name: "Громкость" });
    expect(volume.getAttribute("min")).toBe("0");
    expect(volume.getAttribute("max")).toBe("100");
    expect(volume.getAttribute("aria-valuetext")).toBe("65%");
    fireEvent.change(volume, { target: { value: "32" } });
    expect(alerts.setVolume).toHaveBeenCalledWith(32);
    const select = screen.getByRole("combobox", { name: "Мелодия" });
    expect(screen.getAllByRole("option")).toHaveLength(8);
    for (let number = 1; number <= 5; number++) expect(screen.getByRole("option", { name: `Эксклюзив ${number}` }).getAttribute("value")).toBe(`exclusive-${number}`);
    expect(screen.queryByRole("option", { name: /сирена/i })).toBeNull();
    fireEvent.change(select, { target: { value: "clear" } });
    expect(alerts.setPreset).toHaveBeenCalledWith("clear");
    fireEvent.change(select, { target: { value: "exclusive-5" } });
    expect(alerts.setPreset).toHaveBeenCalledWith("exclusive-5");
    fireEvent.click(screen.getByRole("button", { name: "Проверить звук" }));
    expect(alerts.previewSound).toHaveBeenCalledTimes(1);
  });

  it("labels zero volume as muted including preview", () => {
    render(<NotificationSettings alerts={model({ settings: { volume: 0, preset: "soft", desktopEnabled: false } })} />);
    expand();
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe("Без звука");
    expect(screen.getByText(/в том числе при проверке/)).toBeTruthy();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("soft");
  });

  it.each([
    ["denied", /Измените разрешение/],
    ["insecure", /HTTPS/],
    ["unsupported", /не поддерживает уведомления рабочего стола/],
  ] as const)("explains desktop status %s without a permission prompt button", (status, text) => {
    render(<NotificationSettings alerts={model({ desktopStatus: status, settings: { volume: 65, preset: "classic", desktopEnabled: true } })} />);
    expand();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Разрешить в браузере" })).toBeNull();
    expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(false);
  });

  it("shows blocked sound and persistence guidance and disables unsupported preview", () => {
    const { rerender } = render(<NotificationSettings alerts={model({ soundStatus: "blocked", persistenceBlocked: true })} />);
    expand();
    expect(screen.getByText(/Браузер заблокировал звук/)).toBeTruthy();
    expect(screen.getByText(/Хранилище браузера недоступно/)).toBeTruthy();
    rerender(<NotificationSettings alerts={model({ soundStatus: "unsupported" })} />);
    expect((screen.getByRole("button", { name: "Проверить звук" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/не поддерживает звук/)).toBeTruthy();
  });

  it("keeps opt-in separate and disables duplicate pending requests", () => {
    const alerts = model();
    const { rerender } = render(<NotificationSettings alerts={alerts} />);
    expand();
    fireEvent.click(screen.getByRole("checkbox", { name: "Уведомления рабочего стола" }));
    expect(alerts.setDesktopEnabled).toHaveBeenCalledWith(true);
    expect(alerts.requestDesktopPermission).not.toHaveBeenCalled();
    const enabled = { ...alerts, settings: { ...alerts.settings, desktopEnabled: true } };
    rerender(<NotificationSettings alerts={enabled} />);
    fireEvent.click(screen.getByRole("button", { name: "Разрешить в браузере" }));
    expect(alerts.requestDesktopPermission).toHaveBeenCalledTimes(1);
    rerender(<NotificationSettings alerts={{ ...enabled, requestingPermission: true }} />);
    expect((screen.getByRole("button", { name: "Ожидание разрешения…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("calls the real permission API synchronously from the explicit button gesture only", async () => {
    const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
    class NotificationMock { static permission = "default"; static requestPermission = requestPermission; }
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn() });
    vi.stubGlobal("Notification", NotificationMock);
    vi.stubGlobal("isSecureContext", true);
    function Settings() {
      const alerts = useNotificationAlerts("ui-operator", "secret", vi.fn());
      return <NotificationSettings alerts={alerts} />;
    }
    render(<Settings />);
    expand();
    expect(requestPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Уведомления рабочего стола" }));
    expect(requestPermission).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Разрешить в браузере" }));
      expect(requestPermission).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("Разрешение браузера получено.")).toBeTruthy();
    expect(screen.getByText(/Без имён и текста сообщений/)).toBeTruthy();
  });
});
