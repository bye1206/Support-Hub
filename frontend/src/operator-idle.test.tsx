// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OperatorIdle from "./operator-idle";
import App from "./App";

const MINUTE = 60000;
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

function network() {
  let last = Date.now();
  let presence = "ACTIVE";
  let revoked = false;
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const { activity } = JSON.parse(String(init.body)) as { activity: boolean };
    if (revoked || (!activity && Date.now() - last >= 45 * MINUTE)) return { status: 401, ok: false };
    if (activity) last = Date.now();
    const idle_seconds = (Date.now() - last) / 1000;
    return { status: 200, ok: true, json: async () => ({ active: presence === "ACTIVE", presence, idle_seconds, warning: presence === "ACTIVE" && idle_seconds >= 1800 }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, setPresence: (value: string) => { presence = value; }, setIdle: (duration: number) => { last = Date.now() - duration; }, revoke: () => { revoked = true; }, touchElsewhere: () => { last = Date.now(); } };
}

class FakeChannel {
  static channels = new Set<FakeChannel>();
  listener: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) { FakeChannel.channels.add(this); }
  addEventListener(_name: string, listener: (event: MessageEvent) => void) { this.listener = listener; }
  postMessage(data: number) { for (const channel of FakeChannel.channels) if (channel !== this && channel.name === this.name) channel.listener?.({ data } as MessageEvent); }
  close() { FakeChannel.channels.delete(this); }
}

const props = { token: "test-token", operatorId: "op-1", presence: "ACTIVE", onExpired: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  props.onExpired = vi.fn();
});
afterEach(() => { cleanup(); FakeChannel.channels.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); sessionStorage.removeItem("support-hub-operator"); if (typeof localStorage !== "undefined") localStorage.clear(); });

