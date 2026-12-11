import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotificationAlerts } from "./notification-alerts";
import type { NotificationAlertEvent, NotificationSoundPreset } from "./notification-alerts";

class StorageMock {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}
class OscillatorMock {
  type = "sine";
  frequency = { setValueAtTime: vi.fn() };
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}
class GainMock {
  gain = { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
}
class AudioMock {
  static instances: AudioMock[] = [];
  state = "suspended";
  currentTime = 10;
  destination = {};
  onstatechange: (() => void) | null = null;
  oscillators: OscillatorMock[] = [];
  gains: GainMock[] = [];
  constructor() { AudioMock.instances.push(this); }
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });
  createOscillator = vi.fn(() => { const node = new OscillatorMock(); this.oscillators.push(node); return node; });
  createGain = vi.fn(() => { const node = new GainMock(); this.gains.push(node); return node; });
}
class MediaMock {
  static instances: MediaMock[] = [];
  static nextPlay: (() => Promise<void>) | null = null;
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(() => MediaMock.nextPlay?.() ?? Promise.resolve());
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();
  constructor(public src: string) { MediaMock.instances.push(this); }
}
class DesktopMock {
  static permission: NotificationPermission = "default";
  static instances: DesktopMock[] = [];
  static requestPermission = vi.fn<() => Promise<NotificationPermission>>(async () => "granted");
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(public title: string, public options: NotificationOptions) { DesktopMock.instances.push(this); }
}
const key = "support-hub:notification-alerts:v1:operator-1";
const event = (id = "event-1"): NotificationAlertEvent => ({ alert_id: id, kind: "message.received", ticket_id: "private-ticket", conversation_id: "private-conversation" });
async function unlockAudio(result: { current: ReturnType<typeof useNotificationAlerts> }) {
  act(() => result.current.setVolume(0));
  await act(async () => result.current.previewSound());
  act(() => result.current.setVolume(65));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function installLocks() {
  let tail = Promise.resolve();
  const request = vi.fn((_key: string, callback: () => void) => {
    const result = tail.then(callback);
    tail = result.catch(() => undefined);
    return result;
  });
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
  return request;
}

beforeEach(() => {
  vi.stubGlobal("Storage", StorageMock);
  vi.stubGlobal("localStorage", new StorageMock());
  AudioMock.instances = [];
  MediaMock.instances = [];
  MediaMock.nextPlay = null;
  vi.stubGlobal("Audio", MediaMock);
  DesktopMock.instances = [];
  DesktopMock.permission = "default";
  DesktopMock.requestPermission.mockReset().mockResolvedValue("granted");
  vi.stubGlobal("AudioContext", AudioMock);
  vi.stubGlobal("Notification", DesktopMock);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(window, "focus").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("notification alert audio", () => {
  it("does not create audio or prompt on mount/events and never replays blocked events", async () => {
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "secret-token", vi.fn()));
    act(() => { result.current.notify(event()); result.current.notify(event("second")); });
    expect(AudioMock.instances).toHaveLength(0);
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    expect(result.current.soundStatus).toBe("locked");
    await act(async () => result.current.previewSound());
    expect(AudioMock.instances).toHaveLength(1);
    expect(AudioMock.instances[0].oscillators).toHaveLength(2);
  });

  it("resumes synchronously on the first trusted gesture, ignores synthetic events and removes listeners on logout", async () => {
    const listeners = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    const { rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "token" } });
    const gesture = listeners.mock.calls.find(([name]) => name === "pointerdown")![1] as EventListener;
    act(() => gesture({ isTrusted: false } as Event));
    expect(AudioMock.instances).toHaveLength(0);
    await act(async () => {
      gesture({ isTrusted: true } as Event);
      expect(AudioMock.instances[0].resume).toHaveBeenCalledTimes(1);
    });
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
    rerender({ token: "" });
    expect(removed).toHaveBeenCalledWith("pointerdown", gesture, true);
    expect(removed).toHaveBeenCalledWith("keydown", gesture, true);
    expect(AudioMock.instances[0].close).toHaveBeenCalledTimes(1);
  });

  it("keeps the second classic tone connected until it ends and reuses one context", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    await act(async () => {
      result.current.previewSound();
      expect(AudioMock.instances[0].resume).toHaveBeenCalledTimes(1);
    });
    const audio = AudioMock.instances[0];
    expect(audio.oscillators.map(node => node.type)).toEqual(["triangle", "triangle"]);
    expect(audio.gains[0].gain.linearRampToValueAtTime.mock.calls[0][0]).toBeCloseTo(0.170625);
    expect(audio.gains[0].gain.linearRampToValueAtTime.mock.calls[0][1]).toBeCloseTo(10.015);
    expect(audio.oscillators[0].frequency.setValueAtTime).toHaveBeenCalledWith(784, 10);
    expect(audio.oscillators[1].frequency.setValueAtTime).toHaveBeenCalledWith(1046.5, 10.22);
    expect(audio.oscillators[1].start).toHaveBeenCalledWith(10.22);
    expect(audio.oscillators[1].stop.mock.calls[0][0]).toBeCloseTo(10.42);
    act(() => audio.oscillators[0].onended?.());
    expect(audio.oscillators[0].disconnect).toHaveBeenCalledTimes(1);
    expect(audio.oscillators[1].disconnect).not.toHaveBeenCalled();
    expect(audio.gains[1].disconnect).not.toHaveBeenCalled();
    expect(audio.close).not.toHaveBeenCalled();
    act(() => audio.oscillators[1].onended?.());
    expect(audio.gains[1].disconnect).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(701));
    await act(async () => result.current.previewSound());
    expect(AudioMock.instances).toHaveLength(1);
    unmount();
    expect(audio.oscillators[2].disconnect).toHaveBeenCalledTimes(1);
    expect(audio.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["classic", "triangle", [784, 1046.5], [10, 10.22], [10.18, 10.4], [10.015, 10.235], 0.1],
    ["soft", "sine", [523.25, 659.25, 392], [10, 10.27, 10.54], [10.32, 10.59, 10.86], [10.07, 10.34, 10.61], 0.07],
    ["clear", "square", [1046.5, 1046.5, 1568], [10, 10.12, 10.34], [10.075, 10.195, 10.5], [10.005, 10.125, 10.345], 0.055],
  ] as const)("previews the selected %s preset with its own notes, rhythm and envelope", async (preset, type, frequencies, starts, ends, attacks, amplitude) => {
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setPreset(preset as NotificationSoundPreset); result.current.setVolume(40); });
    await act(async () => result.current.previewSound());
    const audio = AudioMock.instances[0];
    expect(audio.oscillators.map(node => node.type)).toEqual(frequencies.map(() => type));
    frequencies.forEach((frequency, index) => {
      expect(audio.oscillators[index].frequency.setValueAtTime).toHaveBeenCalledWith(frequency, starts[index]);
      expect(audio.oscillators[index].start.mock.calls[0][0]).toBeCloseTo(starts[index]);
      expect(audio.oscillators[index].stop.mock.calls[0][0]).toBeCloseTo(ends[index] + 0.02);
      expect(audio.gains[index].gain.linearRampToValueAtTime.mock.calls[0][0]).toBeCloseTo(amplitude * 0.8);
      expect(audio.gains[index].gain.linearRampToValueAtTime.mock.calls[0][1]).toBeCloseTo(attacks[index]);
      expect(audio.gains[index].gain.exponentialRampToValueAtTime.mock.calls[0][0]).toBe(0.0001);
      expect(audio.gains[index].gain.exponentialRampToValueAtTime.mock.calls[0][1]).toBeCloseTo(ends[index]);
    });
  });

  it.each([
    ["classic", 0.35, 2], ["soft", 0.245, 3], ["clear", 0.1925, 3],
  ] as const)("increases %s to a bounded peak at full volume and preserves mute and stored settings", async (preset, peak, count) => {
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "first" } });
    act(() => { result.current.setPreset(preset as NotificationSoundPreset); result.current.setVolume(100); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ volume: 100, preset, desktopEnabled: false });
    rerender({ token: "second" });
    expect(result.current.settings).toEqual({ volume: 100, preset, desktopEnabled: false });
    await act(async () => result.current.previewSound());
    const audio = AudioMock.instances[0];
    expect(audio.gains).toHaveLength(count);
    audio.gains.forEach(gain => expect(gain.gain.linearRampToValueAtTime.mock.calls[0][0]).toBeCloseTo(peak));
    act(() => result.current.setVolume(0));
    expect(JSON.parse(localStorage.getItem(key)!).volume).toBe(0);
    await act(async () => result.current.previewSound());
    expect(audio.oscillators).toHaveLength(count);
    rerender({ token: "third" });
    expect(result.current.settings.volume).toBe(0);
    await act(async () => result.current.previewSound());
    expect(AudioMock.instances[1].oscillators).toHaveLength(0);
  });

  it("mutes preview and events at zero and rate limits simultaneous sounds", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => result.current.setVolume(0));
    await act(async () => result.current.previewSound());
    act(() => result.current.notify(event("muted")));
    const audio = AudioMock.instances[0];
    expect(audio.oscillators).toHaveLength(0);
    act(() => { result.current.setVolume(65); result.current.notify(event("one")); result.current.notify(event("two")); });
    expect(audio.oscillators).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(701); result.current.notify(event("three")); });
    expect(audio.oscillators).toHaveLength(4);
  });

  it("reports blocked audio without queued replay and can retry on preview", async () => {
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    const pending = deferred<void>();
    const ctor = vi.fn(function () {
      const audio = new AudioMock();
      audio.resume.mockImplementationOnce(() => pending.promise);
      return audio;
    });
    vi.stubGlobal("AudioContext", ctor);
    act(() => result.current.previewSound());
    act(() => { result.current.notify(event()); result.current.notify(event("two")); });
    await act(async () => pending.resolve());
    expect(result.current.soundStatus).toBe("blocked");
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
    await act(async () => result.current.previewSound());
    expect(AudioMock.instances[0].oscillators).toHaveLength(2);
  });

  it("ignores a delayed audio resume after token replacement", async () => {
    const pending = deferred<void>();
    vi.stubGlobal("AudioContext", vi.fn(function () {
      const audio = new AudioMock();
      audio.resume.mockImplementation(() => pending.promise.then(() => { audio.state = "running"; }));
      return audio;
    }));
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "old" } });
    act(() => result.current.previewSound());
    rerender({ token: "new" });
    await act(async () => pending.resolve());
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
    expect(AudioMock.instances[0].close).toHaveBeenCalled();
    expect(result.current.soundStatus).toBe("locked");
  });

  it("handles rejected resume, unsupported audio and missing desktop API without crashing", async () => {
    vi.stubGlobal("AudioContext", vi.fn(function () {
      const audio = new AudioMock();
      audio.resume.mockRejectedValue(new Error("blocked"));
      return audio;
    }));
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "old" } });
    await act(async () => result.current.previewSound());
    expect(result.current.soundStatus).toBe("blocked");
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("Notification", undefined);
    rerender({ token: "new" });
    await act(async () => { result.current.previewSound(); result.current.notify(event()); result.current.requestDesktopPermission(); });
    expect(result.current.soundStatus).toBe("unsupported");
    expect(result.current.desktopStatus).toBe("unsupported");
  });
  it.each([
    ["exclusive-1", "cool-zaybal-greeting-kazakhs.mp3"],
    ["exclusive-2", "damn-why-did-i-come-here.mp3"],
    ["exclusive-3", "lucky-lucky.mp3"],
    ["exclusive-4", "there-is-a-penetration.mp3"],
    ["exclusive-5", "want-to-make-a-fuss.mp3"],
  ] as const)("previews and delivers %s from Vite public assets with persisted volume", async (preset, file) => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "first" } });
    act(() => { result.current.setPreset(preset); result.current.setVolume(40); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ volume: 40, preset, desktopEnabled: false });
    rerender({ token: "second" });
    expect(result.current.settings.preset).toBe(preset);
    await act(async () => result.current.previewSound());
    expect(MediaMock.instances[0].src).toBe(`/sounds/${file}`);
    expect(MediaMock.instances[0].volume).toBe(0.4);
    expect(MediaMock.instances[0].play).toHaveBeenCalledTimes(1);
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
    act(() => result.current.setVolume(75));
    expect(MediaMock.instances[0].volume).toBe(0.75);
    await act(async () => { MediaMock.instances[0].onended?.(); vi.advanceTimersByTime(701); result.current.notify(event()); });
    expect(MediaMock.instances[1].src).toBe(`/sounds/${file}`);
    expect(MediaMock.instances[1].volume).toBe(0.75);
    expect(MediaMock.instances[1].play).toHaveBeenCalledTimes(1);
  });

  it("mutes MP3 playback and stops stale audio on selection, storage changes and logout", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ operator, token }) => useNotificationAlerts(operator, token, vi.fn()), { initialProps: { operator: "operator-1" as string | null, token: "token" } });
    act(() => { result.current.setPreset("exclusive-1"); result.current.setVolume(0); });
    await act(async () => result.current.previewSound());
    act(() => result.current.notify(event("muted")));
    expect(MediaMock.instances).toHaveLength(0);
    act(() => result.current.setVolume(65));
    await act(async () => result.current.previewSound());
    const first = MediaMock.instances[0];
    act(() => result.current.setPreset("exclusive-2"));
    expect(first.pause).toHaveBeenCalledTimes(1);
    expect(first.removeAttribute).toHaveBeenCalledWith("src");
    act(() => vi.advanceTimersByTime(701));
    await act(async () => result.current.previewSound());
    const second = MediaMock.instances[1];
    localStorage.setItem(key, '{"volume":0,"preset":"exclusive-2"}');
    act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(second.pause).toHaveBeenCalledTimes(1);
    expect(result.current.settings.volume).toBe(0);
    act(() => { result.current.setVolume(65); vi.advanceTimersByTime(701); });
    await act(async () => result.current.previewSound());
    const third = MediaMock.instances[2];
    rerender({ operator: "operator-2", token: "token" });
    expect(third.pause).toHaveBeenCalledTimes(1);
    expect(result.current.settings.preset).toBe("classic");
    expect(AudioMock.instances[0].close).toHaveBeenCalledTimes(1);
    act(() => { result.current.setPreset("exclusive-3"); result.current.setVolume(0); });
    await act(async () => result.current.previewSound());
    act(() => result.current.setVolume(65));
    await act(async () => result.current.previewSound());
    const fourth = MediaMock.instances[3];
    rerender({ operator: null, token: "" });
    expect(fourth.pause).toHaveBeenCalledTimes(1);
    expect(AudioMock.instances[1].close).toHaveBeenCalledTimes(1);
  });

  it("does not claim failed or stale MP3 starts and recovers on explicit preview", async () => {
    vi.useFakeTimers();
    const request = installLocks();
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "first" } });
    act(() => { result.current.setPreset("exclusive-3"); result.current.setVolume(0); });
    await act(async () => result.current.previewSound());
    act(() => result.current.setVolume(65));
    MediaMock.nextPlay = () => Promise.reject(new Error("autoplay denied"));
    await act(async () => result.current.notify(event("blocked")));
    expect(request).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(`${key}:ledger:sound`)).toBeNull();
    expect(result.current.soundStatus).toBe("blocked");
    MediaMock.nextPlay = null;
    await act(async () => result.current.previewSound());
    expect(result.current.soundStatus).toBe("ready");
    const pending = deferred<void>();
    MediaMock.nextPlay = () => pending.promise;
    act(() => { vi.advanceTimersByTime(701); result.current.notify(event("delayed")); });
    await act(async () => { await Promise.resolve(); });
    rerender({ token: "second" });
    await act(async () => pending.resolve());
    expect(localStorage.getItem(`${key}:ledger:sound`)).toBeNull();
    expect(MediaMock.instances.at(-1)?.pause).toHaveBeenCalled();
  });
});

