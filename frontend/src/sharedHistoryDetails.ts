import { useEffect, useRef, useState } from "react";
import { historyRequest, type HistoryDetail } from "./history-api";

export type HistoryDetailState = { data: HistoryDetail | null; error: string; loading: boolean; retry: () => void };
type ReadState<T> = { key: string; data: T | null; error: string; loading: boolean };

export function useHistoryRead<T>(token: string, path: string, active: boolean, refreshKey?: string | number) {
  const completed = useRef<{ key: string; request: string } | null>(null);
  const refresh = useRef<(() => void) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([token, path]);
  const request = JSON.stringify([refreshKey, attempt]);
  const latest = useRef({ request, live: refreshKey !== undefined });
  latest.current = { request, live: refreshKey !== undefined };
  const [state, setState] = useState<ReadState<T>>({ key, data: null, error: "", loading: true });
  useEffect(() => {
    if (completed.current?.key !== key) completed.current = null;
    if (!active) return;
    const controller = new AbortController();
    let running = false;
    let handled = !latest.current.live && completed.current?.key === key ? completed.current.request : null;
    const load = async () => {
      const requested = latest.current.request;
      if (running || controller.signal.aborted || handled === requested) return;
      running = true;
      setState(previous => previous.key === key && previous.data !== null ? previous : { key, data: null, error: "", loading: true });
      try {
        const data = await historyRequest<T>(token, path, controller.signal);
        if (!controller.signal.aborted && requested === latest.current.request) {
          completed.current = { key, request: requested };
          setState({ key, data, error: "", loading: false });
        }
      } catch (cause) {
        if (!controller.signal.aborted && requested === latest.current.request) {
          const message = cause instanceof Error ? cause.message : "Ошибка загрузки";
          setState(previous => {
            const data = previous.key === key ? previous.data : null;
            return { key, data, error: data !== null ? `Не удалось обновить данные. Показаны ранее загруженные данные. ${message}` : message, loading: false };
          });
        }
      } finally {
        running = false;
        handled = requested;
        if (!controller.signal.aborted && requested !== latest.current.request) void load();
      }
    };
    refresh.current = () => { void load(); };
    void load();
    return () => { controller.abort(); refresh.current = null; };
  }, [token, path, key, active]);
  useEffect(() => { refresh.current?.(); }, [request]);
  const visible = state.key === key ? state : { data: null, error: "", loading: true };
  return { data: visible.data, error: visible.error, loading: visible.loading, retry: () => setAttempt(value => value + 1) };
}
