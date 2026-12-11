import { useCallback, useEffect, useRef, useState } from "react";
import { historyRequest } from "./history-api";

type CursorPage<T> = { items: T[]; has_more: boolean; next_cursor: string | null };
type PagingState<T> = { key: string; items: T[]; cursor: string | null; loaded: boolean; loading: boolean; error: string; more: boolean; pages: number; windowIndex: number };
const empty = <T,>(key: string, windowIndex = 0, cursor: string | null = null): PagingState<T> => ({ key, items: [], cursor, loaded: false, loading: false, error: "", more: false, pages: 0, windowIndex });

export function useHistoryPaging<T>(token: string, path: string | null, active: boolean, decode: (data: unknown) => CursorPage<T>, identity: (item: T) => string, maxPages = 20, revision = 0) {
  const key = `${token}:${path}:${revision}`;
  const cache = useRef(empty<T>(key));
  const request = useRef<AbortController | null>(null);
  const seen = useRef(new Set<string>());
  const windows = useRef<(string | null)[]>([null]);
  const [state, setState] = useState(cache.current);
  const load = useCallback(() => {
    if (!active || !path) return;
    if (cache.current.key !== key) {
      request.current?.abort();
      cache.current = empty<T>(key);
      seen.current.clear();
      windows.current = [null];
    }
    const current = cache.current;
    if (current.loading || current.pages >= maxPages || (current.loaded && !current.more)) return;
    const cursorKey = current.cursor ?? "";
    if (seen.current.has(cursorKey)) return;
    const controller = new AbortController();
    request.current = controller;
    cache.current = { ...current, loading: true, error: "" };
    setState(cache.current);
    const url = current.cursor ? `${path}&cursor=${encodeURIComponent(current.cursor)}` : path;
    void historyRequest<unknown>(token, url, controller.signal).then(raw => {
      if (controller.signal.aborted || cache.current.key !== key) return;
      const data = decode(raw);
      seen.current.add(cursorKey);
      const unique = new Map(current.items.map(item => [identity(item), item]));
      data.items.forEach(item => { if (!unique.has(identity(item))) unique.set(identity(item), item); });
      cache.current = { key, items: [...unique.values()], cursor: data.next_cursor, loaded: true, loading: false, error: "", more: Boolean(data.has_more && data.next_cursor && !seen.current.has(data.next_cursor) && !windows.current.includes(data.next_cursor)), pages: current.pages + 1, windowIndex: current.windowIndex };
      setState(cache.current);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted || cache.current.key !== key) return;
      cache.current = { ...current, loading: false, error: cause instanceof Error ? cause.message : "Ошибка загрузки" };
      setState(cache.current);
    });
  }, [active, path, token, key, decode, identity, maxPages]);
  useEffect(() => {
    if (cache.current.key !== key) {
      cache.current = empty<T>(key);
      seen.current.clear();
      windows.current = [null];
      setState(cache.current);
    }
    if (!cache.current.loaded) load();
    else setState(cache.current);
    return () => {
      request.current?.abort();
      cache.current = { ...cache.current, loading: false };
    };
  }, [key, load]);
  const changeWindow = useCallback((direction: "next" | "previous") => {
    const current = cache.current;
    if (!active || !path || current.key !== key) return;
    if (direction === "next") {
      if (current.loading || current.pages < maxPages || !current.more || !current.cursor) return;
      windows.current.push(current.cursor);
    } else {
      if (!current.windowIndex) return;
      windows.current.pop();
    }
    request.current?.abort();
    seen.current.clear();
    const windowIndex = windows.current.length - 1;
    cache.current = empty<T>(key, windowIndex, windows.current[windowIndex]);
    setState(cache.current);
    load();
  }, [active, path, key, maxPages, load]);
  const visible = state.key === key ? state : empty<T>(key);
  return { ...visible, loading: active && visible.loading, capped: visible.pages >= maxPages && visible.more, load, changeWindow };
}
