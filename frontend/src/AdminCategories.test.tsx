import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminPanel } from "./AdminPanel";

const props = { auth: { token: "auth" }, selfId: "self", role: "ADMIN" as const, onRoleChange: vi.fn() };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
type Category = { category_id: string; name: string; parent_id: string | null; is_active: boolean };
type Call = { url: URL; init: RequestInit };
const seed = (): Category[] => [
  { category_id: "access", name: "Доступ", parent_id: null, is_active: true },
  { category_id: "vpn", name: "VPN", parent_id: "access", is_active: true },
  { category_id: "password", name: "Сброс пароля", parent_id: "access", is_active: true },
  { category_id: "hardware", name: "Оборудование", parent_id: null, is_active: true },
  { category_id: "printer", name: "Принтер", parent_id: "hardware", is_active: false },
  { category_id: "legacy", name: "Архив", parent_id: null, is_active: false },
];

function server(override?: (call: Call, items: Category[]) => Response | undefined) {
  let items = seed();
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: new URL(String(input), "http://localhost"), init }; calls.push(call);
    const custom = override?.(call, items); if (custom) return custom;
    const path = call.url.pathname; const method = init.method || "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path.endsWith("/overview")) return json({ tickets: 1, active_operators: 1 });
    if (path.endsWith("/admin/categories") && method === "GET") return json({ categories: items });
    if (path.endsWith("/admin/categories") && method === "POST") { const created = { category_id: `new-${items.length}`, name: body.name, parent_id: body.parent_id, is_active: true }; items = [...items, created]; return json(created, 201); }
    const match = path.match(/\/admin\/categories\/([^/]+)(?:\/(activate|deactivate))?$/);
    if (match) {
      const [, id, action] = match;
      if (action) { items = items.map(item => item.category_id === id ? { ...item, is_active: action === "activate" } : item); return json({ is_active: action === "activate" }); }
      if (method === "PUT") { items = items.map(item => item.category_id === id ? { ...item, name: body.name, parent_id: body.parent_id } : item); return json(items.find(item => item.category_id === id)); }
      if (method === "DELETE") { items = items.filter(item => item.category_id !== id && item.parent_id !== id); return json({ deleted: true, deactivated: false }); }
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  vi.stubGlobal("WebSocket", vi.fn());
  return calls;
}
async function open() {
  render(<AdminPanel {...props} />);
  fireEvent.click(within(screen.getByRole("navigation", { name: "Разделы панели" })).getByRole("button", { name: "Категории" }));
  return screen.findByRole("tree", { name: "Категории и темы" });
}
const writes = (calls: Call[]) => calls.filter(call => call.init.method && call.init.method !== "GET").map(call => [call.init.method, call.url.pathname.replace("/api/v1", ""), call.init.body ? JSON.parse(String(call.init.body)) : null]);
const editor = () => screen.getByRole("region", { name: "Редактор категории" });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("admin categories tree", () => {
  it("renders folders with counts, collapsed themes and inactive badges", async () => {
    server(); const tree = await open();
    const folders = within(tree).getAllByRole("treeitem").filter(item => item.getAttribute("aria-level") === "1");
    expect(folders.map(item => item.querySelector(".ac-label")!.textContent)).toEqual(["Архив", "Доступ", "Оборудование"]);
    expect(within(tree).getByLabelText("2 темы")).toBeTruthy();
    expect(within(tree).queryByText("VPN")).toBeNull();
    fireEvent.click(within(tree).getByRole("button", { name: "Развернуть «Доступ»" }));
    expect(within(tree).getByText("VPN")).toBeTruthy();
    expect(folders[1].getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(tree).getByRole("button", { name: "Развернуть «Оборудование»" }));
    const printer = within(tree).getByText("Принтер").closest(".ac-row")!;
    expect(printer.classList.contains("is-inactive")).toBe(true);
    expect(within(printer as HTMLElement).getByText("Отключена")).toBeTruthy();
    fireEvent.click(within(tree).getByRole("button", { name: "Свернуть «Доступ»" }));
    expect(within(tree).queryByText("VPN")).toBeNull();
  });

  it("filters by search while keeping matching parents expanded", async () => {
    server(); const tree = await open();
    fireEvent.change(screen.getByLabelText("Поиск по категориям и темам"), { target: { value: "vpn" } });
    expect(within(tree).getByText("Доступ")).toBeTruthy();
    expect(within(tree).getByText("VPN")).toBeTruthy();
    expect(within(tree).queryByText("Сброс пароля")).toBeNull();
    expect(within(tree).queryByText("Оборудование")).toBeNull();
    fireEvent.change(screen.getByLabelText("Поиск по категориям и темам"), { target: { value: "оборуд" } });
    expect(within(tree).getByText("Принтер")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Поиск по категориям и темам"), { target: { value: "нет такого" } });
    expect(screen.getByText("Ничего не найдено")).toBeTruthy();
  });

  it("adds a theme in the selected folder context and selects it", async () => {
    const calls = server(); const tree = await open();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Добавить тему" }).disabled).toBe(true);
    fireEvent.click(within(tree).getByRole("button", { name: /^Доступ/ }));
    fireEvent.click(screen.getByRole("button", { name: "Добавить тему" }));
    expect(within(editor()).getByRole<HTMLSelectElement>("combobox").value).toBe("access");
    fireEvent.change(screen.getByLabelText("Название темы"), { target: { value: "Почта" } });
    fireEvent.click(within(editor()).getByRole("button", { name: "Создать" }));
    await within(tree).findByText("Почта");
    expect(writes(calls)).toEqual([["POST", "/admin/categories", { name: "Почта", parent_id: "access" }]]);
    expect(within(editor()).getByLabelText<HTMLInputElement>("Название").value).toBe("Почта");
    expect(within(tree).getByText("Почта").closest("[role=treeitem]")!.getAttribute("aria-selected")).toBe("true");
  });

  it("renames inline, moves via the parent select and toggles activity with save/cancel", async () => {
    const calls = server(); const tree = await open();
    fireEvent.click(within(tree).getByRole("button", { name: "Развернуть «Доступ»" }));
    fireEvent.doubleClick(within(tree).getByRole("button", { name: /^VPN/ }));
    const inline = within(tree).getByLabelText<HTMLInputElement>("Новое название «VPN»");
    fireEvent.change(inline, { target: { value: "VPN-доступ" } }); fireEvent.submit(inline);
    await within(tree).findByText("VPN-доступ");
    fireEvent.change(within(editor()).getByLabelText("Переместить в…"), { target: { value: "hardware" } });
    fireEvent.click(within(editor()).getByRole("button", { name: "Отмена" }));
    expect(within(editor()).getByLabelText<HTMLSelectElement>("Переместить в…").value).toBe("access");
    fireEvent.change(within(editor()).getByLabelText("Переместить в…"), { target: { value: "hardware" } });
    fireEvent.click(within(editor()).getByRole("checkbox"));
    fireEvent.click(within(editor()).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(within(editor()).getByRole<HTMLButtonElement>("button", { name: "Сохранить" }).disabled).toBe(true));
    expect(writes(calls)).toEqual([
      ["PUT", "/admin/categories/vpn", { name: "VPN-доступ", parent_id: "access" }],
      ["PUT", "/admin/categories/vpn", { name: "VPN-доступ", parent_id: "hardware" }],
      ["POST", "/admin/categories/vpn/deactivate", null],
    ]);
    expect(within(tree).getByLabelText("1 тема")).toBeTruthy();
    const moved = within(tree).getByText("VPN-доступ").closest(".ac-row")!;
    expect(moved.classList.contains("is-inactive")).toBe(true);
    expect(within(editor()).getByText("Тема в категории «Оборудование»")).toBeTruthy();
  });

  it("keeps the editor draft and shows the server error when saving fails", async () => {
    server(({ init }) => init.method === "PUT" ? json({ error: { message: "Название уже используется" } }, 409) : undefined);
    const tree = await open();
    fireEvent.click(within(tree).getByRole("button", { name: /^Оборудование/ }));
    expect(within(editor()).getByLabelText<HTMLSelectElement>("Переместить в…").disabled).toBe(true);
    fireEvent.change(within(editor()).getByLabelText("Название"), { target: { value: "Доступ" } });
    fireEvent.click(within(editor()).getByRole("button", { name: "Сохранить" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Название уже используется");
    expect(within(editor()).getByLabelText<HTMLInputElement>("Название").value).toBe("Доступ");
  });

  it("deletes after confirmation and refetches the canonical list", async () => {
    const calls = server(); const tree = await open();
    fireEvent.click(within(tree).getByRole("button", { name: /^Доступ/ }));
    fireEvent.click(within(editor()).getByRole("button", { name: "Удалить" }));
    const confirm = within(editor()).getByRole("group", { name: "Подтверждение удаления" });
    expect(confirm.textContent).toContain("вместе с её темами");
    fireEvent.click(within(confirm).getByRole("button", { name: "Отмена" }));
    expect(writes(calls)).toEqual([]);
    fireEvent.click(within(editor()).getByRole("button", { name: "Удалить" }));
    fireEvent.click(within(editor()).getByRole("button", { name: "Да, удалить" }));
    await screen.findByText("Категория удалена");
    expect(within(tree).queryByText("Доступ")).toBeNull();
    expect(calls.filter(call => call.url.pathname.endsWith("/admin/categories") && (call.init.method || "GET") === "GET")).toHaveLength(2);
    expect(screen.getByText("Выберите категорию или тему")).toBeTruthy();
  });

  it("supports keyboard navigation and F2 rename in the tree", async () => {
    server(); const tree = await open();
    const first = within(tree).getByRole("button", { name: /^Архив/ });
    expect(first.tabIndex).toBe(0);
    first.focus(); fireEvent.keyDown(first, { key: "ArrowDown" });
    const access = within(tree).getByRole("button", { name: /^Доступ/ });
    expect(document.activeElement).toBe(access);
    fireEvent.keyDown(access, { key: "ArrowRight" });
    expect(within(tree).getByText("VPN")).toBeTruthy();
    fireEvent.keyDown(access, { key: "F2" });
    expect(within(tree).getByLabelText<HTMLInputElement>("Новое название «Доступ»").value).toBe("Доступ");
    fireEvent.keyDown(within(tree).getByLabelText("Новое название «Доступ»"), { key: "Escape" });
    expect(within(tree).queryByLabelText("Новое название «Доступ»")).toBeNull();
  });
});
