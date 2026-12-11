import { useCallback, useLayoutEffect, useRef, useState } from "react";

export type NotificationAlertEvent = {
  alert_id: string;
  kind: "message.received" | "ticket.assigned" | "ticket.transferred" | "assignment.fulfilled" | "specialist.invited";
  ticket_id?: string;
  conversation_id?: string;
};
export type NotificationSoundPreset = "classic" | "soft" | "clear" | "exclusive-1" | "exclusive-2" | "exclusive-3" | "exclusive-4" | "exclusive-5";
export type NotificationAlertSettings = { volume: number; preset: NotificationSoundPreset; desktopEnabled: boolean };
export type NotificationSoundStatus = "locked" | "ready" | "blocked" | "unsupported";
export type NotificationDesktopStatus = NotificationPermission | "unsupported" | "insecure" | "error";

const defaults: NotificationAlertSettings = { volume: 65, preset: "classic", desktopEnabled: false };
const prefix = "support-hub:notification-alerts:v1:";
const ledgerLimit = 256;
const ledgerAge = 24 * 60 * 60 * 1000;
const soundInterval = 700;
const desktopInterval = 1500;
const deliveryWindow = 1500;
const desktopBodies: Record<NotificationAlertEvent["kind"], string> = {
  "message.received": "Новое сообщение в вашем обращении.",
  "ticket.assigned": "Вам назначено обращение.",
  "ticket.transferred": "Вам назначено обращение.",
  "assignment.fulfilled": "Вам назначено обращение.",
  "specialist.invited": "Вас пригласили в обращение.",
};
const media: Partial<Record<NotificationSoundPreset, string>> = {
  "exclusive-1": "cool-zaybal-greeting-kazakhs.mp3",
  "exclusive-2": "damn-why-did-i-come-here.mp3",
  "exclusive-3": "lucky-lucky.mp3",
  "exclusive-4": "there-is-a-penetration.mp3",
  "exclusive-5": "want-to-make-a-fuss.mp3",
};
const presets: Record<"classic" | "soft" | "clear", { type: OscillatorType; frequencies: number[]; duration: number; spacing: number; amplitude: number; attack?: number; offsets?: number[]; durations?: number[] }> = {
  classic: { type: "triangle", frequencies: [784, 1046.5], duration: 0.18, spacing: 0.22, amplitude: 0.1 },
  soft: { type: "sine", frequencies: [523.25, 659.25, 392], duration: 0.32, spacing: 0.27, amplitude: 0.07, attack: 0.07 },
  clear: { type: "square", frequencies: [1046.5, 1046.5, 1568], duration: 0.075, spacing: 0.12, amplitude: 0.055, attack: 0.005, offsets: [0, 0.12, 0.34], durations: [0.075, 0.075, 0.16] },
};

function volumeGain(volume: number) {
  const level = volume / 100;
  return level * (1 + 2.5 * level);
}

