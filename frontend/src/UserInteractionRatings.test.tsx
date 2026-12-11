import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UserInteractionRatings, { InteractionResolveDialog } from "./UserInteractionRatings";
import UserDetailsDialog from "./UserDetailsDialog";
import { interactionPayload, normalizeInteractionComment, validateInteractionResolve, type InteractionRatingsPage } from "./user-interaction-model";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const categories = [{ category_id: "category", name: "Категория", parent_id: null, is_active: true }];
const empty: InteractionRatingsPage = { user_id: "user", average_score: null, ratings_count: 0, items: [], limit: 20, offset: 0, has_more: false };
const entry = { ticket_id: "12345678-1234-4321-8765-123456789abc", score: 1, comment: "Полный\nкомментарий", author_id: "author-id", author_name: "Анна Автор", created_at: "2026-11-30T10:00:00Z" };
const page: InteractionRatingsPage = { ...empty, average_score: 3.75, ratings_count: 21, items: [entry], has_more: true };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function openResolve() {
  const onResolved = vi.fn();
  const onClose = vi.fn();
  const view = render(<InteractionResolveDialog ticketId="ticket" token="token" categories={categories} isCurrent={() => true} onResolved={onResolved} onClose={onClose} />);
  fireEvent.change(screen.getByLabelText("Категория обращения"), { target: { value: "category" } });
  return { ...view, onResolved, onClose, submit: screen.getByRole<HTMLButtonElement>("button", { name: "Закрыть" }) };
}
function resolveNetwork() {
  const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => json(String(input).endsWith("/resolve") ? {
    ticket_id: "ticket", status: "RESOLVED", interaction_rating: init?.body ? JSON.parse(String(init.body)).interaction_rating ?? null : null, already_resolved: false,
  } : {}));
  vi.stubGlobal("fetch", network);
  return network;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("optional atomic interaction rating", () => {
  it("submits the selected active theme with the rating in one POST and shows the full UUID", async () => {
    const network = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => json({ ticket_id: entry.ticket_id, status: "RESOLVED", interaction_rating: JSON.parse(String(init?.body)).interaction_rating, already_resolved: false }));
    vi.stubGlobal("fetch", network);
    const onResolved = vi.fn();
    const category = "aaaaaaaa-1234-4321-8765-123456789abc";
    const theme = "bbbbbbbb-1234-4321-8765-123456789abc";
    render(<InteractionResolveDialog ticketId={entry.ticket_id} token="token" categories={[{ category_id: category, name: "Категория", parent_id: null, is_active: true }, { category_id: theme, name: "Тема", parent_id: category, is_active: true }]} isCurrent={() => true} onClose={vi.fn()} onResolved={onResolved} />);
    expect(screen.getByText(entry.ticket_id)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Категория обращения"), { target: { value: category } });
    fireEvent.change(screen.getByLabelText("Тема обращения"), { target: { value: theme } });
    fireEvent.click(screen.getByRole("radio", { name: "5" }));
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
    expect(network).toHaveBeenCalledOnce();
    expect(network.mock.calls[0][0]).toBe(`/api/v1/operator/tickets/${entry.ticket_id}/resolve`);
    expect(network.mock.calls[0][1]?.method).toBe("POST");
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({ category_id: theme, interaction_rating: { score: 5, comment: null } });
  });
  it.each([null, 1, 2, 3, 4, 5])("accepts score %s without any comment and never submits another endpoint", async score => {
    const network = resolveNetwork();
    const { submit, onResolved } = openResolve();
    expect(screen.getAllByRole<HTMLInputElement>("radio").every(input => !input.checked)).toBe(true);
    expect(screen.queryByRole("textbox")).toBeNull();
    if (score !== null) fireEvent.click(screen.getByRole("radio", { name: String(score) }));
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    expect(network.mock.calls.map(([url]) => url)).toEqual(["/api/v1/operator/tickets/ticket/resolve"]);
    expect(network.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    const init = network.mock.calls[0][1]!;
    expect(init.method).toBe("POST");
    expect(init.body ? JSON.parse(String(init.body)) : null).toEqual({ category_id: "category", ...(score === null ? {} : { interaction_rating: { score, comment: null } }) });
    expect(init.headers).toMatchObject({ Authorization: "Bearer token" });
  });

  it.each<[string, string | null]>([
    ["\u0085Комментарий\u0085", "Комментарий"],
    ["\u001cКомментарий\u001c", "Комментарий"],
    ["\u001dКомментарий\u001d", "Комментарий"],
    ["\u001eКомментарий\u001e", "Комментарий"],
    ["\u001fКомментарий\u001f", "Комментарий"],
    ["\u001c\u001d\u001e\u001f\u0085", null],
    ["\ufeffКомментарий\ufeff", "\ufeffКомментарий\ufeff"],
    [" \u0085\ufeff \u001f", "\ufeff"],
    ["\u001fТекст\u0085 \u001cвнутри\ufeff\u0085", "Текст\u0085 \u001cвнутри\ufeff"],
    ["\u0085\u0008\u180e\u200b文字\u2060\ufeff\u001f", "\u0008\u180e\u200b文字\u2060\ufeff"],
  ])("matches Python-canonical comments for %j without echoing the submitted payload", async (comment, canonical) => {
    const network = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async input => json(String(input).endsWith("/resolve") ? {
      ticket_id: "ticket", status: "RESOLVED", interaction_rating: { score: 1, comment: canonical }, already_resolved: true,
    } : {}));
    vi.stubGlobal("fetch", network);
    const { submit, onResolved } = openResolve();
    fireEvent.click(screen.getByRole("radio", { name: "1" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: comment } });
    fireEvent.click(submit);
    await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({ category_id: "category", interaction_rating: { score: 1, comment: canonical } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(() => validateInteractionResolve({ ticket_id: "ticket", status: "RESOLVED", interaction_rating: { score: 1, comment: canonical }, already_resolved: false }, "ticket", { score: 1, comment })).not.toThrow();
  });

  it("strips the complete Python whitespace set only at the edges and rejects changed nonwhitespace", () => {
    const whitespace = "\t\n\v\f\r\u001c\u001d\u001e\u001f \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
    expect(normalizeInteractionComment(whitespace)).toBeNull();
    expect(normalizeInteractionComment(null)).toBeNull();
    expect(normalizeInteractionComment(`${whitespace}A${whitespace}B${whitespace}`)).toBe(`A${whitespace}B`);
    const result = { ticket_id: "ticket", status: "RESOLVED", already_resolved: true, interaction_rating: { score: 1, comment: "Текст" } };
    expect(() => validateInteractionResolve(result, "ticket", { score: 1, comment: "\ufeffТекст" })).toThrow();
    expect(() => validateInteractionResolve({ ...result, interaction_rating: { score: 1, comment: 123 } }, "ticket", { score: 1, comment: null })).toThrow();
    expect(() => validateInteractionResolve({ ...result, interaction_rating: { score: 1, comment: "\u0085Текст\u001f" } }, "ticket", { score: 1, comment: "Текст" })).not.toThrow();
  });

  it("clears score AND comment, hides the comment field, then resolves with category only", async () => {
    const network = resolveNetwork();
    const { submit, onResolved } = openResolve();
    fireEvent.click(screen.getByRole("radio", { name: "1" }));
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(input.maxLength).toBe(10000);
    expect(input.required).toBe(false);
    fireEvent.change(input, { target: { value: "Не отправлять" } });
    fireEvent.click(screen.getByRole("button", { name: "Убрать оценку" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByRole<HTMLInputElement>("radio").every(radio => !radio.checked)).toBe(true);
    fireEvent.click(submit);
    await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({ category_id: "category" });
    expect(interactionPayload(null, "Не отправлять")).toEqual({});
  });

  it.each(["network", "invalid", "conflict"])("keeps score, comment and category on %s failure and replays only the frozen resolve", async failure => {
    let attempt = 0;
    const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/resolve")) return json({});
      if (++attempt === 1) {
        if (failure === "network") throw new Error("Сеть недоступна");
        return failure === "invalid" ? json({ ticket_id: "wrong" }) : json({ detail: "Конфликт" }, 409);
      }
      return json({ ticket_id: "ticket", status: "RESOLVED", interaction_rating: JSON.parse(String(init?.body)).interaction_rating, already_resolved: true });
    });
    vi.stubGlobal("fetch", network);
    const { submit, onResolved } = openResolve();
    fireEvent.click(screen.getByRole("radio", { name: "1" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  Сохранить комментарий  " } });
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(onResolved).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "1" }).checked).toBe(true);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("  Сохранить комментарий  ");
    expect(screen.getByLabelText<HTMLSelectElement>("Категория обращения").value).toBe("category");
    expect(screen.getByLabelText<HTMLSelectElement>("Категория обращения").disabled).toBe(true);
    fireEvent.click(submit);
    await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
    expect(network.mock.calls).toHaveLength(2);
    expect(network.mock.calls.every(([url, init]) => String(url).endsWith("/resolve") && init?.method === "POST")).toBe(true);
    expect(network.mock.calls[0][1]?.body).toBe(network.mock.calls[1][1]?.body);
    expect(JSON.parse(String(network.mock.calls[1][1]?.body))).toEqual({ category_id: "category", interaction_rating: { score: 1, comment: "Сохранить комментарий" } });
  });

  it("retries a failed atomic completion with the same category and no partial request", async () => {
    const network = resolveNetwork();
    network.mockRejectedValueOnce(new Error("Категория не сохранена"));
    const { submit, onResolved } = openResolve();
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(network).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
    expect(network.mock.calls[0][1]?.body).toBe(network.mock.calls[1][1]?.body);
  });

  it("ignores completion after cancel/unmount while resolve is pending; a fresh dialog has no score", async () => {
    const pending = deferred<Response>();
    const network = resolveNetwork();
    network.mockReturnValueOnce(pending.promise);
    const view = openResolve();
    fireEvent.click(screen.getByRole("radio", { name: "5" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Старое" } });
    fireEvent.click(view.submit);
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(view.onClose).toHaveBeenCalledOnce();
    view.unmount();
    openResolve();
    await act(async () => pending.resolve(json({})));
    expect(network).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByRole<HTMLInputElement>("radio").every(radio => !radio.checked)).toBe(true);
  });

  it("guards a changed auth/selection while resolve is pending", async () => {
    const pending = deferred<Response>();
    let current = true;
    const onResolved = vi.fn();
    const network = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/resolve") ? pending.promise : json({}));
    vi.stubGlobal("fetch", network);
    render(<InteractionResolveDialog ticketId="ticket" token="captured-token" categories={categories} isCurrent={() => current} onResolved={onResolved} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Категория обращения"), { target: { value: "category" } });
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(network).toHaveBeenCalledTimes(1));
    current = false;
    await act(async () => pending.resolve(json({ ticket_id: "ticket", status: "RESOLVED", interaction_rating: null, already_resolved: false })));
    expect(network).toHaveBeenCalledTimes(1);
    expect(onResolved).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("validates strict scores and requires a matching atomic response", () => {
    for (const score of [0, 6, 1.5, NaN]) expect(() => interactionPayload(score, "")).toThrow();
    expect(() => interactionPayload(1, "x".repeat(10001))).toThrow();
    expect(() => validateInteractionResolve({ ticket_id: "ticket", status: "RESOLVED", already_resolved: false, interaction_rating: null }, "ticket", { score: 1, comment: null })).toThrow();
  });
});

describe("interaction history", () => {
  it("renders a plain compact detail row using the backend average across more than one page", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ...page, average_score: 4.25, ratings_count: 81, items: Array.from({ length: 20 }, (_, index) => ({ ...entry, ticket_id: `ticket-${index}`, score: 1 })) })));
    const { container } = render(<UserInteractionRatings token="token" userId="user" compact />);
    await screen.findByText("4,25 / 5");
    expect(screen.getByLabelText("Оценок: 81").textContent).toBe("(81)");
    expect(screen.getByText("Средняя оценка пользователя").tagName).toBe("SPAN");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(container.querySelector(".uir-summary, .uir-entry, section, .uir-link")).toBeNull();
    expect(container.querySelector(".uir-inline > .uir-value strong")?.textContent).toBe("4,25 / 5");
    expect(screen.queryByText("1 / 5")).toBeNull();
  });
  it("shows inline average, full UUID, author and full comment without dialogue navigation, with independent pages", async () => {
    const network = vi.fn(async (input: RequestInfo | URL) => json(String(input).endsWith("offset=20") ? { ...page, offset: 20, has_more: false, items: [{ ...entry, ticket_id: "ticket-2", comment: null, author_name: null }] } : page));
    vi.stubGlobal("fetch", network);
    const copy = vi.fn();
    render(<UserInteractionRatings token="token" userId="user" onCopyTicket={copy} />);
    await screen.findByText("Анна Автор");
    expect(screen.getByText("3,75 / 5")).toBeTruthy();
    expect(screen.getByText("Оценок: 21")).toBeTruthy();
    expect(screen.getByText("Полный комментарий").textContent).toBe(entry.comment);
    expect(screen.getByText(entry.ticket_id)).toBeTruthy();
    expect(document.querySelector(".uir-entry")?.textContent).toContain("Оценка 1/5");
    expect(document.querySelector(".uir-entry .uir-score--low")).toBeTruthy();
    expect(document.querySelector(".uir-entry time")).toBeNull();
    expect(screen.queryByRole("button", { name: /Открыть|История|Обращение #/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: `Копировать ID обращения ${entry.ticket_id}` }));
    expect(copy).toHaveBeenCalledWith(entry.ticket_id);
    expect(network).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    await screen.findByText("author-id");
    expect(screen.queryByText("Анна Автор")).toBeNull();
    expect(screen.getByText("Без пояснения")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Далее" }).disabled).toBe(true);
    expect(network.mock.calls[1][0]).toBe("/api/v1/operator/users/user/interaction-ratings?limit=20&offset=20");
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await screen.findByText("Анна Автор");
  });

  it("shows each review's own score and tints only low scores", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ ...page, has_more: false, items: [1, 3, 4, 5].map(score => ({ ...entry, ticket_id: `ticket-${score}`, score })) })));
    render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByText("ticket-4");
    const scores = [...document.querySelectorAll(".uir-entry .uir-score")];
    expect(scores.map(item => item.textContent)).toEqual(["Оценка 1/5", "Оценка 3/5", "Оценка 4/5", "Оценка 5/5"]);
    expect(scores.map(item => item.classList.contains("uir-score--low"))).toEqual([true, true, false, false]);
    expect(screen.getByText("3,75 / 5")).toBeTruthy();
  });

  it("filters bad scores by paging through the server until enough are found and continues with Показать ещё", async () => {
    const items = Array.from({ length: 70 }, (_, index) => ({ ...entry, ticket_id: `ticket-${index}`, score: index % 7 === 0 ? 2 : 5 }));
    const network = vi.fn(async (input: RequestInfo | URL) => {
      const offset = Number(new URL(String(input), "http://localhost").searchParams.get("offset"));
      return json({ ...page, ratings_count: 70, average_score: 4.4, offset, items: items.slice(offset, offset + 20), has_more: offset + 20 < 70 });
    });
    vi.stubGlobal("fetch", network);
    render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByText("ticket-0");
    expect(screen.getByRole("button", { name: "Все" }).getAttribute("aria-pressed")).toBe("true");
    network.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Плохие (1–3)" }));
    expect(screen.getByRole("button", { name: "Плохие (1–3)" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(network.mock.calls.map(([url]) => String(url).split("offset=")[1])).toEqual(["0", "20", "40", "60"]);
    expect([...document.querySelectorAll(".uir-entry")].map(item => item.querySelector(".ticket-id-value")?.textContent)).toEqual(["ticket-0", "ticket-7", "ticket-14", "ticket-21", "ticket-28", "ticket-35", "ticket-42", "ticket-49", "ticket-56", "ticket-63"]);
    expect(screen.getByText("4,4 / 5")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Показать ещё" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Страницы оценок" })).toBeNull();
    expect(screen.queryByText(/Плохих оценок: /)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Все" }));
    await screen.findByText("ticket-1");
  });

  it("stops after a bounded scan, never claims an unknown total and continues on demand", async () => {
    const network = vi.fn(async (input: RequestInfo | URL) => {
      const offset = Number(new URL(String(input), "http://localhost").searchParams.get("offset"));
      return json({ ...page, ratings_count: 500, average_score: 4.9, offset, items: Array.from({ length: 20 }, (_, index) => ({ ...entry, ticket_id: `t-${offset + index}`, score: offset === 220 && index === 0 ? 1 : 5 })), has_more: offset + 20 < 500 });
    });
    vi.stubGlobal("fetch", network);
    render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByText("t-0");
    network.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Плохие (1–3)" }));
    const more = await screen.findByRole("button", { name: "Показать ещё" });
    expect(network).toHaveBeenCalledTimes(10);
    expect(screen.getByText("Просмотрено оценок: 200 из 500")).toBeTruthy();
    expect(screen.queryByText("Плохих оценок нет")).toBeNull();
    fireEvent.click(more);
    await screen.findByText("t-220");
    expect(network.mock.calls[10][0]).toBe("/api/v1/operator/users/user/interaction-ratings?limit=20&offset=200");
  });

  it("shows the bad-score empty state and recovers from a failed scan page", async () => {
    let fail = true;
    const network = vi.fn(async (input: RequestInfo | URL) => {
      const offset = Number(new URL(String(input), "http://localhost").searchParams.get("offset"));
      if (offset === 20 && fail) { fail = false; return json({ detail: "Сбой" }, 500); }
      return json({ ...page, ratings_count: 30, offset, items: Array.from({ length: offset ? 10 : 20 }, (_, index) => ({ ...entry, ticket_id: `t-${offset + index}`, score: 4 })), has_more: offset === 0 });
    });
    vi.stubGlobal("fetch", network);
    render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByText("t-0");
    fireEvent.click(screen.getByRole("button", { name: "Плохие (1–3)" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Повторить оценки" }));
    await screen.findByText("Плохих оценок нет");
    expect(network.mock.calls.at(-1)?.[0]).toBe("/api/v1/operator/users/user/interaction-ratings?limit=20&offset=20");
  });

  it.each(["user", "token", "page", "refresh"])("ignores late responses after changing %s", async change => {
    const pending = deferred<Response>();
    const network = vi.fn().mockResolvedValueOnce(json(page)).mockReturnValueOnce(pending.promise).mockResolvedValue(json({ ...empty, user_id: change === "user" ? "other" : "user" }));
    vi.stubGlobal("fetch", network);
    const view = render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByText("Анна Автор");
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    if (change === "page") fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    else view.rerender(<UserInteractionRatings token={change === "token" ? "new" : "token"} userId={change === "user" ? "other" : "user"} refreshKey={change === "refresh" ? "1" : ""} />);
    await act(async () => pending.resolve(json({ ...page, offset: 20, items: [{ ...entry, author_name: "Старая сессия" }] })));
    expect(screen.queryByText("Старая сессия")).toBeNull();
    expect((network.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true);
  });

  it("does not fetch on unrelated rerenders or while inactive and refreshes on reopening and visibility", async () => {
    const network = vi.fn().mockImplementation(async () => json(empty));
    vi.stubGlobal("fetch", network);
    const view = render(<UserInteractionRatings token="token" userId="user" compact />);
    await screen.findByText("Пока нет оценок");
    view.rerender(<UserInteractionRatings token="token" userId="user" compact />);
    expect(network).toHaveBeenCalledTimes(1);
    view.rerender(<UserInteractionRatings token="token" userId="user" compact active={false} refreshKey="1" />);
    expect(network).toHaveBeenCalledTimes(1);
    view.rerender(<UserInteractionRatings token="token" userId="user" compact refreshKey="1" />);
    await screen.findByText("Пока нет оценок");
    expect(network).toHaveBeenCalledTimes(2);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    view.rerender(<UserInteractionRatings token="token" userId="user" compact refreshKey="2" />);
    expect(network).toHaveBeenCalledTimes(2);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText("Пока нет оценок");
    expect(network).toHaveBeenCalledTimes(3);
  });

  it("keeps compact errors distinct from empty ratings and retries with the same authenticated user", async () => {
    const network = vi.fn().mockResolvedValueOnce(json({ detail: "Нет доступа" }, 403)).mockResolvedValueOnce(json(empty));
    vi.stubGlobal("fetch", network);
    render(<UserInteractionRatings token="scoped-token" userId="user" compact />);
    expect(screen.getByRole("status").textContent).toBe("Загрузка…");
    await screen.findByRole("alert");
    expect(screen.queryByText("Пока нет оценок")).toBeNull();
    expect(screen.getByText("Средняя оценка пользователя").tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: "Оценка пользователя" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Оценка недоступна: Нет доступа. Повторить оценки" }));
    await screen.findByText("Пока нет оценок");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(network.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("/api/v1/operator/users/user/interaction-ratings?limit=20&offset=0"));
    expect(network.mock.calls.every(([, init]) => init.headers.Authorization === "Bearer scoped-token")).toBe(true);
  });

  it("shows failure rather than empty stats and retries", async () => {
    const network = vi.fn().mockResolvedValueOnce(json({ detail: "Нет доступа" }, 403)).mockResolvedValueOnce(json(empty));
    vi.stubGlobal("fetch", network);
    render(<UserInteractionRatings token="token" userId="user" />);
    await screen.findByRole("alert");
    expect(screen.queryByText("Пока нет оценок")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Повторить оценки" }));
    await screen.findByText("Пока нет оценок");
  });

  it.each(["unavailable", "error", "pending"])("opens the fourth tab directly with AD %s", async state => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => json(empty)));
    const load = state === "pending" ? vi.fn(() => new Promise<never>(() => {})) : state === "error" ? vi.fn().mockRejectedValue(new Error("AD недоступен")) : vi.fn().mockResolvedValue({ available: false });
    render(<UserDetailsDialog user={{ userId: "user", name: "Имя" }} token="token" load={load} initialTab="interaction" onClose={vi.fn()} />);
    await screen.findByText("Пока нет оценок");
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(screen.getByRole("tab", { name: "Отзывы" }).getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("tabpanel")).queryByText("Данные пользователя не получены.")).toBeNull();
  });

  it.each(["missing", "denied", "failed"])("copies the full ticket UUID using the HTTP fallback (%s), never loading a dialogue", async mode => {
    const network = vi.fn().mockImplementation(async () => json(page));
    vi.stubGlobal("fetch", network);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "denied" ? { writeText: vi.fn().mockRejectedValue(new Error("denied")) } : undefined });
    const exec = vi.fn(() => {
      expect(document.querySelector<HTMLTextAreaElement>(".udd-copy-buffer")?.value).toBe(entry.ticket_id);
      expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
      return mode !== "failed";
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    render(<UserDetailsDialog user={{ userId: "user", name: "Имя" }} token="token" load={vi.fn().mockResolvedValue({ available: false })} initialTab="interaction" onClose={vi.fn()} />);
    const button = await screen.findByRole("button", { name: `Копировать ID обращения ${entry.ticket_id}` });
    button.focus();
    fireEvent.click(button);
    await screen.findByText(mode === "failed" ? "Не удалось скопировать. Выделите текст и скопируйте вручную." : "Скопировано: ID обращения");
    expect(exec).toHaveBeenCalledWith("copy");
    expect(document.querySelector(".udd-copy-buffer")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Открыть|История|Обращение #/ })).toBeNull();
    expect(network.mock.calls.map(([url]) => url)).toEqual(["/api/v1/operator/users/user/interaction-ratings?limit=20&offset=0"]);
  });
});
