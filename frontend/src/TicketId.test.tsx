import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import TicketId from "./TicketId";
import { TicketRow } from "./TicketRow";
import { ago, statusName, type Ticket } from "./workspace-model";

const id = "abcdefab-1234-4321-8765-abcdefabcdef";
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("TicketId", () => {
  it("preserves the full canonical case and is noninteractive inside a button", () => {
    render(<button type="button">Обращение #<TicketId id={id} className="extra" /></button>);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: `Обращение #${id}` })).toBeTruthy();
    expect(screen.getByText(id).closest(".extra")).toBeTruthy();
  });
  it("keeps same-prefix queue tickets distinct with full accessible names", () => {
    const ticket = { ticket_id: id, user_id: "user", user_name: "Клиент", status: "OPEN", assignee_id: "operator", tags: [], updated_at: "2026-11-30T00:00:00Z" } as unknown as Ticket;
    const select = vi.fn();
    render(<><TicketRow ticket={ticket} selected={false} onSelect={select} /><TicketRow ticket={{ ...ticket, ticket_id: `${id.slice(0, -1)}0` }} selected={false} onSelect={select} /></>);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(id) }));
    expect(select).toHaveBeenCalledWith(id);
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });
  it("shows the person's FIO even when the ticket has tags (tags live in details only)", () => {
    const ticket = { ticket_id: id, user_id: "user", user_name: "Иван Петров", status: "OPEN", assignee_id: "operator", tags: ["VDI", "Почтовый сервис"], updated_at: "2026-11-30T00:00:00Z" } as unknown as Ticket;
    render(<TicketRow ticket={ticket} selected={false} onSelect={() => {}} />);
    expect(screen.getByText("Петров И.")).toBeTruthy();
    expect(screen.queryByText("VDI · Почтовый сервис")).toBeNull();
    expect(document.querySelector(".ticket-preview-tags")).toBeNull();
  });
  it.each(["OPEN", "PENDING_USER", "AI_PROCESSING", "RESOLVED", "CLOSED", "NEW"] as const)("keeps updated time beside %s in bottom metadata without changing selection or unread count", status => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T10:20:00Z"));
    const ticket: Ticket = { ticket_id: id, conversation_id: "conversation", user_id: "user", user_name: "Клиент", status, priority: "HIGH", assignee_id: status === "NEW" ? null : "operator", category_id: null, tags: [], created_at: "2026-11-01T10:00:00Z", updated_at: "2026-12-01T10:15:00Z", unread_from_user: 12 };
    const select = vi.fn();
    const view = render(<TicketRow ticket={ticket} selected={false} onSelect={select} />);
    const row = screen.getByRole("button", { name: new RegExp(id) });
    const time = screen.getByText("5 мин назад");
    const statusText = screen.getByText(status === "NEW" ? "Не назначен" : statusName[status]);
    const metadata = row.querySelector(".ticket-meta")!;
    expect(row.lastElementChild).toBe(metadata);
    expect(time.closest(".ticket-meta")).toBe(metadata);
    expect(time.previousElementSibling).toBe(statusText.parentElement);
    expect(time.closest(".ticket-status-time")).toBe(statusText.closest(".ticket-status-time"));
    expect(row.querySelector(".ticket-topline")?.textContent).toBe(`#${id}`);
    expect(row.querySelectorAll(".ticket-time")).toHaveLength(1);
    expect(row.textContent).not.toContain(ago(ticket.created_at));
    expect(screen.getByTitle("Новых сообщений от пользователя").textContent).toBe("12");
    fireEvent.click(time);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(id);
    view.rerender(<TicketRow ticket={ticket} selected onSelect={select} />);
    expect(screen.getByRole("button")).toBe(row);
    expect(row.classList.contains("active")).toBe(true);
    expect(row.classList.contains("unassigned")).toBe(status === "NEW");
    expect(select).toHaveBeenCalledTimes(1);
    view.rerender(<TicketRow ticket={{ ...ticket, unread_from_user: 0 }} selected onSelect={select} />);
    expect(screen.queryByTitle("Новых сообщений от пользователя")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
  it("copies the exact UUID through the Clipboard API", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<TicketId id={id} copy />);
    fireEvent.click(screen.getByRole("button", { name: `Копировать ID обращения ${id}` }));
    await screen.findByText("ID скопирован");
    expect(writeText).toHaveBeenCalledWith(id);
  });
  it.each(["missing", "denied", "failed"])("supports HTTP fallback (%s), cleans up and restores focus", async mode => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "denied" ? { writeText: vi.fn().mockRejectedValue(new Error("denied")) } : undefined });
    const exec = vi.fn(() => {
      expect(document.querySelector<HTMLTextAreaElement>(".ticket-id-copy-buffer")?.value).toBe(id);
      return mode !== "failed";
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    render(<TicketId id={id} copy />);
    const button = screen.getByRole("button");
    button.focus();
    fireEvent.click(button);
    await screen.findByText(mode === "failed" ? "Не удалось скопировать. Выделите ID вручную." : "ID скопирован");
    expect(exec).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});
