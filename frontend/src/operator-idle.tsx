import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./operator-idle.css";

const WARNING_MS = 30 * 60 * 1000;
const COALESCE_MS = 20000;

type ActivityState = { active: boolean; presence: string; idle_seconds: number; warning: boolean };
type Props = { token: string; operatorId: string; presence: string; onExpired: () => void; onWarning?: () => void };

export default function OperatorIdle({ token, operatorId, presence, onExpired, onWarning }: Props) {
  const [warning, setWarning] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [failure, setFailure] = useState(false);
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const warningCallback = useRef(onWarning);
  warningCallback.current = onWarning;
  const acknowledgeButton = useRef<HTMLButtonElement>(null);
  const idleDialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!warning) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusButton = () => acknowledgeButton.current?.focus({ preventScroll: true });
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Node && idleDialog.current?.contains(event.target)) {
        event.stopImmediatePropagation();
        return;
      }
      focusButton();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== "Tab" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Tab") focusButton();
    };
    document.addEventListener("focusin", focus, true);
    document.addEventListener("keydown", keyboard, true);
    focusButton();
    return () => {
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("keydown", keyboard, true);
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [warning]);

  useEffect(() => {
    if (!token || !operatorId || presence !== "ACTIVE") {
      setWarning(false);
      setAcknowledging(false);
      setFailure(false);
      return;
    }
    let alive = true;
    let lastGesture = Date.now();
    let lastSent = -Infinity;
    let pending = false;
    let inFlight = false;
    let checking = false;
    let warned = false;
    let acknowledgingNow = false;
    let timer = 0;
    let flushTimer = 0;
    let audio: AudioContext | null = null;
    let oscillator: OscillatorNode | null = null;
    let gain: GainNode | null = null;
    const key = `support-hub-idle-${operatorId}`;
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(key);
    const store = (timestamp: number) => {
      try { localStorage.setItem(key, String(timestamp)); return true; }
      catch { return false; }
    };
    const stopSound = () => {
      try { oscillator?.stop(); } catch { oscillator?.disconnect(); }
      oscillator?.disconnect();
      gain?.disconnect();
      oscillator = null;
      gain = null;
    };
    const hide = () => {
      warned = false;
      setWarning(false);
      setFailure(false);
      stopSound();
    };
    const siren = () => {
      if (oscillator) return;
      if (!audio) {
        try { audio = new AudioContext(); void audio.resume().catch(() => undefined); }
        catch { audio = null; }
      }
      if (!audio) return;
      try {
        const source = audio.createOscillator();
        const volume = audio.createGain();
        oscillator = source;
        gain = volume;
        source.type = "sawtooth";
        volume.gain.setValueAtTime(0.0001, audio.currentTime);
        for (let i = 0; i < 6; i++) {
          const at = audio.currentTime + i * 0.5;
          source.frequency.setValueAtTime(i % 2 ? 660 : 880, at);
          volume.gain.setValueAtTime(0.16, at);
          volume.gain.setValueAtTime(0.0001, at + 0.46);
        }
        source.connect(volume);
        volume.connect(audio.destination);
        source.start();
        source.stop(audio.currentTime + 3);
        source.onended = () => { if (oscillator === source) stopSound(); };
      } catch { stopSound(); }
    };
    const show = () => {
      if (warned || !alive) return;
      warned = true;
      warningCallback.current?.();
      setWarning(true);
      siren();
    };
    const request = async (activity: boolean): Promise<ActivityState> => {
      const response = await fetch("/api/v1/operator/auth/activity", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ activity }),
      });
      if (response.status === 401) {
        if (alive) expired.current();
        throw new Error("expired");
      }
      if (!response.ok) throw new Error("activity unavailable");
      const state = await response.json() as ActivityState;
      if (typeof state.active !== "boolean" || typeof state.idle_seconds !== "number" || typeof state.warning !== "boolean") throw new Error("invalid activity state");
      return state;
    };
    const reconcile = (state: ActivityState) => {
      if (!alive) return;
      if (state.presence !== "ACTIVE" || !state.active) { hide(); return; }
      lastGesture = Date.now() - state.idle_seconds * 1000;
      if (state.warning) show();
      else if (warned) hide();
    };
    const check = async () => {
      if (!alive || checking || inFlight) return;
      checking = true;
      const observedGesture = lastGesture;
      try {
        const state = await request(false);
        if (observedGesture === lastGesture) reconcile(state);
      } catch { return; }
      finally { checking = false; }
    };
    const send = async () => {
      if (!alive || warned || !pending || inFlight) return;
      pending = false;
      inFlight = true;
      lastSent = Date.now();
      try { reconcile(await request(true)); }
      catch { if (alive) pending = true; }
      finally {
        inFlight = false;
        if (alive && pending && !warned && !flushTimer) flushTimer = window.setTimeout(() => { flushTimer = 0; void send(); }, Math.max(0, COALESCE_MS - (Date.now() - lastSent)));
      }
    };
    const receive = (value: unknown) => {
      if (typeof value !== "number" || !Number.isFinite(value) || value > Date.now() + 1000) return;
      lastGesture = Math.max(lastGesture, value);
      if (warned) void check();
    };
    const storage = (event: StorageEvent) => {
      if (event.key === key && event.newValue) receive(Number(event.newValue));
    };
    const gesture = (event: Event) => {
      if (warned || (event instanceof KeyboardEvent && (event.repeat || ["Shift", "Control", "Alt", "Meta"].includes(event.key)))) return;
      const now = Date.now();
      lastGesture = now;
      pending = true;
      store(now);
      channel?.postMessage(now);
      if (!audio) {
        try { audio = new AudioContext(); void audio.resume().catch(() => undefined); } catch { audio = null; }
      } else if (audio.state === "suspended") void audio.resume().catch(() => undefined);
      if (!inFlight && now - lastSent >= COALESCE_MS) void send();
      else if (!flushTimer) flushTimer = window.setTimeout(() => { flushTimer = 0; void send(); }, COALESCE_MS);
    };
    const tick = () => {
      if (!alive) return;
      if (Date.now() - lastGesture >= WARNING_MS || warned) void check();
      timer = window.setTimeout(tick, warned ? 15000 : Math.min(15000, Math.max(1000, WARNING_MS - (Date.now() - lastGesture))));
    };
    const resume = () => { if (!document.hidden) void check(); };
    const warningEvent = () => { void check(); };
    channel?.addEventListener("message", event => receive(event.data));
    window.addEventListener("operator.idle_warning", warningEvent);
    window.addEventListener("storage", storage);
    document.addEventListener("pointerdown", gesture, true);
    document.addEventListener("keydown", gesture, true);
    document.addEventListener("visibilitychange", resume);
    void check();
    timer = window.setTimeout(tick, 15000);
    const acknowledge = async () => {
      if (acknowledgingNow || !warned) return;
      acknowledgingNow = true;
      setAcknowledging(true);
      try {
        const state = await request(true);
        if (!alive) return;
        if (state.active && state.presence === "ACTIVE" && !state.warning) {
          lastGesture = Date.now();
          lastSent = lastGesture;
          store(lastGesture);
          channel?.postMessage(lastGesture);
          hide();
        } else if (!state.active) expired.current();
        else setFailure(true);
      } catch { if (alive) setFailure(true); }
      finally { acknowledgingNow = false; if (alive) setAcknowledging(false); }
    };
    acknowledgeRef.current = acknowledge;
    return () => {
      alive = false;
      acknowledgeRef.current = null;
      window.clearTimeout(timer);
      window.clearTimeout(flushTimer);
      document.removeEventListener("pointerdown", gesture, true);
      document.removeEventListener("keydown", gesture, true);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("operator.idle_warning", warningEvent);
      window.removeEventListener("storage", storage);
      channel?.close();
      stopSound();
      if (audio) void audio.close().catch(() => undefined);
    };
  }, [token, operatorId, presence]);

  const acknowledgeRef = useRef<(() => Promise<void>) | null>(null);
  if (!warning) return null;
  return createPortal(<div ref={idleDialog} className="operator-idle" role="alertdialog" aria-modal="true" aria-labelledby="operator-idle-title"><div className="operator-idle-content"><h1 id="operator-idle-title">Боец, ты там уснул?</h1><button ref={acknowledgeButton} type="button" aria-disabled={acknowledging} onClick={() => void acknowledgeRef.current?.()}>Я здесь</button>{failure && <p role="alert">Не удалось подтвердить активность. Попробуйте ещё раз.</p>}</div></div>, document.body);
}
