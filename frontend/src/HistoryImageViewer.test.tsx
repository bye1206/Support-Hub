import { StrictMode, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HistoryConversation from "./HistoryConversation";
import TeamTicketViewer from "./TeamTicketViewer";
import NotificationCenter from "./NotificationCenter";
import { NotificationStore } from "./notification-model";

const attachment = { id: "image", mime_type: "image/png", file_name: "screen.png", size_bytes: 3 };
const props = { token: "token", ticketId: "ticket", conversationId: "conversation" };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const network = () => vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
  const path = new URL(String(input), "http://localhost").pathname;
  if (path.endsWith("/file")) return new Response("image", { headers: { "Content-Type": "image/png" } });
  if (path.endsWith("/notes")) return json({ notes: [] });
  if (path.endsWith("/messages")) return json({ messages: [{ message_id: "message", sequence_no: 1, author_type: "OPERATOR", author_name: "Operator", text: "Message", created_at: "2026-11-10T10:00:00Z", attachments: [attachment, { ...attachment, id: "second-image", file_name: "second.png" }] }], message_page: { has_more: false, before_sequence: null, limit: 100 } });
  return json({ ticket_id: "ticket", conversation_id: "conversation", user_id: "selected-user", user_name: "Selected profile", status: "OPEN", tags: [], created_at: "2026-11-10T10:00:00Z", updated_at: "2026-11-10T10:00:00Z" });
}));

async function open(name = "screen.png") {
  const opener = await screen.findByRole("button", { name: `Открыть ${name}` });
  opener.focus();
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog", { name });
  return { opener, dialog, close: within(dialog).getByRole("button", { name: "Закрыть изображение" }), download: within(dialog).getByRole("link", { name: "Скачать" }) };
}

