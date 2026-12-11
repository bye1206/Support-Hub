import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAdminRegisterPaging } from "./AdminRegisterPaging";
import type { AdminPage } from "./admin-registers-api";

type Item = { record_key: string; ticket_id: string };
const decode = (data: unknown) => data as AdminPage<Item>;
const identity = (item: Item) => item.record_key;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const page = (start: number): AdminPage<Item> => ({ items: [{ record_key: `support:${start}`, ticket_id: "same" }, { record_key: `interaction:${start}`, ticket_id: "same" }], has_more: true, next_cursor: String(start + 1) });
const defaults = { token: "auth", path: "/reviews?direction=all&limit=50" as string | null, active: true, revision: 0, reset: 0 };
function usePage(props: typeof defaults) { return useAdminRegisterPaging(props.token, props.path, props.active, decode, identity, props.revision, 2, props.reset); }
function deferred() { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
function network(intercept?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined) {
  const calls: { url: URL; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://localhost"); calls.push({ url, init });
    return intercept?.(url, init) ?? json(page(Number(url.searchParams.get("cursor") || 0)));
  }));
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("admin bounded registry paging", () => {
  it("never fetches before Find and uses admin rather than operator routing", async () => {
    const calls = network();
    const { result, rerender } = renderHook(usePage, { initialProps: { ...defaults, path: null as string | null } });
    act(() => result.current.load()); expect(calls).toHaveLength(0);
    rerender(defaults); await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(calls[0].url.pathname).toBe("/api/v1/admin/reviews");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer auth" });
    expect(result.current.items).toHaveLength(2);
  });
  it("retains both directions for the same ticket and terminates repeated cursors without duplicates", async () => {
    const calls = network(url => url.searchParams.has("cursor") ? json({ ...page(0), next_cursor: "1" }) : undefined);
    const { result } = renderHook(() => usePage(defaults));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => { result.current.load(); result.current.load(); });
    await waitFor(() => expect(result.current.more).toBe(false));
    expect(result.current.items).toEqual(page(0).items);
    act(() => result.current.load()); expect(calls).toHaveLength(2);
  });
  it("bounds record memory and makes every later and earlier window accessible", async () => {
    const calls = network();
    const { result } = renderHook(() => usePage(defaults));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    for (let index = 0; index < 3; index++) {
      act(() => result.current.load()); await waitFor(() => expect(result.current.capped).toBe(true));
      expect(result.current.items).toHaveLength(4);
      const count = calls.length; act(() => result.current.load()); expect(calls).toHaveLength(count);
      act(() => result.current.changeWindow("next"));
      await waitFor(() => expect(result.current.items[0].record_key).toBe(`support:${(index + 1) * 2}`));
    }
    act(() => result.current.changeWindow("previous"));
    await waitFor(() => expect(result.current.items[0].record_key).toBe("support:4"));
    expect(result.current.items).toHaveLength(2);
  });
  it("keeps the snapshot during revisions and atomically refreshes all loaded pages with the applied query", async () => {
    const pending = deferred(); let refresh = false;
    const calls = network(url => refresh && !url.searchParams.has("cursor") ? pending.promise : undefined);
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load()); await waitFor(() => expect(result.current.items).toHaveLength(4));
    const previous = result.current.items;
    refresh = true; rerender({ ...defaults, revision: 1 });
    expect(result.current.items).toEqual(previous); expect(result.current.loading).toBe(true);
    await act(async () => pending.resolve(json(page(0))));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.items).toEqual(previous);
    expect(calls.map(call => call.url.searchParams.get("cursor"))).toEqual([null, "1", null, "1"]);
    expect(calls.every(call => call.url.searchParams.get("direction") === "all")).toBe(true);
  });
  it.each(["token", "path", "revision", "reset", "active"] as const)("aborts and rejects late results on %s changes", async change => {
    const pending = deferred(); let hold = true;
    const calls = network(url => hold && url.searchParams.get("cursor") === "1" ? pending.promise : undefined);
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load()); const old = calls.at(-1)!;
    const next = { ...defaults, [change]: change === "token" ? "new-auth" : change === "path" ? "/reviews?direction=support&limit=50" : change === "active" ? false : 1 };
    rerender(next); expect(old.init.signal?.aborted).toBe(true);
    if (change === "active") {
      const count = calls.length; act(() => result.current.load()); expect(calls).toHaveLength(count);
      hold = false; rerender({ ...defaults, revision: 2 });
    }
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => pending.resolve(json({ ...page(999), has_more: false })));
    expect(result.current.items.some(item => item.record_key.includes("999"))).toBe(false);
  });
  it.each([401, 403])("purges every cached window and summary on HTTP %s and retries from the first cursor", async status => {
    let denied = false;
    const calls = network(() => denied ? json({ error: { message: "PRIVATE_RESPONSE" } }, status) : undefined);
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load()); await waitFor(() => expect(result.current.capped).toBe(true));
    act(() => result.current.changeWindow("next")); await waitFor(() => expect(result.current.items[0].record_key).toBe("support:2"));
    denied = true; rerender({ ...defaults, revision: 1 });
    await waitFor(() => expect(result.current.authorizationStatus).toBe(status));
    expect(result.current.items).toEqual([]); expect(result.current.summary).toBeUndefined();
    expect(result.current.cursor).toBeNull(); expect(result.current.windowIndex).toBe(0); expect(result.current.pages).toBe(0);
    expect(result.current.error).not.toContain("PRIVATE_RESPONSE");
    const count = calls.length;
    rerender({ ...defaults, active: false, revision: 2 }); rerender({ ...defaults, revision: 2 });
    expect(calls).toHaveLength(count);
    denied = false; act(() => result.current.load()); await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(calls.at(-1)!.url.searchParams.has("cursor")).toBe(false); expect(result.current.authorizationStatus).toBe(0);
    expect(result.current.items[0].record_key).toBe("support:0");
  });
  it.each(["network", "server"])("retains previous records on %s errors but hides unsafe exception details", async failure => {
    let fail = false;
    network(() => { if (!fail) return; if (failure === "network") throw new Error("PRIVATE_NETWORK_DATA"); return json({ detail: "PRIVATE_SERVER_DATA" }, 500); });
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true)); const previous = result.current.items;
    fail = true; rerender({ ...defaults, revision: 1 });
    await waitFor(() => expect(result.current.error).not.toBe(""));
    expect(result.current.items).toEqual(previous); expect(result.current.authorizationStatus).toBe(0);
    expect(result.current.error).not.toContain("PRIVATE");
    fail = false; act(() => result.current.load()); await waitFor(() => expect(result.current.error).toBe(""));
  });
  it("retries precisely the failed applied cursor without clearing prior items", async () => {
    let fail = true;
    const calls = network(url => fail && url.searchParams.has("cursor") ? json({ error: { message: "Invalid filter" } }, 422) : undefined);
    const { result } = renderHook(() => usePage(defaults));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load()); await waitFor(() => expect(result.current.error).toBe("Ошибка 422. Проверьте фильтры."));
    expect(result.current.items).toHaveLength(2);
    fail = false; act(() => result.current.load()); await waitFor(() => expect(result.current.items).toHaveLength(4));
    expect(calls[1].url.href).toBe(calls[2].url.href);
  });
});
