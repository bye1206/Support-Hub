import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { adminRequest, type AdminPage, type ReviewSummary } from "./admin-registers-api";
import { RequestError, subscribeAuthorizationFailure } from "./request-authorization";

export function useRegisterScroll(visible: boolean, resetKey: number) {
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef(0);
  const previous = useRef(resetKey);
  useLayoutEffect(() => {
    if (previous.current !== resetKey) { position.current = 0; previous.current = resetKey; }
    if (visible && scroll.current) scroll.current.scrollTop = position.current;
  }, [visible, resetKey]);
  return { ref: scroll, onScroll: () => { if (visible && scroll.current) position.current = scroll.current.scrollTop; } };
}

type State<T> = { key: string; revision: number; items: T[]; summary?: ReviewSummary; cursor: string | null; loaded: boolean; loading: boolean; error: string; more: boolean; pages: number; windowIndex: number; pending: boolean; authorizationStatus: number };
const empty = <T,>(key: string, revision: number, windowIndex = 0): State<T> => ({ key, revision, items: [], cursor: null, loaded: false, loading: false, error: "", more: false, pages: 0, windowIndex, pending: false, authorizationStatus: 0 });

export function useAdminRegisterPaging<T>(token: string, path: string | null, active: boolean, decode: (data: unknown) => AdminPage<T>, identity: (item: T) => string, revision = 0, maxPages = 10, resetKey = 0) {
  const key = JSON.stringify([token, path, resetKey]);
  const cache = useRef(empty<T>(key, revision));
  const windows = useRef<(string | null)[]>([null]);
  const seen = useRef(new Set<string>());
  const request = useRef<AbortController | null>(null);
  const latest = useRef({ key, revision, active });
  latest.current = { key, revision, active };
  const [state, setState] = useState(cache.current);
  const [authorizationGeneration, setAuthorizationGeneration] = useState(0);
  useLayoutEffect(() => subscribeAuthorizationFailure(token, error => {
    request.current?.abort();
    windows.current = [null]; seen.current.clear();
    cache.current = { ...empty<T>(latest.current.key, latest.current.revision), authorizationStatus: error.status, error: error.message };
    setState(cache.current);
    setAuthorizationGeneration(value => value + 1);
  }), [token]);
  const load = useCallback(() => {
    if (!active || !token || !path) return;
    if (cache.current.key !== key) {
      request.current?.abort();
      cache.current = empty<T>(key, revision);
      windows.current = [null]; seen.current.clear();
    }
    const current = cache.current;
    const refreshing = current.revision !== revision;
    if (current.loading || (!refreshing && current.loaded && (!current.more || current.pages >= maxPages))) return;
    const controller = new AbortController();
    request.current = controller;
    const valid = () => !controller.signal.aborted && latest.current.active && latest.current.key === key && latest.current.revision === revision;
    cache.current = { ...current, loading: true, error: "", pending: true };
    setState(cache.current);
    void (async () => {
      let cursor = refreshing || !current.loaded ? windows.current[current.windowIndex] : current.cursor;
      const visited = refreshing ? new Set<string>() : new Set(seen.current);
      const unique = new Map((refreshing ? [] : current.items).map(item => [identity(item), item]));
      let summary = current.summary;
      let more = false;
      let pages = refreshing ? 0 : current.pages;
      const count = refreshing ? Math.max(1, current.pages) : 1;
      for (let index = 0; index < count; index++) {
        const cursorKey = cursor || "";
        const raw = await adminRequest(token, `${path}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, controller.signal);
        if (!valid()) return;
        const page = decode(raw);
        visited.add(cursorKey);
        page.items.forEach(item => unique.set(identity(item), item));
        summary = page.summary;
        cursor = page.next_cursor;
        pages++;
        more = Boolean(page.has_more && cursor && !visited.has(cursor) && !windows.current.includes(cursor));
        if (!more) break;
      }
      if (!valid()) return;
      seen.current = visited;
      cache.current = { ...current, revision, items: [...unique.values()], summary, cursor, loaded: true, loading: false, pending: false, error: "", more, pages, authorizationStatus: 0 };
      setState(cache.current);
    })().catch((cause: unknown) => {
      if (!valid()) return;
      cache.current = { ...current, loading: false, pending: false, error: cause instanceof RequestError ? cause.message : "Ошибка сети. Повторите попытку." };
      setState(cache.current);
    });
  }, [active, token, path, key, revision, maxPages, decode, identity]);
  useEffect(() => {
    if (cache.current.key !== key) {
      cache.current = empty<T>(key, revision);
      windows.current = [null]; seen.current.clear();
      setState(cache.current);
    }
    if (!cache.current.authorizationStatus && (!cache.current.loaded || cache.current.pending || cache.current.revision !== revision)) load();
    else setState(cache.current);
    return () => { request.current?.abort(); cache.current = { ...cache.current, loading: false }; };
  }, [key, revision, load]);
  const changeWindow = useCallback((direction: "next" | "previous") => {
    const current = cache.current;
    if (!active || !path || current.loading || current.key !== key || current.revision !== revision) return;
    if (direction === "next") {
      if (!current.more || current.pages < maxPages || !current.cursor) return;
      windows.current.push(current.cursor);
    } else {
      if (!current.windowIndex) return;
      windows.current.pop();
    }
    request.current?.abort(); seen.current.clear();
    cache.current = empty<T>(key, revision, windows.current.length - 1);
    setState(cache.current); load();
  }, [active, path, key, revision, maxPages, load]);
  const visible = state.key === key ? state : empty<T>(key, revision);
  return { ...visible, authorizationGeneration, loading: active && visible.loading, refreshing: visible.revision !== revision, capped: visible.pages >= maxPages && visible.more, load, changeWindow };
}
