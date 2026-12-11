import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import KnowledgeBaseGraph from './KnowledgeBaseGraph';
import type { KbArticle } from './knowledge-base-model';

const articles: KbArticle[] = Array.from({ length: 8 }, (_, index) => ({ article_id: String(index), title: `Заметка ${index}`, body: index === 0 ? '[[Заметка 1]] [[Заметка 2]] [[Заметка 3]] [[Заметка 4]] [[Заметка 5]] [[Заметка 6]]' : '', folder_id: null, is_active: true, created_at: '', updated_at: '', created_by: null, updated_by: null, attachments: [] }));
const node = (index: number) => screen.getByRole('button', { name: `Заметка Заметка ${index}` });
const graph = () => screen.getByLabelText('Граф связей заметок');
const pointer = (element: Element, type: string, x: number, y: number) => {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  fireEvent(element, event);
};
function setup(disabled = false) {
  const callbacks = { onOpen: vi.fn(), onConnect: vi.fn(), onRemove: vi.fn() };
  const result = render(<div className="kbw"><KnowledgeBaseGraph articles={articles} active="0" disabled={disabled} {...callbacks} /></div>);
  return { ...result, ...callbacks };
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('knowledge graph presentation and controls', () => {
  it('collapses help by default and preserves layout, zoom, selection and connection source when toggled', () => {
    const { container, onConnect, onRemove } = setup();
    const help = screen.getByRole('button', { name: 'Подсказка' });
    const instructions = document.getElementById(help.getAttribute('aria-controls')!)!;
    expect(help.getAttribute('aria-expanded')).toBe('false');
    expect(instructions.hidden).toBe(true);
    const description = document.getElementById(graph().getAttribute('aria-describedby')!)!;
    expect(description).not.toBe(instructions);
    expect(description.textContent).toBe('Выберите заметку или связь. Управление — в «Подсказке».');
    fireEvent.keyDown(node(7), { key: 'ArrowRight', shiftKey: true });
    fireEvent.click(node(7));
    fireEvent.keyDown(graph(), { key: '+' });
    fireEvent.keyDown(graph(), { key: 'ArrowLeft' });
    const svg = graph();
    const position = node(7).getAttribute('transform');
    const viewport = container.querySelector('[data-viewport]')!.getAttribute('transform');
    for (const expanded of [true, false]) {
      fireEvent.click(help);
      expect(help.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(instructions.hidden).toBe(!expanded);
      expect(graph()).toBe(svg);
      expect(node(7).getAttribute('transform')).toBe(position);
      expect(container.querySelector('[data-viewport]')!.getAttribute('transform')).toBe(viewport);
      expect(node(7).getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByLabelText('Масштаб графа').textContent).toBe('120%');
      expect(screen.getByText('Выбрана: Заметка 7').getAttribute('role')).toBe('status');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Соединить заметки' }));
    fireEvent.click(node(7));
    fireEvent.click(help);
    expect(node(7).classList.contains('kbw-graph-source')).toBe(true);
    fireEvent.click(node(1));
    expect(onConnect).toHaveBeenCalledWith('7', '1');
    const edge = screen.getByRole('button', { name: 'Связь Заметка 0 → Заметка 1' });
    fireEvent.click(edge);
    fireEvent.click(help);
    expect(edge.getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(edge, { key: 'Delete' });
    expect(onRemove).toHaveBeenCalledWith('0', '1');
  });

  it('sizes dots from 8 to 14 with separate rings, larger hit targets and label clearance', () => {
    setup();
    for (let index = 0; index < articles.length; index++) {
      const radius = Number(node(index).querySelector('.kbw-graph-dot')?.getAttribute('r'));
      expect(radius).toBeGreaterThanOrEqual(8);
      expect(radius).toBeLessThanOrEqual(14);
      expect(Number(node(index).querySelector('.kbw-graph-ring')?.getAttribute('r'))).toBe(radius + 5);
      expect(Number(node(index).querySelector('.kbw-graph-node-hit')?.getAttribute('r'))).toBe(radius + 8);
      expect(Number(node(index).querySelector('text')?.getAttribute('y'))).toBe(radius + 23);
    }
    expect(node(0).querySelector('.kbw-graph-dot')?.getAttribute('r')).toBe('14');
    expect(node(7).querySelector('.kbw-graph-dot')?.getAttribute('r')).toBe('8');
    expect(graph().getAttribute('fill')).toBe('none');
    expect(screen.getByText('Заметки: 8 · Связи: 6')).toBeTruthy();
  });

  it('keeps arrows outside enlarged target dots and changes the selected marker', () => {
    setup();
    const edge = screen.getByRole('button', { name: 'Связь Заметка 0 → Заметка 1' });
    const line = edge.querySelector('line')!;
    const target = node(1).getAttribute('transform')!.match(/translate\(([^,]+),([^)]+)\)/)!;
    const distance = Math.hypot(Number(target[1]) - Number(line.getAttribute('x2')), Number(target[2]) - Number(line.getAttribute('y2')));
    expect(distance).toBeCloseTo(16);
    const marker = line.getAttribute('marker-end');
    fireEvent.click(edge);
    expect(edge.getAttribute('aria-pressed')).toBe('true');
    expect(line.getAttribute('marker-end')).not.toBe(marker);
    expect(line.getAttribute('marker-end')).toContain('-selected');
  });

  it('keeps selection distinct from opening and supports larger transparent hit targets', () => {
    const { onOpen } = setup();
    fireEvent.click(node(7).querySelector('.kbw-graph-node-hit')!);
    expect(node(7).getAttribute('aria-pressed')).toBe('true');
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть выбранную' }));
    expect(onOpen).toHaveBeenLastCalledWith('7');
    fireEvent.doubleClick(node(1));
    expect(onOpen).toHaveBeenLastCalledWith('1');
    fireEvent.keyDown(node(2), { key: ' ' });
    expect(node(2).getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(node(2), { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith('2');
  });

  it('retains keyboard focus, zoom, pan, movement and reset after clicking the background', () => {
    const { container } = setup();
    pointer(graph(), 'pointerdown', 30, 30);
    pointer(graph(), 'pointerup', 30, 30);
    expect(document.activeElement).toBe(graph());
    expect(graph().getAttribute('aria-describedby')).toBeTruthy();
    const viewport = container.querySelector('[data-viewport]')!;
    const initial = node(1).getAttribute('transform');
    fireEvent.keyDown(node(1), { key: 'ArrowRight', shiftKey: true });
    expect(node(1).getAttribute('transform')).not.toBe(initial);
    expect(viewport.getAttribute('transform')).toBe('translate(0,0) scale(1)');
    fireEvent.keyDown(graph(), { key: '+' });
    expect(screen.getByLabelText('Масштаб графа').textContent).toBe('120%');
    fireEvent.keyDown(graph(), { key: '-' });
    expect(screen.getByLabelText('Масштаб графа').textContent).toBe('100%');
    fireEvent.keyDown(graph(), { key: 'ArrowLeft' });
    expect(viewport.getAttribute('transform')).toBe('translate(-30,0) scale(1)');
    fireEvent.keyDown(graph(), { key: '0' });
    expect(viewport.getAttribute('transform')).toBe('translate(0,0) scale(1)');
    expect(node(1).getAttribute('transform')).toBe(initial);
  });

  it('routes connect and remove requests through callbacks and cancels connecting with Escape', () => {
    const { onConnect, onRemove } = setup();
    const connect = screen.getByRole('button', { name: 'Соединить заметки' });
    fireEvent.click(connect);
    fireEvent.keyDown(node(7), { key: 'Enter' });
    expect(onConnect).not.toHaveBeenCalled();
    expect(node(7).classList.contains('kbw-graph-source')).toBe(true);
    fireEvent.keyDown(node(1), { key: 'Enter' });
    expect(onConnect).toHaveBeenCalledWith('7', '1');
    expect(connect.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(connect);
    fireEvent.keyDown(node(7), { key: ' ' });
    fireEvent.keyDown(node(7), { key: 'Escape' });
    expect(connect.getAttribute('aria-pressed')).toBe('false');
    const edge = screen.getByRole('button', { name: 'Связь Заметка 0 → Заметка 1' });
    fireEvent.keyDown(edge, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранную связь' }));
    expect(onRemove).toHaveBeenLastCalledWith('0', '1');
    fireEvent.keyDown(edge, { key: 'Delete' });
    expect(onRemove).toHaveBeenCalledTimes(2);
  });

  it('does not open or mutate links while disabled but still permits view navigation', () => {
    const { onConnect, onRemove, onOpen } = setup(true);
    fireEvent.doubleClick(node(1));
    fireEvent.keyDown(node(1), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Связь Заметка 0 → Заметка 1' }), { key: 'Delete' });
    fireEvent.click(screen.getByRole('button', { name: 'Соединить заметки' }));
    expect(onConnect).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Увеличить граф' }));
    expect(screen.getByLabelText('Масштаб графа').textContent).toBe('120%');
  });

  it('drags enlarged hit targets without opening and pans the background without selecting', () => {
    const { container, onOpen, onConnect } = setup();
    const initial = node(1).getAttribute('transform');
    const hit = node(1).querySelector('.kbw-graph-node-hit')!;
    pointer(hit, 'pointerdown', 100, 100);
    pointer(graph(), 'pointermove', 140, 120);
    pointer(graph(), 'pointerup', 140, 120);
    fireEvent.click(hit);
    fireEvent.doubleClick(hit);
    expect(node(1).getAttribute('transform')).not.toBe(initial);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onConnect).not.toHaveBeenCalled();
    pointer(graph(), 'pointerdown', 30, 30);
    pointer(graph(), 'pointermove', 60, 70);
    pointer(graph(), 'pointerup', 60, 70);
    expect(container.querySelector('[data-viewport]')?.getAttribute('transform')).toBe('translate(30,40) scale(1)');
  });

  it('draws the union of explicit links and wiki links once per pair', () => {
    const linked = articles.map(article => article.article_id === '7' ? { ...article, links: ['1', '7', 'missing'] } : article.article_id === '0' ? { ...article, links: ['1'] } : article);
    render(<KnowledgeBaseGraph articles={linked} active="0" onOpen={vi.fn()} onConnect={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Связь Заметка 7 → Заметка 1' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Связь Заметка 0 → Заметка 1' })).toHaveLength(1);
    expect(screen.getByText('Заметки: 8 · Связи: 7')).toBeTruthy();
    expect(linked[7].body).toBe('');
  });
});