function storageKey(operator: string) { return `${prefix}${encodeURIComponent(operator)}`; }
function parseSettings(raw: string | null): NotificationAlertSettings {
  try {
    const value = JSON.parse(raw || "null");
    return {
      volume: typeof value?.volume === "number" && Number.isFinite(value.volume) ? Math.round(Math.max(0, Math.min(100, value.volume))) : defaults.volume,
      preset: typeof value?.preset === "string" && (Object.hasOwn(presets, value.preset) || Object.hasOwn(media, value.preset)) ? value.preset : defaults.preset,
      desktopEnabled: value?.desktopEnabled === true,
    };
  } catch { return { ...defaults }; }
}
function readSettings(operator: string): NotificationAlertSettings {
  try { return parseSettings(localStorage.getItem(storageKey(operator))); }
  catch { return { ...defaults }; }
}
function desktopTag(operator: string, event: NotificationAlertEvent) {
  const target = JSON.stringify([operator, event.ticket_id || "", event.conversation_id || ""]);
  let first = 2166136261, second = 5381;
  for (let i = 0; i < target.length; i++) {
    first = Math.imul(first ^ target.charCodeAt(i), 16777619);
    second = Math.imul(second, 33) ^ target.charCodeAt(i);
  }
  return `support-hub-alert-${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}
function desktopStatus(): NotificationDesktopStatus {
  if (!window.isSecureContext) return "insecure";
  if (typeof window.Notification !== "function") return "unsupported";
  return Notification.permission;
}
function audioConstructor() {
  return window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}
type Session = {
  operator: string;
  active: boolean;
  settings: NotificationAlertSettings;
  context: AudioContext | null;
  media: HTMLAudioElement | null;
  nodes: Set<() => void>;
  notifications: Map<Notification, ReturnType<typeof setTimeout>>;
  seen: Set<string>;
  lastSound: number;
  lastDesktop: number;
  requesting: boolean;
  permissionEpoch: number;
};

function stopMedia(scope: Session) {
  const audio = scope.media;
  if (!audio) return;
  scope.media = null;
  audio.onended = null;
  audio.onerror = null;
  try { audio.pause(); } catch { audio.onended = null; }
  audio.removeAttribute("src");
  try { audio.load(); } catch { audio.onerror = null; }
}

function closeNotifications(scope: Session) {
  scope.notifications.forEach((timer, notification) => {
    clearTimeout(timer); notification.onclick = null; notification.onclose = null; notification.close();
  });
  scope.notifications.clear();
}

export function useNotificationAlerts(operatorId: string | null, token: string, onOpen: (event: NotificationAlertEvent) => void) {
  const [settings, setSettings] = useState<NotificationAlertSettings>({ ...defaults });
  const [soundStatus, setSoundStatus] = useState<NotificationSoundStatus>("locked");
  const [desktop, setDesktop] = useState<NotificationDesktopStatus>(desktopStatus);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [persistenceBlocked, setPersistenceBlocked] = useState(false);
  const session = useRef<Session | null>(null);
  const open = useRef(onOpen);
  const memory = useRef<{ operator: string | null; seen: Set<string> }>({ operator: null, seen: new Set() });
  useLayoutEffect(() => { open.current = onOpen; }, [onOpen]);

  const unlock = useCallback((scope: Session): Promise<boolean> => {
    if (!scope.active) return Promise.resolve(false);
    const Constructor = audioConstructor();
    if (!Constructor) { setSoundStatus("unsupported"); return Promise.resolve(false); }
    try {
      if (!scope.context) {
        scope.context = new Constructor();
        scope.context.onstatechange = () => {
          if (scope.active) setSoundStatus(scope.context?.state === "running" ? "ready" : "blocked");
        };
      }
      const context = scope.context;
      const resumed = context.state === "running" ? Promise.resolve() : context.resume();
      return resumed.then(() => {
        if (!scope.active) return false;
        const ready = context.state === "running";
        setSoundStatus(ready ? "ready" : "blocked");
        return ready;
      }).catch(() => { if (scope.active) setSoundStatus("blocked"); return false; });
    } catch { setSoundStatus("blocked"); return Promise.resolve(false); }
  }, []);

  const play = useCallback((scope: Session) => {
    if (!scope.active || scope.settings.volume === 0) return false;
    const context = scope.context;
    if (!context || context.state !== "running") {
      setSoundStatus(!audioConstructor() ? "unsupported" : context ? "blocked" : "locked");
      return false;
    }
    const now = Date.now();
    if (now - scope.lastSound < soundInterval) return false;
    const selected = scope.settings.preset;
    const file = media[selected];
    if (file) {
      try {
        stopMedia(scope);
        const audio = new Audio(`${import.meta.env.BASE_URL}sounds/${file}`);
        scope.media = audio;
        audio.volume = scope.settings.volume / 100;
        audio.onended = () => { if (scope.media === audio) stopMedia(scope); };
        audio.onerror = () => { if (scope.media === audio) { stopMedia(scope); if (scope.lastSound === now) scope.lastSound = -Infinity; setSoundStatus("blocked"); } };
        scope.lastSound = now;
        const started = audio.play();
        return Promise.resolve(started).then(() => {
          if (!scope.active || scope.media !== audio || scope.settings.volume === 0 || scope.settings.preset !== selected) {
            if (scope.media === audio) stopMedia(scope);
            return false;
          }
          setSoundStatus("ready");
          return true;
        }).catch(() => {
          if (scope.active && scope.media === audio) { stopMedia(scope); if (scope.lastSound === now) scope.lastSound = -Infinity; setSoundStatus("blocked"); }
          return false;
        });
      } catch {
        stopMedia(scope);
        if (scope.lastSound === now) scope.lastSound = -Infinity;
        setSoundStatus("blocked");
        return false;
      }
    }
    const preset = presets[scope.settings.preset as keyof typeof presets];
    try {
      preset.frequencies.forEach((frequency, index) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const dispose = () => {
          oscillator.onended = null;
          try { oscillator.stop(); } catch { oscillator.onended = null; }
          oscillator.disconnect();
          gain.disconnect();
          scope.nodes.delete(dispose);
        };
        scope.nodes.add(dispose);
        oscillator.onended = dispose;
        const start = context.currentTime + (preset.offsets?.[index] ?? index * preset.spacing);
        const end = start + (preset.durations?.[index] ?? preset.duration);
        oscillator.type = preset.type;
        oscillator.frequency.setValueAtTime(frequency, start);
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(preset.amplitude * volumeGain(scope.settings.volume), start + (preset.attack ?? 0.015));
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(start);
        oscillator.stop(end + 0.02);
      });
      scope.lastSound = now;
      setSoundStatus("ready");
      return true;
    } catch {
      scope.nodes.forEach(dispose => dispose());
      setSoundStatus("blocked");
      return false;
    }
  }, []);

  useLayoutEffect(() => {
    setRequestingPermission(false);
    setPersistenceBlocked(false);
    setDesktop(desktopStatus());
    setSoundStatus(audioConstructor() ? "locked" : "unsupported");
    if (memory.current.operator !== operatorId) memory.current = { operator: operatorId, seen: new Set() };
    if (!operatorId || !token) { setSettings({ ...defaults }); return; }
    const scope: Session = {
      operator: operatorId, active: true, settings: readSettings(operatorId), context: null, media: null,
      nodes: new Set(), notifications: new Map(), seen: memory.current.seen,
      lastSound: -Infinity, lastDesktop: -Infinity, requesting: false, permissionEpoch: 0,
    };
    session.current = scope;
    setSettings(scope.settings);
    const gesture = (event: Event) => { if (event.isTrusted) void unlock(scope); };
    const refreshPermission = () => { if (scope.active) setDesktop(desktopStatus()); };
    const syncSettings = (event: StorageEvent) => {
      if (!scope.active || (event.key !== storageKey(scope.operator) && event.key !== null)) return;
      try {
        if (event.storageArea && event.storageArea !== localStorage) return;
        const next = parseSettings(localStorage.getItem(storageKey(scope.operator)));
        if (next.desktopEnabled !== scope.settings.desktopEnabled) scope.permissionEpoch++;
        if (next.preset !== scope.settings.preset || next.volume === 0) stopMedia(scope);
        else if (scope.media) scope.media.volume = next.volume / 100;
        scope.settings = next;
        if (!next.desktopEnabled) closeNotifications(scope);
        setSettings(next);
        setPersistenceBlocked(false);
      } catch { setPersistenceBlocked(true); }
    };
    window.addEventListener("storage", syncSettings);
    document.addEventListener("pointerdown", gesture, true);
    document.addEventListener("keydown", gesture, true);
    window.addEventListener("focus", refreshPermission);
    return () => {
      scope.active = false;
      session.current = null;
      document.removeEventListener("pointerdown", gesture, true);
      document.removeEventListener("keydown", gesture, true);
      window.removeEventListener("focus", refreshPermission);
      window.removeEventListener("storage", syncSettings);
      closeNotifications(scope);
      stopMedia(scope);
      scope.nodes.forEach(dispose => dispose());
      if (scope.context) {
        scope.context.onstatechange = null;
        try { void scope.context.close().catch(() => undefined); } catch { return; }
      }
    };
  }, [operatorId, token, unlock]);

  const update = useCallback((patch: Partial<NotificationAlertSettings>) => {
    const scope = session.current;
    if (!scope?.active) return;
    const next = { ...scope.settings, ...patch };
    if (next.preset !== scope.settings.preset || next.volume === 0) stopMedia(scope);
    else if (scope.media) scope.media.volume = next.volume / 100;
    scope.settings = next;
    setSettings(next);
    try {
      localStorage.setItem(storageKey(scope.operator), JSON.stringify(scope.settings));
      setPersistenceBlocked(false);
    } catch { setPersistenceBlocked(true); }
  }, []);
  const setVolume = useCallback((volume: number) => {
    if (Number.isFinite(volume)) update({ volume: Math.round(Math.max(0, Math.min(100, volume))) });
  }, [update]);
  const setPreset = useCallback((preset: NotificationSoundPreset) => {
    if (Object.hasOwn(presets, preset) || Object.hasOwn(media, preset)) update({ preset });
  }, [update]);
  const setDesktopEnabled = useCallback((enabled: boolean) => {
    const scope = session.current;
    if (!scope?.active) return;
    scope.permissionEpoch++;
    update({ desktopEnabled: enabled });
    setDesktop(desktopStatus());
    if (!enabled) closeNotifications(scope);
  }, [update]);
  const requestDesktopPermission = useCallback(() => {
    const scope = session.current;
    if (!scope?.active || scope.requesting) return;
    const status = desktopStatus();
    setDesktop(status);
    if (status !== "default") return;
    scope.requesting = true;
    const epoch = scope.permissionEpoch;
    setRequestingPermission(true);
    try {
      void Notification.requestPermission().then(permission => {
        if (!scope.active || epoch !== scope.permissionEpoch) return;
        setDesktop(permission);
      }).catch(() => {
        if (scope.active && epoch === scope.permissionEpoch) setDesktop("error");
      }).finally(() => {
        scope.requesting = false;
        if (scope.active) setRequestingPermission(false);
      });
    } catch {
      scope.requesting = false;
      setRequestingPermission(false);
      setDesktop("error");
    }
  }, []);
  const previewSound = useCallback(() => {
    const scope = session.current;
    if (scope?.active) void unlock(scope).then(ready => { if (ready) void play(scope); });
  }, [unlock, play]);

  const notify = useCallback((event: NotificationAlertEvent) => {
    const scope = session.current;
    if (!scope?.active || typeof event.alert_id !== "string" || !event.alert_id || event.alert_id.length > 256 || scope.seen.has(event.alert_id) || !Object.hasOwn(desktopBodies, event.kind)) return;
    scope.seen.add(event.alert_id);
    if (scope.seen.size > ledgerLimit) scope.seen.delete(scope.seen.values().next().value!);
    const receivedAt = Date.now();
    const target: NotificationAlertEvent = {
      alert_id: event.alert_id, kind: event.kind,
      ticket_id: event.ticket_id, conversation_id: event.conversation_id,
    };
    const fresh = () => scope.active && Date.now() - receivedAt < deliveryWindow;
    const soundReady = () => fresh() && scope.context?.state === "running" && scope.settings.volume > 0 && Date.now() - scope.lastSound >= soundInterval;
    const desktopReady = () => fresh() && scope.settings.desktopEnabled && desktopStatus() === "granted" && (document.hidden || !document.hasFocus()) && Date.now() - scope.lastDesktop >= desktopInterval;
    setDesktop(desktopStatus());
    const deliverDesktop = () => {
      try {
        const notification = new Notification("Support Hub", {
          body: desktopBodies[target.kind], silent: true, tag: desktopTag(scope.operator, target),
        });
        closeNotifications(scope);
        scope.lastDesktop = Date.now();
        const release = () => {
          clearTimeout(scope.notifications.get(notification));
          scope.notifications.delete(notification);
          notification.onclick = null;
          notification.onclose = null;
        };
        const close = () => { release(); notification.close(); };
        notification.onclick = () => {
          if (!scope.active || !scope.notifications.has(notification)) return;
          try { window.focus(); open.current(target); } finally { close(); }
        };
        notification.onclose = release;
        scope.notifications.set(notification, setTimeout(close, 12000));
        return true;
      } catch { if (scope.active) setDesktop("error"); return false; }
    };
    const claim = (channel: "sound" | "desktop", ready: () => boolean, deliver: () => boolean | Promise<boolean>, interval: number) => {
      if (!ready()) return;
      const fallback = () => { if (ready()) deliver(); };
      if (!navigator.locks?.request) { fallback(); return; }
      const key = `${storageKey(scope.operator)}:ledger:${channel}`;
      let handled = false;
      try {
        void navigator.locks.request(key, () => {
          handled = true;
          if (!ready()) return;
          const now = Date.now();
          let entries: { id: string; at: number }[] | null = null;
          try {
            const raw: unknown = JSON.parse(localStorage.getItem(key) || "[]");
            entries = (Array.isArray(raw) ? raw : []).filter((entry): entry is { id: string; at: number } =>
              typeof entry?.id === "string" && entry.id.length <= 256 && typeof entry.at === "number" && entry.at > now - ledgerAge && entry.at <= now,
            ).slice(-ledgerLimit).map(({ id, at }) => ({ id, at }));
            if (entries.some(entry => entry.id === target.alert_id || now - entry.at < interval)) return;
          } catch { setPersistenceBlocked(true); }
           if (!ready() || !entries) return;
           return Promise.resolve(deliver()).then(delivered => {
             if (!delivered || !fresh()) return;
             entries.push({ id: target.alert_id, at: now });
             try { localStorage.setItem(key, JSON.stringify(entries.slice(-ledgerLimit))); }
             catch { setPersistenceBlocked(true); }
           });
        }).catch(() => { if (!handled) fallback(); });
      } catch { if (!handled) fallback(); }
    };
    claim("sound", soundReady, () => play(scope), soundInterval);
    claim("desktop", desktopReady, deliverDesktop, desktopInterval);
  }, [play]);

  return { settings, setVolume, setPreset, desktopStatus: desktop, setDesktopEnabled, requestDesktopPermission, requestingPermission, previewSound, soundStatus, persistenceBlocked, notify };
}

export type NotificationAlerts = ReturnType<typeof useNotificationAlerts>;