describe("operator idle", () => {
  it("warns at 30 minutes only for ACTIVE, once per episode, and acknowledges through the server", async () => {
    const server = network();
    const view = render(<OperatorIdle {...props} />);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * MINUTE); });
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    fireEvent.mouseMove(document);
    fireEvent.keyDown(document, { key: "a" });
    await flush();
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    expect(server.fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).activity)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Я здесь" }));
    await flush();
    expect(screen.queryByText("Боец, ты там уснул?")).toBeNull();
    view.rerender(<OperatorIdle {...props} presence="BREAK" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * MINUTE); });
    expect(screen.queryByText("Боец, ты там уснул?")).toBeNull();
  });

  it("uses 29 minutes of server idle on mount rather than starting a fresh UI clock", async () => {
    const server = network();
    server.setIdle(29 * MINUTE);
    render(<OperatorIdle {...props} />);
    await flush();
    expect(screen.queryByText("Боец, ты там уснул?")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(MINUTE); });
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    expect(server.fetchMock.mock.calls.every(([, init]) => JSON.parse(String(init.body)).activity === false)).toBe(true);
  });

  it("checks the server immediately on an operator.idle_warning WebSocket signal", async () => {
    const server = network();
    const onWarning = vi.fn();
    render(<OperatorIdle {...props} onWarning={onWarning} />);
    await flush();
    server.setIdle(30 * MINUTE);
    await act(async () => { window.dispatchEvent(new Event("operator.idle_warning")); await Promise.resolve(); });
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(server.fetchMock.mock.calls.every(([, init]) => JSON.parse(String(init.body)).activity === false)).toBe(true);
  });

  it("portals outside an inert root, traps focus without Escape dismissal, locks scroll and restores focus", async () => {
    const server = network();
    const previousOverflow = document.body.style.overflow;
    const origin = document.createElement("button");
    document.body.append(origin);
    origin.focus();
    const host = document.createElement("div");
    host.id = "root";
    host.inert = true;
    document.body.append(host);
    server.setIdle(30 * MINUTE);
    const view = render(<OperatorIdle {...props} />, { container: host });
    await flush();
    const alert = screen.getByRole("alertdialog");
    const button = screen.getByRole("button", { name: "Я здесь" });
    expect(alert.parentElement).toBe(document.body);
    expect(document.activeElement).toBe(button);
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.keyDown(button, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    origin.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(origin);
    expect(document.body.style.overflow).toBe(previousOverflow);
    view.unmount();
    origin.remove();
    host.remove();
  });

  it("closes an open NotificationCenter before the portaled warning takes focus", async () => {
    sessionStorage.setItem("support-hub-operator", JSON.stringify({ token: "idle-token" }));
    let last = Date.now();
    class FakeSocket {
      static last: FakeSocket | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor() { FakeSocket.last = this; }
      close() { return; }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
      if (url.endsWith("/auth/activity")) {
        if (JSON.parse(String(init?.body)).activity) last = Date.now();
        const idle_seconds = (Date.now() - last) / 1000;
        return json({ active: true, presence: "ACTIVE", idle_seconds, warning: idle_seconds >= 1800 });
      }
      if (url.endsWith("/me")) return json({ operator_id: "op-1", role: "OPERATOR", email: "op@test", display_name: "Оператор" });
      if (url.endsWith("/team")) return json({ team: [{ operator_id: "op-1", presence_status: "ACTIVE", presence_since: new Date().toISOString() }] });
      if (url.endsWith("/colleagues")) return json({ colleagues: [] });
      if (url.includes("/queue?")) return json({ tickets: [], counts: {}, has_more: false, next_offset: null });
      if (url.endsWith("/notifications/status")) return json({ items: [], unread_count: 0, watermark: "0" });
      if (url.endsWith("/notifications/unread-count")) return json({ unread_count: 0, watermark: "0" });
      if (url.includes("/notifications?")) return json({ items: [], next_cursor: null, has_more: false, unread_count: 0, watermark: "0" });
      return json({});
    }));
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    render(<App />, { container: root });
    await flush();
    await flush();
    await flush();
    fireEvent.click(screen.getAllByRole("button", { name: "Уведомления" })[0]);
    await flush();
    expect(screen.getByRole("dialog", { name: "Уведомления" })).toBeTruthy();
    expect(document.querySelector("#root")?.hasAttribute("inert")).toBe(true);
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    await act(async () => {
      FakeSocket.last?.onmessage?.({ data: JSON.stringify({ type: "operator.idle_warning", payload: { operator_id: "op-1" } }) });
      await Promise.resolve();
    });
    await flush();
    expect(screen.queryByRole("dialog", { name: "Уведомления" })).toBeNull();
    expect(document.querySelector("#root")?.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("alertdialog").parentElement).toBe(document.body);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Я здесь" }));
    fireEvent.click(screen.getByRole("button", { name: "Я здесь" }));
    await flush();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    sessionStorage.removeItem("support-hub-operator");
    root.remove();
  });

  it("coalesces deliberate gestures but never treats polls, focus or visibility as activity", async () => {
    const server = network();
    render(<OperatorIdle {...props} />);
    await flush();
    fireEvent.pointerDown(document);
    await flush();
    fireEvent.keyDown(document, { key: "b" });
    fireEvent.mouseMove(document);
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(21000); });
    expect(server.fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).activity)).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * MINUTE); });
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
  });

  it("syncs tabs without resetting server idle on channel messages", async () => {
    const server = network();
    render(<><OperatorIdle {...props} /><OperatorIdle {...props} /></>);
    await flush();
    fireEvent.pointerDown(document);
    await flush();
    expect(server.fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).activity)).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(29 * MINUTE); });
    server.touchElsewhere();
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * MINUTE); });
    expect(screen.queryByText("Боец, ты там уснул?")).toBeNull();
  });

  it("resumes from background without resetting idle and lets 401 end auth after grace", async () => {
    network();
    render(<OperatorIdle {...props} />);
    await flush();
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    fireEvent(document, new Event("visibilitychange"));
    await flush();
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    vi.setSystemTime(Date.now() + 15 * MINUTE);
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(props.onExpired).toHaveBeenCalled();
  });

  it("plays one independent two-tone siren per warning episode and closes WebAudio on logout", async () => {
    const frequency = { setValueAtTime: vi.fn() };
    const envelope = { setValueAtTime: vi.fn() };
    const oscillator = { frequency, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null as null | (() => void), type: "" };
    const gain = { gain: envelope, connect: vi.fn(), disconnect: vi.fn() };
    const close = vi.fn(async () => undefined);
    const AudioMock = vi.fn(function () { return { currentTime: 0, state: "running", destination: {}, createOscillator: () => oscillator, createGain: () => gain, resume: async () => undefined, close }; });
    vi.stubGlobal("AudioContext", AudioMock);
    network();
    const view = render(<OperatorIdle {...props} />);
    await flush();
    fireEvent.pointerDown(document);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * MINUTE); });
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    expect(frequency.setValueAtTime.mock.calls.map(([hz]) => hz)).toEqual([880, 660, 880, 660, 880, 660]);
    await act(async () => { await vi.advanceTimersByTimeAsync(MINUTE); });
    expect(oscillator.start).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("preserves the warning on failed acknowledgment, handles 401, and cleans up on logout", async () => {
    const server = network();
    const view = render(<OperatorIdle {...props} />);
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * MINUTE); });
    server.revoke();
    fireEvent.click(screen.getByRole("button", { name: "Я здесь" }));
    await flush();
    expect(props.onExpired).toHaveBeenCalled();
    expect(screen.getByText("Боец, ты там уснул?")).toBeTruthy();
    view.rerender(<OperatorIdle {...props} token="" />);
    expect(screen.queryByText("Боец, ты там уснул?")).toBeNull();
    const count = server.fetchMock.mock.calls.length;
    fireEvent.pointerDown(document);
    await act(async () => { await vi.advanceTimersByTimeAsync(46 * MINUTE); });
    expect(server.fetchMock.mock.calls).toHaveLength(count);
  });
});