describe("notification preferences", () => {
  it("synchronizes only matching local preferences, validates current values and never writes them back", () => {
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "secret-token", vi.fn()));
    const write = vi.spyOn(Storage.prototype, "setItem");
    localStorage.setItem(key, JSON.stringify({ volume: 150, preset: "clear", desktopEnabled: true }));
    write.mockClear();
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: `${key}:ledger:sound` })));
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: `${key}-other` })));
    expect(result.current.settings.volume).toBe(65);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue: '{"volume":1}' })));
    expect(result.current.settings).toEqual({ volume: 100, preset: "clear", desktopEnabled: true });
    expect(write).not.toHaveBeenCalled();
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    localStorage.setItem(key, "{invalid");
    write.mockClear();
    act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(result.current.settings).toEqual({ volume: 65, preset: "classic", desktopEnabled: false });
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects storage events from another storage area and old token/operator scopes", () => {
    const added = vi.spyOn(window, "addEventListener"), removed = vi.spyOn(window, "removeEventListener");
    const { result, rerender } = renderHook(({ operator, token }) => useNotificationAlerts(operator, token, vi.fn()), { initialProps: { operator: "operator-1" as string | null, token: "old" } });
    const oldListener = added.mock.calls.find(([name]) => name === "storage")![1] as EventListener;
    localStorage.setItem(key, '{"volume":12}');
    act(() => oldListener({ key, storageArea: {} } as unknown as Event));
    expect(result.current.settings.volume).toBe(65);
    rerender({ operator: "operator-1", token: "new" });
    expect(result.current.settings.volume).toBe(12);
    localStorage.setItem(key, '{"volume":20}');
    act(() => oldListener({ key, storageArea: null } as unknown as Event));
    expect(result.current.settings.volume).toBe(12);
    expect(removed).toHaveBeenCalledWith("storage", oldListener);
    rerender({ operator: "operator-2", token: "new" });
    act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(result.current.settings.volume).toBe(65);
    rerender({ operator: null, token: "" });
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    expect(result.current.settings).toEqual({ volume: 65, preset: "classic", desktopEnabled: false });
    expect(localStorage.getItem(key)).not.toMatch(/old|new/);
  });

  it("closes desktop notifications and invalidates pending permissions when storage disables opt-in", async () => {
    DesktopMock.permission = "granted";
    const pending = deferred<NotificationPermission>();
    DesktopMock.requestPermission.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    DesktopMock.permission = "default";
    act(() => result.current.requestDesktopPermission());
    localStorage.setItem(key, '{"desktopEnabled":false}');
    act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
    expect(DesktopMock.instances[0].close).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve("granted"));
    expect(result.current.desktopStatus).toBe("default");
    expect(result.current.settings.desktopEnabled).toBe(false);
    expect(result.current.requestingPermission).toBe(false);
  });

  it("validates stored preferences and isolates operator settings without storing tokens", () => {
    localStorage.setItem(key, JSON.stringify({ volume: 300, preset: "siren", desktopEnabled: "true" }));
    const { result, rerender } = renderHook(({ operator }) => useNotificationAlerts(operator, "super-secret", vi.fn()), { initialProps: { operator: "operator-1" } });
    expect(result.current.settings).toEqual({ volume: 100, preset: "classic", desktopEnabled: false });
    act(() => { result.current.setVolume(22.6); result.current.setPreset("soft"); result.current.setDesktopEnabled(true); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ volume: 23, preset: "soft", desktopEnabled: true });
    expect(localStorage.getItem(key)).not.toContain("super-secret");
    rerender({ operator: "operator-2" });
    expect(result.current.settings).toEqual({ volume: 65, preset: "classic", desktopEnabled: false });
    rerender({ operator: "operator-1" });
    expect(result.current.settings.volume).toBe(23);
    expect(result.current.settings.desktopEnabled).toBe(true);
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
  });

  it.each(["{broken", "null", '{"volume":"80","preset":null}', '{"volume":-10}'])("handles malformed preferences %s", value => {
    localStorage.setItem(key, value);
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    expect(result.current.settings.volume).toBe(value.includes("-10") ? 0 : 65);
    expect(result.current.settings.preset).toBe("classic");
    act(() => result.current.setVolume(NaN));
    expect(Number.isFinite(result.current.settings.volume)).toBe(true);
  });

  it("keeps session settings usable when storage reads and writes are blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setVolume(10); result.current.setPreset("clear"); });
    expect(result.current.settings.volume).toBe(10);
    expect(result.current.settings.preset).toBe("clear");
    expect(result.current.persistenceBlocked).toBe(true);
  });
});

