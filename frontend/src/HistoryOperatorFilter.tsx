import { useEffect, useId, useState } from "react";
import { type HistoryOperator, type HistoryOperators } from "./history-api";
import { useHistoryPaging } from "./HistoryPaging";
import { HistoryReadStatus } from "./HistoryDetails";

const decode = (raw: unknown) => { const data = raw as HistoryOperators; return { items: data.operators, has_more: data.has_more, next_cursor: data.next_cursor }; };
const identity = (item: HistoryOperator) => item.operator_id;
const label = (item: HistoryOperator) => `${item.display_name || item.email}${item.display_name ? ` · ${item.email}` : ""}${item.is_self ? " · Вы" : ""}${item.is_active ? "" : " · Неактивен"}`;

export default function HistoryOperatorFilter({ token, active, value, onChange, uuidOnly = false }: { token: string; active: boolean; value: string; onChange: (value: string) => void; uuidOnly?: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [selectedLabel, setSelectedLabel] = useState("");
  const [index, setIndex] = useState(0);
  useEffect(() => { const timer = window.setTimeout(() => setQuery(search.trim()), 250); return () => window.clearTimeout(timer); }, [search]);
  useEffect(() => { if (!active) setOpen(false); }, [active]);
  const page = useHistoryPaging(token, open ? `/history/operators?limit=100&q=${encodeURIComponent(query)}` : null, active && open, decode, identity, 5);
  const options = [{ value: "", label: "Все операторы" }, ...(uuidOnly ? [] : [{ value: "me", label: "Только мои" }, { value: "unassigned", label: "Без назначения" }]), ...page.items.map(item => ({ value: item.operator_id, label: label(item) }))];
  const chosen = options.find(option => option.value === value)?.label || (selectedLabel.startsWith(`${value}:`) ? selectedLabel.slice(value.length + 1) : value);
  function choose(option: { value: string; label: string }) { onChange(option.value); setSelectedLabel(`${option.value}:${option.label}`); setOpen(false); setSearch(""); }
  return <div className="hw-operator" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false); }}>
    <label htmlFor={id}>Оператор</label>
    <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={`${id}-options`} aria-activedescendant={open ? `${id}-option-${index}` : undefined} value={open ? search : chosen} placeholder="Найти оператора" disabled={!active}
      onFocus={() => { setOpen(true); setIndex(0); }} onClick={() => setOpen(true)} onChange={event => { setSearch(event.target.value); setIndex(0); setOpen(true); }}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); setIndex(previous => Math.max(0, Math.min(options.length - 1, previous + (event.key === "ArrowDown" ? 1 : -1)))); }
        if (event.key === "Enter" && open) { event.preventDefault(); if (options[index]) choose(options[index]); }
      }} />
    {open && <div className="hw-operator-popup">
      <div id={`${id}-options`} role="listbox" aria-label="Операторы истории">{options.map((option, optionIndex) => <button type="button" role="option" id={`${id}-option-${optionIndex}`} aria-selected={option.value === value} key={option.value} onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>{option.label}</button>)}</div>
      <HistoryReadStatus loading={page.loading} error={page.error} retry={page.load} />
      {page.more && !page.capped && <button type="button" disabled={page.loading} onClick={page.load}>Загрузить ещё операторов</button>}
      {page.capped && <p>Уточните имя или почту оператора.</p>}
    </div>}
  </div>;
}
