import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { wikiLinks } from './knowledge-base-model';
import type { KbArticle } from './knowledge-base-model';

type Edge = { from: string; to: string };
type Point = { x: number; y: number };
type Node = Point & { article: KbArticle; vx: number; vy: number; degree: number };
type Props = { articles: KbArticle[]; active: string | null; onOpen: (id: string) => void; onConnect: (from: string, to: string) => void; onRemove: (from: string, to: string) => void; disabled?: boolean };

const nodeRadius = (degree: number) => 8 + Math.min(degree, 6);

export default function KnowledgeBaseGraph({ articles, active, onOpen, onConnect, onRemove, disabled = false }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const nodesRef = useRef<Node[]>([]);
  const drawRef = useRef(() => undefined as void);
  const frame = useRef(0);
  const gesture = useRef<{ pointer: number; start: Point; last: Point; node?: string; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  const [selected, setSelected] = useState<string | null>(active);
  const [selectedEdge, setSelectedEdge] = useState<Edge | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [source, setSource] = useState<string | null>(null);
  const [layout, setLayout] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const helpId = useId();
  const descriptionId = useId();
  const arrowId = useId().replace(/:/g, '');
  const edges = useMemo(() => articles.flatMap(article => {
    const targets = new Set<string>();
    wikiLinks(article.body).forEach(title => {
      const target = articles.find(item => item.title.toLocaleLowerCase() === title.toLocaleLowerCase());
      if (target && target.article_id !== article.article_id) targets.add(target.article_id);
    });
    (article.links ?? []).forEach(id => { if (id !== article.article_id && articles.some(item => item.article_id === id)) targets.add(id); });
    return [...targets].map(to => ({ from: article.article_id, to }));
  }), [articles]);
  const title = (id: string | null) => articles.find(article => article.article_id === id)?.title ?? '';
  const edge = selectedEdge && edges.find(item => item.from === selectedEdge.from && item.to === selectedEdge.to);
  const zoom = (factor: number) => setView(current => {
    const scale = Math.max(0.25, Math.min(4, current.scale * factor));
    return { scale, x: 450 - (450 - current.x) * scale / current.scale, y: 260 - (260 - current.y) * scale / current.scale };
  });
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => { event.preventDefault(); zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15); };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const previous = new Map(nodesRef.current.map(node => [node.article.article_id, node]));
    const nodes = articles.map((article, index) => ({ article, x: previous.get(article.article_id)?.x ?? 450 + Math.cos(index * 2.4) * 120, y: previous.get(article.article_id)?.y ?? 260 + Math.sin(index * 2.4) * 120, vx: 0, vy: 0, degree: 0 }));
    nodesRef.current = nodes;
    const byId = new Map(nodes.map(node => [node.article.article_id, node]));
    const links = edges.map(item => ({ a: byId.get(item.from)!, b: byId.get(item.to)! }));
    links.forEach(({ a, b }) => { a.degree++; b.degree++; });
    const groups = element.querySelectorAll<SVGGElement>('[data-node]');
    const lines = element.querySelectorAll<SVGGElement>('[data-edge]');
    let alpha = 1;
    const step = () => {
      nodes.forEach(a => {
        nodes.forEach(b => {
          if (a === b) return;
          const dx = a.x - b.x; const dy = a.y - b.y;
          const force = 2600 / (dx * dx + dy * dy + 0.1) * alpha * 0.02;
          a.vx += dx * force; a.vy += dy * force;
        });
        a.vx += (450 - a.x) * 0.004 * alpha;
        a.vy += (260 - a.y) * 0.004 * alpha;
      });
      links.forEach(({ a, b }) => {
        const dx = b.x - a.x; const dy = b.y - a.y;
        const distance = Math.hypot(dx, dy) || 1;
        const force = (distance - 110) * 0.02 * alpha;
        a.vx += dx / distance * force; a.vy += dy / distance * force;
        b.vx -= dx / distance * force; b.vy -= dy / distance * force;
      });
      nodes.forEach(node => {
        node.vx *= 0.8; node.vy *= 0.8;
        node.x = Math.max(45, Math.min(855, node.x + node.vx));
        node.y = Math.max(25, Math.min(485, node.y + node.vy));
      });
      alpha *= 0.985;
    };
    const draw = () => {
      nodes.forEach((node, index) => {
        groups[index]?.setAttribute('transform', `translate(${node.x},${node.y})`);
        const radius = nodeRadius(node.degree);
        groups[index]?.querySelector('.kbw-graph-dot')?.setAttribute('r', String(radius));
        groups[index]?.querySelector('.kbw-graph-ring')?.setAttribute('r', String(radius + 5));
        groups[index]?.querySelector('.kbw-graph-node-hit')?.setAttribute('r', String(radius + 8));
        groups[index]?.querySelector('text')?.setAttribute('y', String(radius + 23));
      });
      links.forEach(({ a, b }, index) => {
        const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const inset = Math.min(distance / 2, nodeRadius(b.degree) + 7);
        const reciprocal = edges.some(item => item.from === b.article.article_id && item.to === a.article.article_id);
        const offset = reciprocal ? 4 : 0;
        const ox = -(b.y - a.y) / distance * offset; const oy = (b.x - a.x) / distance * offset;
        lines[index]?.querySelectorAll('line').forEach(line => {
          line.setAttribute('x1', String(a.x + ox)); line.setAttribute('y1', String(a.y + oy));
          line.setAttribute('x2', String(b.x - (b.x - a.x) / distance * inset + ox)); line.setAttribute('y2', String(b.y - (b.y - a.y) / distance * inset + oy));
        });
      });
    };
    drawRef.current = draw;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      for (let index = 0; index < 310; index++) step();
      draw();
    } else {
      const animate = () => { step(); draw(); if (alpha > 0.01) frame.current = requestAnimationFrame(animate); };
      draw(); frame.current = requestAnimationFrame(animate);
    }
    return () => cancelAnimationFrame(frame.current);
  }, [articles, edges, layout]);
  const point = (event: ReactPointerEvent<SVGSVGElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(rect.width / 900, rect.height / 520) || 1;
    return { x: (event.clientX - rect.left - (rect.width - 900 * scale) / 2) / scale, y: (event.clientY - rect.top - (rect.height - 520 * scale) / 2) / scale };
  };
  const moveNode = (id: string, dx: number, dy: number) => {
    cancelAnimationFrame(frame.current);
    const node = nodesRef.current.find(item => item.article.article_id === id);
    if (node) { node.x += dx; node.y += dy; drawRef.current(); }
  };
  const pick = (id: string) => {
    if (disabled || suppressClick.current) return;
    setSelected(id); setSelectedEdge(null);
    if (!connecting) return;
    if (!source) setSource(id);
    else if (source !== id) { onConnect(source, id); setSource(null); setConnecting(false); }
  };
  const reset = () => { setView({ x: 0, y: 0, scale: 1 }); nodesRef.current = []; setLayout(value => value + 1); };
  return <div className="kbw-graph-panel">
    <div className="kbw-graph-tools" role="group" aria-label="Управление графом">
      <div className="kbw-graph-actions" role="group" aria-label="Заметки и связи">
        <button className="kbw-button" aria-pressed={connecting} disabled={disabled} onClick={() => { setConnecting(value => !value); setSource(null); setSelectedEdge(null); }}>Соединить заметки</button>
        <button className="kbw-button" disabled={disabled || !selected || connecting} onClick={() => selected && onOpen(selected)}>Открыть выбранную</button>
        <button className="kbw-button" disabled={disabled || !edge || connecting} onClick={() => edge && onRemove(edge.from, edge.to)}>Удалить выбранную связь</button>
      </div>
      <div className="kbw-graph-navigation" role="group" aria-label="Масштаб и положение">
        <div className="kbw-graph-zoom">
          <button className="kbw-button" aria-label="Уменьшить граф" onClick={() => zoom(1 / 1.2)}>−</button>
          <output aria-label="Масштаб графа">{Math.round(view.scale * 100)}%</output>
          <button className="kbw-button" aria-label="Увеличить граф" onClick={() => zoom(1.2)}>+</button>
        </div>
        <button className="kbw-button" onClick={reset}>Сбросить вид</button>
        <button type="button" className="kbw-button" aria-expanded={helpOpen} aria-controls={helpId} onClick={() => setHelpOpen(value => !value)}>Подсказка</button>
      </div>
    </div>
    <div className="kbw-graph-summary">
      <span className={connecting ? 'kbw-graph-status is-connecting' : 'kbw-graph-status'} role="status">{connecting ? source ? `Источник: ${title(source)}. Выберите цель.` : 'Выберите исходную заметку, затем цель.' : edge ? `Связь: ${title(edge.from)} → ${title(edge.to)}` : selected ? `Выбрана: ${title(selected)}` : 'Выберите заметку или направленную связь.'}</span>
      <span className="kbw-graph-counts">Заметки: {articles.length} · Связи: {edges.length}</span>
    </div>
    <div className="kbw-graph-canvas"><svg ref={svg} className="kbw-graph" viewBox="0 0 900 520" fill="none" aria-label="Граф связей заметок" aria-describedby={descriptionId} tabIndex={0}
      onPointerDown={event => {
        if (event.button !== 0) return;
        const target = event.target as Element;
        if (target.closest('[data-edge]')) return;
        const node = target.closest('[data-node]')?.getAttribute('data-node') ?? undefined;
        suppressClick.current = false;
        const start = point(event);
        gesture.current = { pointer: event.pointerId, start, last: start, node, moved: false };
        if (node) { cancelAnimationFrame(frame.current); setSelected(node); setSelectedEdge(null); }
        else event.currentTarget.focus({ preventScroll: true });
      }}
      onPointerMove={event => {
        const current = gesture.current;
        if (!current || current.pointer !== event.pointerId) return;
        const next = point(event);
        if (!current.moved && Math.hypot(next.x - current.start.x, next.y - current.start.y) < 4) return;
        current.moved = true; suppressClick.current = true;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const dx = next.x - current.last.x; const dy = next.y - current.last.y;
        if (current.node) moveNode(current.node, dx / view.scale, dy / view.scale);
        else setView(value => ({ ...value, x: value.x + dx, y: value.y + dy }));
        current.last = next;
      }}
      onPointerUp={event => { if (gesture.current?.pointer === event.pointerId) { gesture.current = null; if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); } }}
      onPointerCancel={() => { gesture.current = null; suppressClick.current = false; }}
      onKeyDown={event => {
        if (event.key === 'Escape' && connecting) { event.preventDefault(); event.stopPropagation(); setConnecting(false); setSource(null); return; }
        if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.2); }
        else if (event.key === '-') { event.preventDefault(); zoom(1 / 1.2); }
        else if (event.key === '0') { event.preventDefault(); reset(); }
        else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault(); setView(value => ({ ...value, x: value.x + (event.key === 'ArrowLeft' ? -30 : event.key === 'ArrowRight' ? 30 : 0), y: value.y + (event.key === 'ArrowUp' ? -30 : event.key === 'ArrowDown' ? 30 : 0) }));
        }
      }}>
      <defs>
        <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#8a94a4" /></marker>
        <marker id={`${arrowId}-selected`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#e2001a" /></marker>
      </defs>
      <g data-viewport transform={`translate(${view.x},${view.y}) scale(${view.scale})`}>
        {edges.map(item => <g key={`${item.from}-${item.to}`} data-edge={`${item.from}-${item.to}`} className={edge === item ? 'kbw-graph-edge is-selected' : 'kbw-graph-edge'} role="button" tabIndex={0} aria-label={`Связь ${title(item.from)} → ${title(item.to)}`} aria-pressed={edge === item} onClick={() => { setSelectedEdge(item); setSelected(null); }} onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); setSelectedEdge(item); setSelected(null); }
          if (event.key === 'Delete' && !disabled && !connecting) { event.preventDefault(); event.stopPropagation(); onRemove(item.from, item.to); }
        }}><line markerEnd={`url(#${edge === item ? `${arrowId}-selected` : arrowId})`} /><line className="kbw-graph-hit" /></g>)}
        {articles.map(article => <g key={article.article_id} data-node={article.article_id} className={`${article.article_id === active ? 'kbw-graph-active' : ''} ${article.article_id === selected ? 'kbw-graph-selected' : ''} ${article.article_id === source ? 'kbw-graph-source' : ''}`} role="button" tabIndex={0} aria-label={`Заметка ${article.title}`} aria-pressed={article.article_id === selected} onClick={() => pick(article.article_id)} onDoubleClick={() => { if (!connecting && !disabled && !suppressClick.current) onOpen(article.article_id); }} onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); suppressClick.current = false; if (connecting || event.key === ' ') pick(article.article_id); else if (!disabled) onOpen(article.article_id); }
          if (event.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault(); event.stopPropagation(); moveNode(article.article_id, event.key === 'ArrowLeft' ? -10 : event.key === 'ArrowRight' ? 10 : 0, event.key === 'ArrowUp' ? -10 : event.key === 'ArrowDown' ? 10 : 0);
          }
        }}><circle className="kbw-graph-dot" r="8" /><circle className="kbw-graph-ring" r="13" aria-hidden="true" /><circle className="kbw-graph-node-hit" r="16" aria-hidden="true" /><text y="31" textAnchor="middle">{article.title}</text></g>)}
      </g>
    </svg></div>
    <span id={descriptionId} hidden>Выберите заметку или связь. Управление — в «Подсказке».</span>
    <p id={helpId} className="kbw-hint" hidden={!helpOpen}>Клик / пробел — выбор; двойной клик / Enter — открыть. Перетащите узел или фон; колесо / + / − — масштаб; стрелки — сдвиг; Shift + стрелки на узле — перемещение; 0 — сброс. Delete на связи — запрос удаления; Esc — отменить соединение. Положение узлов не сохраняется. Связи — сохранённые связи и вики-ссылки в тексте заметок; соединение не меняет текст.</p>
    {!articles.length && <p className="kbw-hint">Создайте заметки и добавьте [[ссылки]], чтобы увидеть граф.</p>}
  </div>;
}