describe("desktop notifications", () => {
  it.each([
    ["message.received", "Новое сообщение в вашем обращении."],
    ["ticket.assigned", "Вам назначено обращение."],
    ["ticket.transferred", "Вам назначено обращение."],
    ["assignment.fulfilled", "Вам назначено обращение."],
    ["specialist.invited", "Вас пригласили в обращение."],
  ] as const)("uses the fixed %s body and passes only routing fields to the opener", (kind, body) => {
    DesktopMock.permission = "granted";
    const onOpen = vi.fn();
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "secret-token", onOpen));
    const input = { ...event(), kind, name: "Secret Name", message: "private message content" };
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(input); });
    const notification = DesktopMock.instances[0];
    expect(notification.options.body).toBe(body);
    expect(notification.options.silent).toBe(true);
    expect(JSON.stringify(notification.options)).not.toMatch(/private|Secret|secret|event-1|operator-1/);
    input.ticket_id = "mutated-ticket";
    act(() => notification.onclick?.());
    expect(onOpen).toHaveBeenCalledWith({ ...event(), kind });
  });

  it("requests permission only explicitly and keeps opt-in separate from permission", async () => {
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    await act(async () => result.current.requestDesktopPermission());
    expect(DesktopMock.requestPermission).toHaveBeenCalledTimes(1);
    expect(result.current.desktopStatus).toBe("granted");
    act(() => result.current.setDesktopEnabled(false));
    expect(JSON.parse(localStorage.getItem(key)!).desktopEnabled).toBe(false);
    expect(result.current.settings.desktopEnabled).toBe(false);
  });

  it.each(["logout", "token", "operator"])("rejects a delayed permission result after %s", async change => {
    const pending = deferred<NotificationPermission>();
    DesktopMock.requestPermission.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(({ operator, token }) => useNotificationAlerts(operator, token, vi.fn()), { initialProps: { operator: "operator-1" as string | null, token: "old" } });
    act(() => { result.current.setDesktopEnabled(true); result.current.requestDesktopPermission(); });
    expect(result.current.requestingPermission).toBe(true);
    rerender({ operator: change === "logout" ? null : change === "operator" ? "operator-2" : "operator-1", token: change === "logout" ? "" : "new" });
    await act(async () => pending.resolve("granted"));
    expect(result.current.desktopStatus).toBe("default");
    expect(result.current.requestingPermission).toBe(false);
    expect(DesktopMock.instances).toHaveLength(0);
  });

  it("ignores permission resolution after opt-out without opting back in", async () => {
    const pending = deferred<NotificationPermission>();
    DesktopMock.requestPermission.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setDesktopEnabled(true); result.current.requestDesktopPermission(); result.current.setDesktopEnabled(false); });
    await act(async () => pending.resolve("granted"));
    expect(result.current.settings.desktopEnabled).toBe(false);
    expect(result.current.desktopStatus).toBe("default");
  });

  it.each([[false, true, 0], [false, false, 1], [true, true, 1]])("gates desktop delivery by visibility=%s focus=%s", (hidden, focused, count) => {
    DesktopMock.permission = "granted";
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    vi.spyOn(document, "hasFocus").mockReturnValue(focused);
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    expect(DesktopMock.instances).toHaveLength(count);
  });

  it("uses fixed silent content, latest event-aware opener, bounded lifetime and logout cleanup", () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    const firstOpen = vi.fn(), nextOpen = vi.fn();
    const { result, rerender } = renderHook(({ token, onOpen }) => useNotificationAlerts("operator-1", token, onOpen), { initialProps: { token: "secret-token", onOpen: firstOpen } });
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    const notification = DesktopMock.instances[0];
    expect(notification.title).toBe("Support Hub");
    expect(notification.options).toEqual({ body: "Новое сообщение в вашем обращении.", silent: true, tag: expect.stringMatching(/^support-hub-alert-[a-f0-9]+$/) });
    expect(JSON.stringify(notification.options)).not.toMatch(/private|secret|event-1/);
    const stableNotify = result.current.notify;
    rerender({ token: "secret-token", onOpen: nextOpen });
    expect(result.current.notify).toBe(stableNotify);
    act(() => notification.onclick?.());
    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(firstOpen).not.toHaveBeenCalled();
    expect(nextOpen).toHaveBeenCalledTimes(1);
    expect(nextOpen).toHaveBeenCalledWith(event());
    expect(notification.close).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1500); result.current.notify(event("expires")); });
    act(() => vi.advanceTimersByTime(12000));
    expect(DesktopMock.instances[1].close).toHaveBeenCalledTimes(1);
    act(() => result.current.notify(event("logout")));
    const staleClick = DesktopMock.instances[2].onclick;
    rerender({ token: "", onOpen: nextOpen });
    expect(DesktopMock.instances[2].close).toHaveBeenCalledTimes(1);
    act(() => staleClick?.());
    expect(nextOpen).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throttles desktop bursts, coalesces with a stable opaque target tag and closes on opt-out", () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    const onOpen = vi.fn();
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", onOpen));
    act(() => { result.current.setDesktopEnabled(true); for (let i = 0; i < 8; i++) result.current.notify(event(String(i))); });
    expect(DesktopMock.instances).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1500); result.current.notify(event("latest")); });
    expect(DesktopMock.instances).toHaveLength(2);
    expect(DesktopMock.instances[0].close).toHaveBeenCalledTimes(1);
    expect(DesktopMock.instances[1].options.tag).toBe(DesktopMock.instances[0].options.tag);
    act(() => DesktopMock.instances[1].onclick?.());
    expect(onOpen).toHaveBeenCalledWith(event("latest"));
    act(() => { vi.advanceTimersByTime(1500); result.current.notify({ ...event("other"), ticket_id: "different-ticket" }); });
    expect(DesktopMock.instances[2].options.tag).not.toBe(DesktopMock.instances[0].options.tag);
    expect(DesktopMock.instances.filter(item => !item.close.mock.calls.length)).toHaveLength(1);
    act(() => result.current.setDesktopEnabled(false));
    expect(DesktopMock.instances.every(item => item.close.mock.calls.length === 1)).toBe(true);
  });

  it("reports permission rejection and allows an explicit retry without duplicate prompts", async () => {
    DesktopMock.requestPermission.mockRejectedValueOnce(new Error("blocked"));
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    await act(async () => { result.current.requestDesktopPermission(); result.current.requestDesktopPermission(); });
    expect(DesktopMock.requestPermission).toHaveBeenCalledTimes(1);
    expect(result.current.desktopStatus).toBe("error");
    expect(result.current.requestingPermission).toBe(false);
    await act(async () => result.current.requestDesktopPermission());
    expect(DesktopMock.requestPermission).toHaveBeenCalledTimes(2);
    expect(result.current.desktopStatus).toBe("granted");
  });

  it("handles throwing desktop constructors and permission APIs", async () => {
    const requestPermission = vi.fn(() => { throw new Error("unavailable"); });
    class UnavailableNotification {
      static permission: NotificationPermission = "default";
      static requestPermission = requestPermission;
      constructor() { throw new Error("unavailable"); }
    }
    vi.stubGlobal("Notification", UnavailableNotification);
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    await act(async () => result.current.requestDesktopPermission());
    expect(result.current.desktopStatus).toBe("error");
    expect(result.current.requestingPermission).toBe(false);
    UnavailableNotification.permission = "granted";
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    expect(result.current.desktopStatus).toBe("error");
  });

  it("does not prompt when insecure, denied or already granted", () => {
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "one" } });
    vi.stubGlobal("isSecureContext", false);
    act(() => result.current.requestDesktopPermission());
    expect(result.current.desktopStatus).toBe("insecure");
    vi.stubGlobal("isSecureContext", true);
    DesktopMock.permission = "denied";
    rerender({ token: "two" });
    act(() => result.current.requestDesktopPermission());
    expect(result.current.desktopStatus).toBe("denied");
    DesktopMock.permission = "granted";
    act(() => { result.current.requestDesktopPermission(); result.current.notify(event()); });
    expect(DesktopMock.requestPermission).not.toHaveBeenCalled();
    expect(DesktopMock.instances).toHaveLength(0);
  });
});

