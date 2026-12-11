import { useMemo, useState, type Dispatch, type FormEvent, type KeyboardEvent, type SetStateAction } from "react";
import "./AdminCategories.css";

export type Category = { category_id: string; name: string; parent_id: string | null; is_active: boolean };
export type CategoryRequest = <T>(path: string, signal: AbortSignal, method?: string, body?: unknown) => Promise<T>;
type Props = {
  categories: Category[];
  setCategories: Dispatch<SetStateAction<Category[]>>;
  pending: boolean;
  request: CategoryRequest;
  mutate: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  onNotice: (message: string) => void;
  onStale: (message: string) => void;
};
type Draft = { id: string; name: string; parent: string; active: boolean };

const byName = (a: Category, b: Category) => a.name.localeCompare(b.name, "ru");
const statusOf = (cause: unknown) => cause instanceof Error && "status" in cause ? Number(cause.status) : 0;
const themeWord = (count: number) => count % 10 === 1 && count % 100 !== 11 ? "тема" : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? "темы" : "тем";

function Chevron({ open }: { open: boolean }) {
  return <svg className={`ac-chevron${open ? " is-open" : ""}`} viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
function FolderIcon({ open }: { open: boolean }) {
  return <svg className="ac-icon" viewBox="0 0 16 16" aria-hidden="true">{open ? <path d="M1.5 4.5v8h11l2-5.5h-11l-2 5.5M1.5 4.5V3h4l1.5 1.5h5V7" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /> : <path d="M1.5 3h4L7 4.5h7.5v8h-13z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />}</svg>;
}
function ThemeIcon() {
  return <svg className="ac-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.5 8h5M5.5 10.5h5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;
}

export default function AdminCategories({ categories, setCategories, pending, request, mutate, onNotice, onStale }: Props) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [creating, setCreating] = useState<{ parent: string } | null>(null);
  const [newName, setNewName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const ids = useMemo(() => new Set(categories.map(item => item.category_id)), [categories]);
  const roots = useMemo(() => categories.filter(item => !item.parent_id || !ids.has(item.parent_id)).sort(byName), [categories, ids]);
  const children = useMemo(() => {
    const map = new Map<string, Category[]>();
    for (const item of categories) if (item.parent_id && ids.has(item.parent_id)) map.set(item.parent_id, [...(map.get(item.parent_id) || []), item]);
    for (const list of map.values()) list.sort(byName);
    return map;
  }, [categories, ids]);
  const needle = query.trim().toLowerCase();
  const matches = (item: Category) => item.name.toLowerCase().includes(needle);
  const tree = roots.map(root => {
    const themes = children.get(root.category_id) || [];
    const visibleThemes = !needle || matches(root) ? themes : themes.filter(matches);
    return { root, themes, visibleThemes, shown: !needle || matches(root) || visibleThemes.length > 0 };
  }).filter(node => node.shown);
  const isOpen = (id: string) => Boolean(needle) || expanded.has(id);
  const order = tree.flatMap(node => [node.root.category_id, ...(isOpen(node.root.category_id) ? node.visibleThemes.map(item => item.category_id) : [])]);
  const selected = categories.find(item => item.category_id === selectedId) || null;
  const parentOf = (item: Category | null) => item?.parent_id ? categories.find(candidate => candidate.category_id === item.parent_id) || null : null;
  const folder = selected ? parentOf(selected) || (selected.parent_id ? null : selected) : null;
  const activeRoots = roots.filter(item => item.is_active && !item.parent_id);
  const themeTotal = categories.filter(item => item.parent_id).length;
  const values: Draft | null = selected ? draft?.id === selected.category_id ? draft : { id: selected.category_id, name: selected.name, parent: selected.parent_id || "", active: selected.is_active } : null;
  const dirty = Boolean(selected && values && (values.name !== selected.name || values.parent !== (selected.parent_id || "") || values.active !== selected.is_active));

  function replace(updated: Category) {
    setCategories(items => items.map(item => item.category_id === updated.category_id ? updated : item));
  }
  function expand(id: string, open = true) {
    setExpanded(previous => { const next = new Set(previous); if (open) next.add(id); else next.delete(id); return next; });
  }
  function select(id: string) {
    if (id === selectedId) return;
    setSelectedId(id); setDraft(null); setCreating(null); setConfirmDelete(null); setRenaming(null);
  }
  function startCreate(parent: string) {
    setCreating({ parent }); setConfirmDelete(null); setRenaming(null);
    if (parent) expand(parent);
  }
  function focusItem(id: string | undefined) {
    if (!id) return;
    document.querySelector<HTMLElement>(`.ac-tree [data-category-id="${id}"]`)?.focus();
  }
  function onItemKey(event: KeyboardEvent<HTMLButtonElement>, item: Category, hasThemes: boolean) {
    const index = order.indexOf(item.category_id);
    if (event.key === "ArrowDown") { event.preventDefault(); focusItem(order[index + 1]); }
    else if (event.key === "ArrowUp") { event.preventDefault(); focusItem(order[index - 1]); }
    else if (event.key === "Home") { event.preventDefault(); focusItem(order[0]); }
    else if (event.key === "End") { event.preventDefault(); focusItem(order.at(-1)); }
    else if (event.key === "ArrowRight" && hasThemes && !isOpen(item.category_id)) { event.preventDefault(); expand(item.category_id); }
    else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (item.parent_id && ids.has(item.parent_id)) focusItem(item.parent_id);
      else if (!needle) expand(item.category_id, false);
    }
    else if (event.key === "F2" && item.is_active && !pending) { event.preventDefault(); select(item.category_id); setRenaming({ id: item.category_id, name: item.name }); }
  }

  function create(event: FormEvent) {
    event.preventDefault();
    if (!creating) return;
    const parent = creating.parent;
    void mutate(async signal => {
      const category = await request<Category>("/admin/categories", signal, "POST", { name: newName, parent_id: parent || null });
      if (signal.aborted) return;
      setCategories(items => [...items.filter(item => item.category_id !== category.category_id), category]);
      setNewName(""); setCreating(null); setSelectedId(category.category_id); setDraft(null);
      if (category.parent_id) expand(category.parent_id);
    });
  }
  function rename(event: FormEvent) {
    event.preventDefault();
    if (!renaming) return;
    const target = categories.find(item => item.category_id === renaming.id);
    if (!target) { setRenaming(null); return; }
    if (renaming.name === target.name) { setRenaming(null); return; }
    const name = renaming.name;
    void mutate(async signal => {
      const updated = await request<Category>(`/admin/categories/${target.category_id}`, signal, "PUT", { name, parent_id: target.parent_id });
      if (signal.aborted) return;
      replace(updated); setRenaming(null); setDraft(null);
    });
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!selected || !values || !dirty) return;
    const target = selected; const next = values;
    const changed = next.name !== target.name || next.parent !== (target.parent_id || "");
    const toggled = next.active !== target.is_active;
    void mutate(async signal => {
      let current = target;
      if (changed) {
        current = await request<Category>(`/admin/categories/${target.category_id}`, signal, "PUT", { name: next.name, parent_id: next.parent || null });
        if (signal.aborted) return;
        replace(current);
        if (current.parent_id) expand(current.parent_id);
      }
      if (toggled) {
        await request(`/admin/categories/${target.category_id}/${next.active ? "activate" : "deactivate"}`, signal, "POST");
        if (signal.aborted) return;
        current = { ...current, is_active: next.active };
        replace(current);
      }
      setDraft(null);
    });
  }
  function remove() {
    if (!selected) return;
    const id = selected.category_id;
    void mutate(async signal => {
      const result = await request<{ deleted: boolean; deactivated: boolean }>(`/admin/categories/${id}`, signal, "DELETE");
      if (signal.aborted) return;
      setConfirmDelete(null); setDraft(null); setRenaming(null);
      if (result.deleted) {
        setCategories(items => items.filter(item => item.category_id !== id && item.parent_id !== id));
        setSelectedId(null);
        onNotice("Категория удалена");
      } else {
        setCategories(items => items.map(item => item.category_id === id || item.parent_id === id ? { ...item, is_active: false } : item));
        onNotice("Категория используется в обращениях — она отключена и скрыта из выбора");
      }
      try {
        const canonical = await request<{ categories: Category[] }>("/admin/categories", signal);
        if (!signal.aborted) setCategories(canonical.categories);
      } catch (cause) {
        if ([401, 403].includes(statusOf(cause))) throw cause;
        if (!signal.aborted) onStale("Изменение сохранено, но справочник не обновлён. Повторите загрузку.");
      }
    });
  }

  const row = (item: Category, depth: number, themes: Category[] = []) => {
    const root = depth === 0 && !item.parent_id;
    const open = root && isOpen(item.category_id);
    const isSelected = item.category_id === selectedId;
    const tabbable = isSelected || !selected && item.category_id === order[0];
    return <div className={`ac-row${isSelected ? " is-selected" : ""}${item.is_active ? "" : " is-inactive"}`} style={{ paddingLeft: 6 + depth * 20 }}>
      {root && themes.length > 0 ? <button type="button" className="ac-toggle" tabIndex={-1} aria-label={`${open ? "Свернуть" : "Развернуть"} «${item.name}»`} disabled={Boolean(needle)} onClick={() => expand(item.category_id, !open)}><Chevron open={open} /></button> : <span className="ac-toggle" aria-hidden="true" />}
      {root ? <FolderIcon open={open} /> : <ThemeIcon />}
      {renaming?.id === item.category_id ? <form className="ac-rename" onSubmit={rename}>
        <input autoFocus required maxLength={255} aria-label={`Новое название «${item.name}»`} value={renaming.name} disabled={pending} onChange={event => setRenaming({ id: item.category_id, name: event.target.value })} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setRenaming(null); focusItem(item.category_id); } }} />
      </form> : <button type="button" className="ac-name" data-category-id={item.category_id} tabIndex={tabbable ? 0 : -1} onClick={() => select(item.category_id)} onDoubleClick={() => { select(item.category_id); if (item.is_active && !pending) setRenaming({ id: item.category_id, name: item.name }); }} onKeyDown={event => onItemKey(event, item, themes.length > 0)}>
        <span className="ac-label">{item.name}</span>
        {root && <span className="ac-count" aria-label={`${themes.length} ${themeWord(themes.length)}`}>{themes.length}</span>}
        {!item.is_active && <span className="ac-badge">Отключена</span>}
      </button>}
    </div>;
  };

  const parentOptions = (self: Category | null, current: string) => [
    ...activeRoots.filter(item => item.category_id !== self?.category_id),
    ...roots.filter(item => item.category_id === current && !item.is_active),
  ];
  let editor;
  if (creating) {
    const theme = Boolean(creating.parent);
    editor = <form className="ac-editor-body" onSubmit={create} aria-label={theme ? "Новая тема" : "Новая категория"}>
      <h3>{theme ? "Новая тема" : "Новая категория"}</h3>
      <label>{theme ? "Название темы" : "Название категории"}<input autoFocus required maxLength={255} placeholder={theme ? "Название темы" : "Название категории"} value={newName} disabled={pending} onChange={event => setNewName(event.target.value)} /></label>
      <label>Родительская категория<select value={creating.parent} disabled={pending} onChange={event => setCreating({ parent: event.target.value })}><option value="">Верхний уровень (категория)</option>{activeRoots.map(item => <option key={item.category_id} value={item.category_id}>{item.name}</option>)}</select></label>
      <div className="ac-actions"><button type="submit" className="ac-primary" disabled={pending}>Создать</button><button type="button" disabled={pending} onClick={() => setCreating(null)}>Отмена</button></div>
    </form>;
  } else if (selected && values) {
    const parent = parentOf(selected);
    const hasThemes = (children.get(selected.category_id) || []).length > 0;
    const locked = !selected.is_active;
    editor = <form className="ac-editor-body" onSubmit={save} aria-label={`Свойства «${selected.name}»`}>
      <div className="ac-editor-head">
        {selected.parent_id ? <ThemeIcon /> : <FolderIcon open={false} />}
        <div><h3>{selected.name}</h3><small>{parent ? `Тема в категории «${parent.name}»` : `Категория · ${hasThemes ? `${(children.get(selected.category_id) || []).length} ${themeWord((children.get(selected.category_id) || []).length)}` : "без тем"}`}</small></div>
        {!selected.is_active && <span className="ac-badge">Отключена</span>}
      </div>
      <label>Название<input required maxLength={255} value={values.name} disabled={pending || locked} onChange={event => setDraft({ ...values, name: event.target.value })} /></label>
      <label>Переместить в…<select value={values.parent} disabled={pending || locked || hasThemes} onChange={event => setDraft({ ...values, parent: event.target.value })}><option value="">Верхний уровень (категория)</option>{parentOptions(selected, values.parent).map(item => <option key={item.category_id} value={item.category_id}>{item.is_active ? item.name : `${item.name} (отключена)`}</option>)}</select></label>
      {hasThemes && <p className="ac-hint">Категорию с темами нельзя сделать темой другой категории.</p>}
      {locked && <p className="ac-hint">Отключённую запись нельзя изменить. Включите её, чтобы редактировать.</p>}
      <label className="ac-switch"><input type="checkbox" checked={values.active} disabled={pending} onChange={event => setDraft({ ...values, active: event.target.checked })} /><span>Активна — доступна для выбора при решении обращений</span></label>
      <div className="ac-actions">
        <button type="submit" className="ac-primary" disabled={pending || !dirty}>Сохранить</button>
        <button type="button" disabled={pending || !dirty} onClick={() => setDraft(null)}>Отмена</button>
        <span className="ac-spacer" />
        <button type="button" className="ac-danger-text" disabled={pending} onClick={() => setConfirmDelete(selected.category_id)}>Удалить</button>
      </div>
      {confirmDelete === selected.category_id && <div className="ac-confirm" role="group" aria-label="Подтверждение удаления">
        <p>Удалить «{selected.name}»{selected.parent_id ? "" : " вместе с её темами"}? Если категория уже используется в обращениях, она будет отключена, чтобы сохранить историю.</p>
        <div className="ac-actions"><button type="button" className="ac-danger" disabled={pending} onClick={remove}>Да, удалить</button><button type="button" disabled={pending} onClick={() => setConfirmDelete(null)}>Отмена</button></div>
      </div>}
    </form>;
  } else {
    editor = <div className="ac-empty"><b>Выберите категорию или тему</b><span>Свойства и действия появятся здесь.</span></div>;
  }

  return <div className="ac">
    <div className="ac-toolbar">
      <button type="button" className="ac-primary" disabled={pending} onClick={() => startCreate("")}>Новая категория</button>
      <button type="button" disabled={pending || !folder || !folder.is_active} title={folder ? `Добавить тему в «${folder.name}»` : "Выберите категорию"} onClick={() => folder && startCreate(folder.category_id)}>Добавить тему</button>
      <button type="button" disabled={pending || !selected || !selected.is_active} onClick={() => selected && setRenaming({ id: selected.category_id, name: selected.name })}>Переименовать</button>
      <span className="ac-spacer" />
      <span className="ac-summary">{roots.length} кат. · {themeTotal} {themeWord(themeTotal)}</span>
    </div>
    <div className="ac-layout">
      <div className="ac-explorer">
        <label className="ac-search"><span>Поиск по категориям и темам</span><input type="search" placeholder="Поиск…" value={query} onChange={event => setQuery(event.target.value)} /></label>
        {tree.length ? <ul className="ac-tree" role="tree" aria-label="Категории и темы">
          {tree.map(({ root, themes, visibleThemes }) => <li key={root.category_id} role="treeitem" aria-level={1} aria-selected={root.category_id === selectedId} aria-expanded={!root.parent_id && themes.length ? isOpen(root.category_id) : undefined}>
            {row(root, 0, themes)}
            {!root.parent_id && isOpen(root.category_id) && visibleThemes.length > 0 && <ul role="group">{visibleThemes.map(theme => <li key={theme.category_id} role="treeitem" aria-level={2} aria-selected={theme.category_id === selectedId}>{row(theme, 1)}</li>)}</ul>}
          </li>)}
        </ul> : <p className="ac-tree-empty">{needle ? "Ничего не найдено" : "Категорий пока нет. Создайте первую."}</p>}
      </div>
      <section className="ac-editor" aria-label="Редактор категории">{editor}</section>
    </div>
  </div>;
}
