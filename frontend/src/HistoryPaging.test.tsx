import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHistoryPaging } from "./HistoryPaging";

type Page = { items: number[]; has_more: boolean; next_cursor: string | null };
const decode = (data: unknown) => data as Page;
const identity = (item: number) => String(item);
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const page = (start: number): Page => ({ items: [start, start + 1], has_more: true, next_cursor: `cursor-${start + 2}` });
function deferred() { let resolve!: (response: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; }
const defaults = { token: "auth", path: "/history/tickets?user_id=one&limit=50", active: true, revision: 0 };
function usePage(props: typeof defaults) { return useHistoryPaging(props.token, props.path, props.active, decode, identity, 2, props.revision); }
function network(intercept?: (url: URL, signal?: AbortSignal | null) => Promise<Response> | Response | undefined) {
  const calls: { url: URL; signal?: AbortSignal | null }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url, signal: init?.signal });
    return intercept?.(url, init?.signal) ?? json(page(Number((url.searchParams.get("cursor") || "cursor-0").slice(7))));
  }));
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("bounded cursor windows", () => {
  it("keeps one data window and refetches every previous range from its cursor", async () => {
    const calls = network();
    const { result } = renderHook(() => usePage(defaults));
    await waitFor(() => expect(result.current.items).toEqual([0, 1]));
    for (let windowIndex = 0; windowIndex < 3; windowIndex++) {
      act(() => result.current.load());
      await waitFor(() => expect(result.current.capped).toBe(true));
      expect(result.current.items).toEqual(Array.from({ length: 4 }, (_, index) => windowIndex * 4 + index));
      const count = calls.length;
      act(() => result.current.load());
      expect(calls).toHaveLength(count);
      if (windowIndex < 2) {
        act(() => result.current.changeWindow("next"));
        await waitFor(() => expect(result.current.items).toEqual([windowIndex * 4 + 4, windowIndex * 4 + 5]));
        expect(calls).toHaveLength(count + 1);
      }
    }
    expect(result.current.windowIndex).toBe(2);
    act(() => result.current.changeWindow("previous"));
    await waitFor(() => expect(result.current.items).toEqual([4, 5]));
    expect(result.current.windowIndex).toBe(1);
    act(() => result.current.changeWindow("previous"));
    await waitFor(() => expect(result.current.items).toEqual([0, 1]));
    expect(result.current.windowIndex).toBe(0);
    const count = calls.length;
    act(() => result.current.changeWindow("previous"));
    expect(calls).toHaveLength(count);
    act(() => result.current.load());
    await waitFor(() => expect(result.current.capped).toBe(true));
    act(() => result.current.changeWindow("next"));
    await waitFor(() => expect(result.current.items).toEqual([4, 5]));
    expect(calls.map(call => call.url.searchParams.get("cursor"))).toEqual([null, "cursor-2", "cursor-4", "cursor-6", "cursor-8", "cursor-10", "cursor-4", null, "cursor-2", "cursor-4"]);
  });

  it("retries a failed continuation once per attempt and pauses/resumes its cursor when hidden", async () => {
    let fail = true;
    let hold = true;
    const pending = deferred();
    const calls = network(url => url.searchParams.get("cursor") === "cursor-4" ? fail ? json({ error: { message: "Continuation failed" } }, 503) : hold ? pending.promise : json(page(4)) : undefined);
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load());
    await waitFor(() => expect(result.current.capped).toBe(true));
    act(() => result.current.changeWindow("next"));
    await waitFor(() => expect(result.current.error).toBe("Continuation failed"));
    expect(result.current.windowIndex).toBe(1);
    fail = false;
    act(() => { result.current.load(); result.current.load(); result.current.changeWindow("next"); });
    expect(calls.filter(call => call.url.searchParams.get("cursor") === "cursor-4")).toHaveLength(2);
    rerender({ ...defaults, active: false });
    expect(calls.at(-1)!.signal?.aborted).toBe(true);
    const count = calls.length;
    act(() => { result.current.load(); result.current.changeWindow("previous"); result.current.changeWindow("next"); });
    expect(calls).toHaveLength(count);
    expect(result.current.windowIndex).toBe(1);
    hold = false;
    rerender(defaults);
    await waitFor(() => expect(result.current.items).toEqual([4, 5]));
    await act(async () => pending.resolve(json({ ...page(4), items: [999] })));
    expect(result.current.items).toEqual([4, 5]);
    expect(calls.filter(call => call.url.searchParams.get("cursor") === "cursor-4")).toHaveLength(3);
  });

  it.each(["path", "token", "revision", "previous"] as const)("ignores a pending continuation after changing %s", async change => {
    const pending = deferred();
    const calls = network(url => url.searchParams.get("cursor") === "cursor-4" ? pending.promise : undefined);
    const { result, rerender } = renderHook(usePage, { initialProps: defaults });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => result.current.load());
    await waitFor(() => expect(result.current.capped).toBe(true));
    act(() => result.current.changeWindow("next"));
    const old = calls.at(-1)!;
    if (change === "previous") act(() => result.current.changeWindow("previous"));
    else rerender({ ...defaults, [change]: change === "path" ? "/history/tickets?text=new&limit=50" : change === "token" ? "new-auth" : 1 });
    expect(old.signal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.items).toEqual([0, 1]));
    await act(async () => pending.resolve(json({ ...page(4), items: [999] })));
    expect(result.current.items).toEqual([0, 1]);
    expect(result.current.windowIndex).toBe(0);
    expect(result.current.cursor).toBe("cursor-2");
    expect(calls.at(-1)!.url.searchParams.has("cursor")).toBe(false);
  });
});