function CaptureDialog({ children, keyboard, focus, hidden = false }: { children: ReactNode; keyboard: (event: KeyboardEvent) => void; focus: () => void; hidden?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const root = document.getElementById("root");
    root?.setAttribute("inert", "");
    document.body.style.overflow = "hidden";
    const onFocus = (event: FocusEvent) => {
      focus();
      if (!panel.current?.contains(event.target as Node)) panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
    document.addEventListener("keydown", keyboard, true);
    document.addEventListener("focusin", onFocus, true);
    return () => {
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("focusin", onFocus, true);
      document.body.style.overflow = previousOverflow;
      root?.removeAttribute("inert");
    };
  }, [keyboard, focus]);
  return createPortal(<div ref={panel} role="dialog" aria-label="Notifications" hidden={hidden}><button>Parent close</button>{children}<button>Parent last</button></div>, document.body);
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
  network();
});
afterEach(() => {
  cleanup();
  document.body.style.removeProperty("overflow");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shared history image focus scope", () => {
  it("cycles only close and download in both directions and restores the exact second opener in StrictMode", async () => {
    render(<StrictMode><HistoryConversation {...props} /></StrictMode>);
    const { opener, dialog, close, download } = await open("second.png");
    expect(document.activeElement).toBe(close);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(download.getAttribute("href")).toBe("blob:preview");
    expect(download.getAttribute("download")).toBe("second.png");
    expect(within(dialog).getByRole("img").tabIndex).toBe(-1);
    for (const shiftKey of [false, true]) {
      close.focus();
      for (const target of [download, close, download, close]) {
        expect(fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey })).toBe(false);
        expect(document.activeElement).toBe(target);
      }
    }
    fireEvent.keyDown(download, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
    expect(document.body.style.overflow).toBe("");
  });

  it("restores the opener after clicking noninteractive content leaves focus on body", async () => {
    render(<HistoryConversation {...props} />);
    const { opener, close } = await open();
    close.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    expect(document.activeElement?.tagName).toBe("A");
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("inerts sibling branches up to body, preserves original attributes and isolates newly inserted branches", async () => {
    const view = render(<StrictMode><section><button aria-hidden="false" data-testid="sibling">Sibling</button><div data-testid="existing" aria-hidden="true">Existing</div><HistoryConversation {...props} /></section></StrictMode>);
    const sibling = screen.getByTestId("sibling");
    const existing = screen.getByTestId("existing");
    existing.setAttribute("inert", "original");
    document.body.style.setProperty("overflow", "scroll", "important");
    const { dialog, close } = await open();
    expect(sibling.getAttribute("inert")).toBe("");
    expect(sibling.getAttribute("aria-hidden")).toBe("true");
    expect(dialog.closest("[inert]")).toBeNull();
    expect(document.body.hasAttribute("inert")).toBe(false);
    const added = document.createElement("button");
    added.textContent = "Added background";
    view.container.append(added);
    await waitFor(() => expect(added.hasAttribute("inert")).toBe(true));
    fireEvent.click(close);
    expect(sibling.hasAttribute("inert")).toBe(false);
    expect(sibling.getAttribute("aria-hidden")).toBe("false");
    expect(existing.getAttribute("inert")).toBe("original");
    expect(existing.getAttribute("aria-hidden")).toBe("true");
    expect(added.hasAttribute("inert")).toBe(false);
    expect(added.hasAttribute("aria-hidden")).toBe(false);
    expect(document.body.style.overflow).toBe("scroll");
    expect(document.body.style.getPropertyPriority("overflow")).toBe("important");
  });

  it("redirects programmatic background and focusable ancestor focus without document trap recursion", async () => {
    const keyboard = vi.fn();
    const focus = vi.fn();
    render(<><div id="root"><textarea aria-label="Working draft" defaultValue="Unsent text" /></div><CaptureDialog keyboard={keyboard} focus={focus}><HistoryConversation {...props} /></CaptureDialog></>);
    const parent = screen.getByRole("dialog", { name: "Notifications" });
    const parentClose = within(parent).getByRole("button", { name: "Parent close" });
    const messages = screen.getByLabelText("Сообщения истории");
    const { dialog, close, download } = await open();
    expect(parent.contains(dialog)).toBe(true);
    expect(document.getElementById("root")?.hasAttribute("inert")).toBe(true);
    for (const outside of [parentClose, messages, screen.getByLabelText("Working draft")]) {
      focus.mockClear();
      outside.focus();
      expect(document.activeElement).toBe(close);
      expect(focus).toHaveBeenCalledTimes(1);
    }
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(download);
    expect(keyboard).not.toHaveBeenCalled();
    fireEvent.keyDown(download, { key: "Escape" });
    expect(keyboard).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBe(parent);
    expect(document.body.style.overflow).toBe("hidden");
    expect(document.getElementById("root")?.hasAttribute("inert")).toBe(true);
    expect((screen.getByLabelText("Working draft") as HTMLTextAreaElement).value).toBe("Unsent text");
    fireEvent.keyDown(parentClose, { key: "Escape" });
    expect(keyboard).toHaveBeenCalledOnce();
  });

  it("coexists with the actual NotificationCenter root isolation and document capture keyboard scope", async () => {
    const store = new NotificationStore("token");
    store.state = { ...store.state, open: true, loaded: true, items: [{ id: "notification", seq: "1", kind: "ticket.assigned", ticket_id: props.ticketId, conversation_id: props.conversationId, user_id: "selected-user", actor_id: null, data: {}, created_at: "2026-11-10T10:00:00Z", read_at: "2026-11-10T10:00:00Z", resolved_at: null }] };
    const setOpen = vi.spyOn(store, "setOpen");
    const view = render(<><div id="root"><textarea aria-label="Working draft" defaultValue="Unsent text" /></div><NotificationCenter token="token" theme="dark" store={store} state={store.state} /></>);
    fireEvent.click(screen.getByRole("button", { name: /Вам назначено обращение/ }));
    const parent = screen.getByRole("dialog", { name: "Просмотр обращения" });
    const { dialog, opener, close, download } = await open();
    expect(parent.contains(dialog)).toBe(true);
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(download);
    fireEvent.keyDown(download, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(setOpen).not.toHaveBeenCalled();
    expect(document.getElementById("root")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
    expect(screen.getByRole("dialog", { name: "Просмотр обращения" })).toBe(parent);
    view.unmount();
    expect(document.body.style.overflow).toBe("");
  });

  it("preempts a mock outer React capture handler which excludes links and preserves its selection", async () => {
    const outer = vi.fn();
    render(<div role="dialog" aria-label="Distribution" onKeyDownCapture={event => {
      outer(event.key);
      if (event.key === "Tab") {
        event.preventDefault();
        event.currentTarget.querySelector<HTMLButtonElement>("button")?.focus();
      }
    }}><button aria-pressed="true">Selected profile</button><TeamTicketViewer {...props} /></div>);
    const parent = screen.getByRole("dialog", { name: "Distribution" });
    const selected = within(parent).getByRole("button", { name: "Selected profile" });
    const { opener, close, download } = await open();
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(download);
    fireEvent.keyDown(download, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(outer).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Distribution" })).toBe(parent);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("tab", { name: "Переписка" }).getAttribute("aria-selected")).toBe("true");
  });

  it("releases its scroll lock without releasing the parent's, then releases everything when the parent unmounts", async () => {
    document.body.style.overflow = "auto";
    const keyboard = vi.fn(), focus = vi.fn();
    const view = render(<CaptureDialog keyboard={keyboard} focus={focus}><HistoryConversation {...props} /></CaptureDialog>);
    const { close } = await open();
    fireEvent.click(close);
    expect(document.body.style.overflow).toBe("hidden");
    await open();
    view.unmount();
    await act(async () => {});
    expect(document.body.style.overflow).toBe("auto");
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("closes on inactivity without focusing a hidden opener or losing the working draft", async () => {
    const ui = (active: boolean) => <><textarea aria-label="Working draft" defaultValue="Unsent text" /><section hidden={!active}><HistoryConversation {...props} active={active} /></section></>;
    const view = render(ui(true));
    const { opener } = await open();
    const restore = vi.spyOn(opener, "focus");
    view.rerender(ui(false));
    const draft = screen.getByRole("textbox", { name: "Working draft" });
    draft.focus();
    await act(async () => {});
    expect(restore).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(draft);
    expect(document.querySelector(".hw-image-viewer")).toBeNull();
    expect((draft as HTMLTextAreaElement).value).toBe("Unsent text");
    view.rerender(ui(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(draft);
  });

  it.each(["hidden", "display", "visibility"])("closes when an ancestor becomes %s even without an active prop update", async mode => {
    render(<section data-testid="window"><HistoryConversation {...props} /></section>);
    const { opener } = await open();
    const restore = vi.spyOn(opener, "focus");
    const host = screen.getByTestId("window");
    if (mode === "hidden") host.hidden = true;
    else if (mode === "display") host.style.display = "none";
    else host.style.visibility = "hidden";
    await waitFor(() => expect(document.querySelector(".hw-image-viewer")).toBeNull());
    expect(restore).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe("");
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
  });

  it("does not restore a removed opener after navigation or intercept subsequent keys", async () => {
    const view = render(<HistoryConversation {...props} />);
    const { opener } = await open();
    const restore = vi.spyOn(opener, "focus");
    view.rerender(<button autoFocus>New ticket</button>);
    await act(async () => {});
    expect(opener.isConnected).toBe(false);
    expect(restore).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New ticket" }));
    expect(fireEvent.keyDown(document.activeElement!, { key: "Tab" })).toBe(true);
    expect(document.querySelectorAll("[inert]")).toHaveLength(0);
  });
});