describe("event deduplication", () => {
  it("claims an MP3 alert only after playback starts, preventing another tab from playing it", async () => {
    const request = installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second", vi.fn()));
    await unlockAudio(first.result);
    await unlockAudio(second.result);
    act(() => { first.result.current.setPreset("exclusive-1"); second.result.current.setPreset("exclusive-1"); });
    const pending = deferred<void>();
    MediaMock.nextPlay = () => pending.promise;
    act(() => { first.result.current.notify(event()); second.result.current.notify(event()); });
    await act(async () => { await Promise.resolve(); });
    expect(MediaMock.instances).toHaveLength(1);
    expect(localStorage.getItem(`${key}:ledger:sound`)).toBeNull();
    await act(async () => pending.resolve());
    expect(request).toHaveBeenCalledTimes(2);
    expect(MediaMock.instances).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:sound`)!)).toEqual([{ id: "event-1", at: expect.any(Number) }]);
  });

  it("lets another tab play when the first MP3 is blocked", async () => {
    installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second", vi.fn()));
    await unlockAudio(first.result);
    await unlockAudio(second.result);
    act(() => { first.result.current.setPreset("exclusive-2"); second.result.current.setPreset("exclusive-2"); });
    let attempts = 0;
    MediaMock.nextPlay = () => ++attempts === 1 ? Promise.reject(new Error("blocked")) : Promise.resolve();
    await act(async () => { first.result.current.notify(event()); second.result.current.notify(event()); });
    expect(MediaMock.instances).toHaveLength(2);
    expect(first.result.current.soundStatus).toBe("blocked");
    expect(MediaMock.instances[0].pause).toHaveBeenCalledTimes(1);
    expect(MediaMock.instances[1].play).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:sound`)!)).toHaveLength(1);
  });

  it("never lets an incapable first tab claim sound or desktop from a ready second tab", async () => {
    const request = installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first-secret", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second-secret", vi.fn()));
    await unlockAudio(second.result);
    await act(async () => { first.result.current.notify(event()); second.result.current.notify(event()); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe(`${key}:ledger:sound`);
    expect(AudioMock.instances[0].oscillators).toHaveLength(2);
    expect(localStorage.getItem(`${key}:ledger:desktop`)).toBeNull();
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:sound`)!)).toEqual([{ id: "event-1", at: expect.any(Number) }]);
  });

  it("lets different tabs independently claim sound and desktop for the same event", async () => {
    DesktopMock.permission = "granted";
    installLocks();
    const audio = renderHook(() => useNotificationAlerts("operator-1", "audio-secret", vi.fn()));
    const desktop = renderHook(() => useNotificationAlerts("operator-1", "desktop-secret", vi.fn()));
    await unlockAudio(audio.result);
    act(() => desktop.result.current.setDesktopEnabled(true));
    await act(async () => { audio.result.current.notify(event()); desktop.result.current.notify(event()); });
    expect(AudioMock.instances[0].oscillators).toHaveLength(2);
    expect(DesktopMock.instances).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:sound`)!)[0].id).toBe("event-1");
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:desktop`)!)[0].id).toBe("event-1");
  });

  it("rate limits both channels across capable tabs and never queues a burst", async () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second", vi.fn()));
    await unlockAudio(first.result);
    await unlockAudio(second.result);
    act(() => { first.result.current.setDesktopEnabled(true); second.result.current.setDesktopEnabled(true); });
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        first.result.current.notify(event(`first-${i}`));
        second.result.current.notify({ ...event(`second-${i}`), ticket_id: "other-target" });
      }
    });
    expect(AudioMock.instances.flatMap(audio => audio.oscillators)).toHaveLength(2);
    expect(DesktopMock.instances).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(700); second.result.current.notify(event("sound-only")); });
    expect(AudioMock.instances.flatMap(audio => audio.oscillators)).toHaveLength(4);
    expect(DesktopMock.instances).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(800); first.result.current.notify(event("both")); });
    expect(AudioMock.instances.flatMap(audio => audio.oscillators)).toHaveLength(6);
    expect(DesktopMock.instances).toHaveLength(2);
    await act(async () => vi.advanceTimersByTime(12000));
    expect(AudioMock.instances.flatMap(audio => audio.oscillators)).toHaveLength(6);
    expect(DesktopMock.instances).toHaveLength(2);
  });

  it.each(["suspended", "muted", "expired"])("rechecks sound capability at delivery when %s without claiming or replaying", async condition => {
    vi.useFakeTimers();
    const callbacks: (() => void)[] = [];
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, callback: () => void) => { callbacks.push(callback); return Promise.resolve(); } } });
    const first = renderHook(() => useNotificationAlerts("operator-1", "first", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second", vi.fn()));
    await unlockAudio(first.result);
    await unlockAudio(second.result);
    act(() => first.result.current.notify(event()));
    expect(callbacks).toHaveLength(1);
    act(() => {
      if (condition === "suspended") AudioMock.instances[0].state = "suspended";
      if (condition === "muted") first.result.current.setVolume(0);
      if (condition === "expired") vi.advanceTimersByTime(1500);
    });
    await act(async () => callbacks.shift()!());
    expect(localStorage.getItem(`${key}:ledger:sound`)).toBeNull();
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
    act(() => { AudioMock.instances[0].state = "running"; first.result.current.setVolume(65); first.result.current.notify(event()); });
    expect(callbacks).toHaveLength(0);
    act(() => second.result.current.notify(event()));
    await act(async () => callbacks.shift()!());
    expect(AudioMock.instances[1].oscillators).toHaveLength(2);
  });

  it("does not claim a sound when synthesis fails so another capable tab can deliver", async () => {
    installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second", vi.fn()));
    await unlockAudio(first.result);
    await unlockAudio(second.result);
    AudioMock.instances[0].createOscillator.mockImplementationOnce(() => { throw new Error("unavailable"); });
    await act(async () => { first.result.current.notify(event()); second.result.current.notify(event()); });
    expect(first.result.current.soundStatus).toBe("blocked");
    expect(AudioMock.instances[1].oscillators).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:sound`)!)).toHaveLength(1);
  });

  it("deduplicates reconnect events in-tab and retains a bounded recent window", () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "token" } });
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); result.current.notify(event()); });
    rerender({ token: "refreshed" });
    act(() => result.current.notify(event()));
    expect(DesktopMock.instances).toHaveLength(1);
    act(() => {
      for (let i = 0; i < 256; i++) { vi.advanceTimersByTime(1500); result.current.notify(event(`next-${i}`)); }
      vi.advanceTimersByTime(1500); result.current.notify(event());
    });
    expect(DesktopMock.instances).toHaveLength(258);
  });

  it("atomically deduplicates same-profile tabs with a bounded private ledger", async () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    const request = installLocks();
    const first = renderHook(() => useNotificationAlerts("operator-1", "first-secret", vi.fn()));
    const second = renderHook(() => useNotificationAlerts("operator-1", "second-secret", vi.fn()));
    await act(async () => {
      first.result.current.setDesktopEnabled(true); second.result.current.setDesktopEnabled(true);
      first.result.current.notify(event()); second.result.current.notify(event());
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(DesktopMock.instances).toHaveLength(1);
    const ledger = localStorage.getItem(`${key}:ledger:desktop`)!;
    expect(JSON.parse(ledger)).toEqual([{ id: "event-1", at: expect.any(Number) }]);
    expect(ledger).not.toMatch(/secret|private|message|token/);
    for (let i = 0; i < 260; i++) await act(async () => { vi.advanceTimersByTime(1500); first.result.current.notify(event(`next-${i}`)); });
    expect(JSON.parse(localStorage.getItem(`${key}:ledger:desktop`)!)).toHaveLength(256);
  });

  it("expires old ledger entries and falls back to in-tab when storage or locks fail", async () => {
    vi.useFakeTimers();
    DesktopMock.permission = "granted";
    installLocks();
    localStorage.setItem(`${key}:ledger:desktop`, JSON.stringify([{ id: "event-1", at: Date.now() - 86400001 }]));
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    await act(async () => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    expect(DesktopMock.instances).toHaveLength(1);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    await act(async () => { vi.advanceTimersByTime(1500); result.current.notify(event("storage")); result.current.notify(event("storage")); });
    expect(DesktopMock.instances).toHaveLength(2);
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: () => Promise.reject(new Error("blocked")) } });
    await act(async () => { vi.advanceTimersByTime(1500); result.current.notify(event("lock")); result.current.notify(event("lock")); });
    expect(DesktopMock.instances).toHaveLength(3);
  });

  it("does not replay a blocked sound after waiting for a desktop cross-tab lock", async () => {
    DesktopMock.permission = "granted";
    let callback!: () => void;
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, run: () => void) => { callback = run; return Promise.resolve(); } } });
    const listeners = vi.spyOn(document, "addEventListener");
    const { result } = renderHook(() => useNotificationAlerts("operator-1", "token", vi.fn()));
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    const gesture = listeners.mock.calls.find(([name]) => name === "pointerdown")![1] as EventListener;
    await act(async () => gesture({ isTrusted: true } as Event));
    await act(async () => callback());
    expect(result.current.soundStatus).toBe("ready");
    expect(AudioMock.instances[0].oscillators).toHaveLength(0);
  });

  it("does not deliver or write a ledger from a lock callback after logout", async () => {
    let callback!: () => void;
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, run: () => void) => { callback = run; return Promise.resolve(); } } });
    DesktopMock.permission = "granted";
    const { result, rerender } = renderHook(({ token }) => useNotificationAlerts("operator-1", token, vi.fn()), { initialProps: { token: "token" } });
    act(() => { result.current.setDesktopEnabled(true); result.current.notify(event()); });
    rerender({ token: "" });
    await act(async () => callback());
    expect(DesktopMock.instances).toHaveLength(0);
    expect(localStorage.getItem(`${key}:ledger:desktop`)).toBeNull();
  });
});
