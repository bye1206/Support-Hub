import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, ReactNode } from 'react';
import KnowledgeBaseMarkdown from './KnowledgeBaseMarkdown';
import KnowledgeBaseGraph from './KnowledgeBaseGraph';
import KnowledgeBaseImport from './KnowledgeBaseImport';
import { KB_LIVE_EVENT, KB_LOCK_HEARTBEAT_MS, KbRequestError, foreignLock, incomingRelations, kbKeepaliveUnlock, kbMoscowClock, kbMoscowDateTime, lockBannerText, outgoingRelations, searchArchivedArticles, isKbDraftDirty, kbLocalId, uniqueDraftTitle, attachmentBlob, clipboardFiles, stripKbAttachmentReferences, canMoveFolder, folderPath, fuzzyMatch, headings, kbRequest, kbPreferenceKey, readKbPreferences, writeKbPreferences, rewriteWikiReferences, stageWikiRename, searchArticles, searchQuery, tagsOf, wikiLinks } from './knowledge-base-model';
import type { KbArticle, KbAttachment, KbDraft, KbFolder, KbHistoryEvent, KbLiveEvent, KbLock, KbVersion } from './knowledge-base-model';
import './KnowledgeBaseWorkspace.css';

export type { KbArticle, KbAttachment, KbFolder, KbHistoryEvent } from './knowledge-base-model';

const historyLabels: Record<string, string> = { 'kb.created': 'Создана', 'kb.updated': 'Изменена', 'kb.deleted': 'Удалена', 'kb.restored': 'Восстановлена', 'kb.version_restored': 'Восстановлена версия', created: 'Создана', updated: 'Изменена', deleted: 'Удалена', restored: 'Восстановлена', version_restored: 'Восстановлена версия', 'Создана': 'Создана', 'Изменена': 'Изменена', 'Удалена': 'Удалена', 'Восстановлена': 'Восстановлена', 'Восстановлена версия': 'Восстановлена версия' };
const visibleHistory = (events: KbHistoryEvent[]) => events.flatMap(event => historyLabels[event.action] ? [{ ...event, action: historyLabels[event.action] }] : []);

export type KnowledgeBaseWorkspaceProps = {
  token: string;
  active?: boolean;
  onArticlesChange?: (articles: KbArticle[]) => void;
  onClose?: () => void;
};

type IconName = 'file' | 'filePlus' | 'folder' | 'folderPlus' | 'upload' | 'search' | 'chevron' | 'graph' | 'book' | 'edit' | 'tag' | 'link' | 'user' | 'panelL' | 'panelR' | 'x' | 'plus' | 'clock' | 'trash' | 'more';
const paths: Record<IconName, string> = {
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5',
  filePlus: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5 M12 12v6 M9 15h6',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  folderPlus: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M12 11v5 M9.5 13.5h5',
  upload: 'M12 15V4 M7.5 8.5 12 4l4.5 4.5 M4 20h16',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M20 20l-4-4',
  chevron: 'm9 6 6 6-6 6', graph: 'M8.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M20.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M12.5 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0 M8 7l8 1 M7 8l2 8 M16.5 10.5L12 16',
  book: 'M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z M4 19V5', edit: 'M4 20h4L19 9l-4-4L4 16z m9.5-13.5 4 4',
  tag: 'M3 12V4h8l10 10-8 8z M8.5 8.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21a8 8 0 0 1 16 0',
  panelL: 'M3 4h18v16H3z M9 4v16', panelR: 'M3 4h18v16H3z M15 4v16', x: 'M6 6l12 12 M18 6L6 18', plus: 'M12 5v14 M5 12h14',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2', trash: 'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7', more: 'M5 11v2 M12 11v2 M19 11v2',
};
function Icon({ name, open }: { name: IconName; open?: boolean }) {
  return <svg className={`kbw-icon ${name === 'chevron' ? 'kbw-chevron' : ''} ${open ? 'is-open' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function IconButton({ icon, label, onClick, disabled, selected, className = '', menuId, expanded }: { icon: IconName; label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; disabled?: boolean; selected?: boolean; className?: string; menuId?: string; expanded?: boolean }) {
  return <button type="button" className={`kbw-ib ${selected ? 'is-on' : ''} ${className}`} title={label} aria-label={label} aria-pressed={selected} aria-haspopup={menuId ? 'menu' : undefined} aria-controls={expanded ? menuId : undefined} aria-expanded={expanded} onClick={onClick} disabled={disabled}><Icon name={icon} /></button>;
}
function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const escaped = terms.filter(Boolean).sort((a, b) => b.length - a.length).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escaped.length) return <>{text}</>;
  return <>{text.split(new RegExp(`(${escaped.join('|')})`, 'gi')).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part)}</>;
}
function Modal({ title, children, onClose, wide = false }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = box.current;
    (element?.querySelector<HTMLElement>('input, select') ?? element?.querySelector<HTMLElement>('button, [tabindex="0"]') ?? element)?.focus();
    return () => {
      if (previous?.isConnected && !previous.closest('[hidden]') && (document.activeElement === document.body || element?.contains(document.activeElement))) previous.focus();
    };
  }, []);
  return <div className="kbw-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><div ref={box} tabIndex={-1} className={`kbw-modal ${wide ? 'kbw-modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key !== 'Tab') return;
    const elements = Array.from(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []);
    const first = elements[0]; const last = elements[elements.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === box.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}><div className="kbw-modal-head"><b>{title}</b><IconButton icon="x" label="Закрыть диалог" onClick={onClose} /></div>{children}</div></div>;
}

type Dialog = { title: string; text?: string; value?: string; maxLength?: number; destination?: string | null; excludeFolder?: string; danger?: boolean; accept: string; run: (value: string) => Promise<void> | void };
type Context = { x: number; y: number; anchor?: DOMRect; trigger: HTMLElement; note?: string; folder?: string };
function ContextMenu({ context, id, onClose, children }: { context: Context; id: string; onClose: () => void; children: ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: context.x, top: context.y });
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    const margin = 8; const gap = 4;
    const anchor = context.anchor;
    let left = anchor ? anchor.right - width : context.x;
    let top = anchor ? anchor.bottom + gap : context.y;
    if (left + width > window.innerWidth - margin) left = anchor ? anchor.left : context.x - width;
    if (top + height > window.innerHeight - margin) top = (anchor ? anchor.top - gap : context.y) - height;
    setPosition({ left: Math.max(margin, Math.min(left, window.innerWidth - width - margin)), top: Math.max(margin, Math.min(top, window.innerHeight - height - margin)) });
    element.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && (menu.current?.contains(event.target) || event.type !== 'scroll' && context.anchor && context.trigger.contains(event.target))) return;
      onClose();
      if (event.type === 'mousedown') requestAnimationFrame(() => {
        if (document.activeElement === document.body && context.trigger.isConnected && !context.trigger.closest('[hidden]')) context.trigger.focus({ preventScroll: true });
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', onClose);
      if (context.trigger.isConnected && !context.trigger.closest('[hidden]') && (element.contains(document.activeElement) || document.activeElement === document.body)) context.trigger.focus({ preventScroll: true });
    };
  }, [context, onClose]);
  return <div ref={menu} id={id} className="kbw-context" role="menu" style={position} onKeyDown={event => {
    if (event.key === 'Tab') { onClose(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
  }}>{children}</div>;
}
const isLocal = (id: string) => id.startsWith('draft:');
const date = (value: string) => value ? new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Не сохранено';
const failure = (reason: unknown) => reason instanceof Error ? reason.message : 'Не удалось выполнить действие';

export default function KnowledgeBaseWorkspace(props: KnowledgeBaseWorkspaceProps) {
  return <Workspace key={props.token} {...props} />;
}

function Workspace({ token, active: workspaceActive = true, onArticlesChange }: KnowledgeBaseWorkspaceProps) {
  const visibleRef = useRef(workspaceActive);
  visibleRef.current = workspaceActive;
  const [articles, setArticles] = useState<KbArticle[]>([]);
  const articlesRef = useRef(articles);
  articlesRef.current = articles;
  const [archiveMode, setArchiveMode] = useState(false);
  const archiveModeRef = useRef(archiveMode);
  archiveModeRef.current = archiveMode;
  const [archive, setArchive] = useState<KbArticle[]>([]);
  const [archiveSelection, setArchiveSelection] = useState<string | null>(null);
  const [archiveQuery, setArchiveQuery] = useState('');
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [restoredId, setRestoredId] = useState<string | null>(null);
  const archiveSequence = useRef(0);
  const [folders, setFolders] = useState<KbFolder[]>([]);
  const [drafts, setDrafts] = useState<Record<string, KbDraft>>({});
  const draftsRef = useRef(drafts);
  const [tabs, setTabs] = useState<string[]>([]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [active, setActive] = useState<string | null>(null);
  const selectedRef = useRef(active);
  selectedRef.current = active;
  const [edit, setEdit] = useState(false);
  const editRef = useRef(edit);
  editRef.current = edit;
  const [left, setLeft] = useState(() => window.innerWidth > 860);
  const [right, setRight] = useState(true);
  const [pane, setPane] = useState<'files' | 'search' | 'tags'>('files');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [properties, setProperties] = useState(true);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [overlay, setOverlay] = useState<'quick' | 'graph' | 'history' | null>(null);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickIndex, setQuickIndex] = useState(0);
  const [history, setHistory] = useState<KbHistoryEvent[] | null>(null);
  const [versions, setVersions] = useState<KbVersion[] | null>(null);
  const [versionPreview, setVersionPreview] = useState<string | null>(null);
  const [liveNote, setLiveNote] = useState<{ id: string; text: string } | null>(null);
  const heldLock = useRef<string | null>(null);
  const editActivity = useRef(0);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dialogValue, setDialogValue] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [context, setContext] = useState<Context | null>(null);
  const contextId = useId();
  const closeContext = useCallback(() => setContext(null), []);
  const [dragging, setDragging] = useState<{ kind: 'note' | 'folder'; id: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [fileDragOver, setFileDragOver] = useState(false);
  const fileDragDepth = useRef(0);
  const [filePasteFeedback, setFilePasteFeedback] = useState(0);
  const clearFileDrag = useCallback(() => { fileDragDepth.current = 0; setFileDragOver(false); }, []);
  const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer.types ?? []).includes('Files') || Array.from(event.dataTransfer.items ?? []).some(item => item.kind === 'file') || !!event.dataTransfer.files?.length;
  useEffect(() => {
    clearFileDrag();
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') clearFileDrag(); };
    window.addEventListener('drop', clearFileDrag, true);
    window.addEventListener('dragend', clearFileDrag, true);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', clearFileDrag);
    return () => {
      window.removeEventListener('drop', clearFileDrag, true);
      window.removeEventListener('dragend', clearFileDrag, true);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', clearFileDrag);
    };
  }, [active, edit, archiveMode, workspaceActive, busy, dialog, overlay, clearFileDrag]);
  useEffect(() => { setFilePasteFeedback(0); }, [active, edit, archiveMode, workspaceActive]);
  useEffect(() => {
    if (!filePasteFeedback) return;
    const timer = window.setTimeout(() => setFilePasteFeedback(0), 900);
    return () => window.clearTimeout(timer);
  }, [filePasteFeedback]);
  const root = useRef<HTMLDivElement>(null);
  const source = useRef<HTMLTextAreaElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const selection = useRef({ start: 0, end: 0 });
  const pendingCaret = useRef<{ id: string; body: string; caret: number } | null>(null);
  const alive = useRef(true);
  const callback = useRef(onArticlesChange);
  callback.current = onArticlesChange;
  const sequence = useRef(0);
  const [preferenceKey, setPreferenceKey] = useState<string | null>(null);
  const preferences = useMemo(() => ({ left, right, pane, properties }), [left, right, pane, properties]);
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const [rewrittenNotes, setRewrittenNotes] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    const initial = preferencesRef.current;
    void kbPreferenceKey(token).then(key => {
      if (cancelled || !key) return;
      const restored = readKbPreferences(key);
      if (restored && preferencesRef.current === initial) {
        setLeft(restored.left); setRight(restored.right); setPane(restored.pane); setProperties(restored.properties);
      }
      setPreferenceKey(key);
    });
    return () => { cancelled = true; };
  }, [token]);
  useEffect(() => { if (preferenceKey) writeKbPreferences(preferenceKey, preferences); }, [preferenceKey, preferences]);
  useEffect(() => {
    if (workspaceActive) return;
    setOverlay(null); setDialog(null); setContext(null); setDragging(null); setDropTarget(null); setImportOpen(false);
  }, [workspaceActive]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const changeDrafts = useCallback((update: (value: Record<string, KbDraft>) => Record<string, KbDraft>) => {
    const next = update(draftsRef.current);
    draftsRef.current = next;
    setDrafts(next);
  }, []);
  const refresh = useCallback(async (initial = false) => {
    const request = ++sequence.current;
    const [notes, directories] = await Promise.all([kbRequest<{ articles: KbArticle[] }>(token), kbRequest<{ folders: KbFolder[] }>(token, '/folders')]);
    if (!alive.current || request !== sequence.current) return;
    const current = notes.articles.filter(article => !article.deleted_at).map(article => ({ ...article, attachments: article.attachments ?? [] }));
    setArticles(current); setFolders(directories.folders);
    if (initial && current.length) { setTabs([current[0].article_id]); setActive(current[0].article_id); }
    callback.current?.(current);
    return current;
  }, [token]);
  const loadArchive = useCallback(async () => {
    const request = ++archiveSequence.current;
    setArchiveLoading(true); setArchiveError('');
    try {
      const result = await kbRequest<{ articles: KbArticle[] }>(token, '/archive');
      if (!alive.current || request !== archiveSequence.current) return;
      const current = result.articles.map(article => ({ ...article, attachments: article.attachments ?? [] }));
      setArchive(current);
      setArchiveSelection(id => current.some(article => article.article_id === id) ? id : null);
    } catch (reason) {
      if (alive.current && request === archiveSequence.current) setArchiveError(`Не удалось загрузить недавно удалённые: ${failure(reason)}`);
      throw reason;
    } finally {
      if (alive.current && request === archiveSequence.current) setArchiveLoading(false);
    }
  }, [token]);
  const showArchive = () => {
    if (locked.current) return;
    setArchiveMode(true); setContext(null); setOverlay(null); setDialog(null); setDragging(null); setDropTarget(null);
    void loadArchive().catch(() => undefined);
  };
  useEffect(() => {
    void refresh(true).catch(reason => { if (alive.current) setError(failure(reason)); }).finally(() => { if (alive.current) setLoading(false); });
  }, [refresh]);

  const run = async (action: () => Promise<void>) => {
    if (locked.current || !visibleRef.current || !alive.current) return;
    locked.current = true; setBusy(true); setError(''); setMessage('');
    try { await action(); }
    catch (reason) { if (alive.current) setError(failure(reason)); }
    finally { locked.current = false; if (alive.current) setBusy(false); }
  };
  const reloadArchive = () => void run(async () => {
    const results = await Promise.allSettled([refresh(), loadArchive()]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw new Error(`Не удалось обновить списки: ${failure(failed.reason)}. Повторите обновление.`);
  });
  const restoreArticle = (article: KbArticle) => void run(async () => {
    setRestoredId(null);
    let restored: KbArticle;
    try {
      restored = await kbRequest<KbArticle>(token, `/${encodeURIComponent(article.article_id)}/restore`, { method: 'POST' });
    } catch (reason) {
      if (!alive.current) return;
      if (reason instanceof KbRequestError && (reason.status === 404 || reason.status === 409)) {
        const [live, archived] = await Promise.allSettled([refresh(), loadArchive()]);
        if (!alive.current) return;
        const found = live.status === 'fulfilled' && live.value?.find(item => item.article_id === article.article_id);
        if (found) setRestoredId(found.article_id);
        const explanation = found ? 'Заметка уже восстановлена и доступна в базе знаний.' : reason.status === 404 ? 'Заметка больше недоступна для восстановления: возможно, уже восстановлена или удалена фоновой очисткой.' : `Конфликт восстановления: ${failure(reason)}. Проверьте обновлённые списки и повторите попытку.`;
        setError(`${explanation} ${live.status === 'rejected' || archived.status === 'rejected' ? 'Не удалось обновить все списки. Нажмите «Обновить списки».' : 'Списки обновлены.'}`);
        return;
      }
      throw new Error(`Не удалось подтвердить восстановление: ${failure(reason)}. Обновите списки перед повторной попыткой.`);
    }
    if (!alive.current) return;
    ++sequence.current;
    ++archiveSequence.current;
    setArchiveLoading(false);
    const current = [...articlesRef.current.filter(item => item.article_id !== restored.article_id), { ...restored, attachments: restored.attachments ?? article.attachments }];
    articlesRef.current = current;
    setArticles(current); callback.current?.(current);
    setArchive(items => items.filter(item => item.article_id !== restored.article_id));
    setArchiveSelection(id => id === restored.article_id ? null : id);
    setRestoredId(restored.article_id);
    setMessage(`«${restored.title}» восстановлена. Текст и файлы сохранены.`);
    const results = await Promise.allSettled([refresh(), loadArchive()]);
    if (alive.current && results.some(result => result.status === 'rejected')) setError('Заметка восстановлена, но не удалось обновить все списки. Нажмите «Обновить списки»; повторное восстановление не требуется.');
  });
  const effective = useMemo(() => {
    const result = articles.map(article => drafts[article.article_id] ? { ...article, ...drafts[article.article_id] } : article);
    Object.entries(drafts).forEach(([id, draft]) => {
      if (!articles.some(article => article.article_id === id)) result.push({ ...draft, article_id: id, is_active: true, created_at: '', updated_at: '', created_by: null, updated_by: null, attachments: [] });
    });
    return result;
  }, [articles, drafts]);
  const note = effective.find(article => article.article_id === active);
  const original = articles.find(article => article.article_id === active);
  const draft = active ? drafts[active] : undefined;
  const dirty = !!note && isKbDraftDirty(note.article_id, draft, original);
  const hasDrafts = Object.entries(drafts).some(([id, value]) => isKbDraftDirty(id, value, articles.find(article => article.article_id === id)));
  useEffect(() => {
    if (!hasDrafts) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasDrafts]);
  const lockTarget = workspaceActive && !archiveMode && edit && active && !isLocal(active) ? active : null;
  useEffect(() => {
    if (!lockTarget) return;
    let cancelled = false;
    const path = `/${encodeURIComponent(lockTarget)}/lock`;
    const release = () => { void kbRequest(token, path, { method: 'DELETE' }).catch(() => undefined); };
    editActivity.current = Date.now();
    const acquire = async () => {
      try {
        const lock = await kbRequest<KbLock>(token, path, { method: 'POST' });
        if (cancelled || !alive.current) { if (cancelled) release(); return; }
        heldLock.current = lockTarget;
        setArticles(current => current.map(article => article.article_id === lockTarget ? { ...article, lock: { ...lock, held_by_me: true } } : article));
      } catch (reason) {
        if (cancelled || !alive.current) return;
        if (reason instanceof KbRequestError && reason.status === 409) {
          heldLock.current = null;
          if (selectedRef.current === lockTarget) setEdit(false);
          setError(failure(reason));
          void refresh().catch(() => undefined);
        }
      }
    };
    void acquire();
    const timer = window.setInterval(() => { if (Date.now() - editActivity.current < 10 * 60000) void acquire(); }, KB_LOCK_HEARTBEAT_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      if (heldLock.current === lockTarget) heldLock.current = null;
      release();
    };
  }, [lockTarget, token, refresh]);
  useEffect(() => {
    const leave = () => { if (heldLock.current) kbKeepaliveUnlock(token, heldLock.current); };
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, [token]);
  const ensureLock = async (id: string) => {
    const lock = await kbRequest<KbLock>(token, `/${encodeURIComponent(id)}/lock`, { method: 'POST' });
    if (selectedRef.current === id && editRef.current) heldLock.current = id;
    return lock;
  };
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<KbLiveEvent>).detail;
      if (!detail || !alive.current) return;
      const id = detail.payload?.article_id ?? null;
      void refresh().catch(() => undefined);
      if (detail.self || !id || id !== selectedRef.current) return;
      const who = detail.payload.actor_name || 'другой оператор';
      const when = kbMoscowClock(detail.payload.at);
      if (detail.type === 'kb.article.updated') setLiveNote({ id, text: `Обновлено ${who}${when ? ` · ${when}` : ''}` });
      else if (detail.type === 'kb.article.deleted') setLiveNote({ id, text: `Удалено ${who}${when ? ` · ${when}` : ''}` });
      else if (detail.type === 'kb.article.restored') setLiveNote({ id, text: `Восстановлено ${who}${when ? ` · ${when}` : ''}` });
    };
    window.addEventListener(KB_LIVE_EVENT, listener);
    return () => window.removeEventListener(KB_LIVE_EVENT, listener);
  }, [refresh]);
  const activeForeignLock = useMemo(() => foreignLock(articles.find(article => article.article_id === active)), [articles, active]);
  useEffect(() => {
    if (!activeForeignLock) return;
    const wait = Math.min(Math.max(Date.parse(activeForeignLock.expires_at) - Date.now(), 1000), 10 * 60000);
    const timer = window.setTimeout(() => { void refresh().catch(() => undefined); }, wait + 500);
    return () => window.clearTimeout(timer);
  }, [activeForeignLock, refresh]);  const patchDraft = (id: string, patch: Partial<KbDraft>) => {
    changeDrafts(current => {
      const article = effective.find(item => item.article_id === id);
      if (!article && !current[id]) return current;
      const base = current[id] ?? { title: article?.title ?? '', body: article?.body ?? '', folder_id: article?.folder_id ?? null, pending: [], baseUpdatedAt: article?.updated_at || undefined };
      return { ...current, [id]: { ...base, ...patch } };
    });
  };
  const canEdit = (id: string) => !archiveModeRef.current && editRef.current && selectedRef.current === id && visibleRef.current && alive.current && !locked.current;
  const editDraft = (id: string, patch: Partial<KbDraft>) => { if (canEdit(id)) { editActivity.current = Date.now(); patchDraft(id, patch); } };
  const ask = (value: Dialog) => { setContext(null); setDialogValue(value.destination !== undefined ? value.destination ?? '' : value.value ?? ''); setDialog(value); };
  const go = (id: string, editing = false) => {
    if (editing && !isLocal(id) && foreignLock(articlesRef.current.find(article => article.article_id === id))) editing = false;
    setTabs(current => current.includes(id) ? current : [...current, id]);
    setArchiveMode(false); setActive(id); setEdit(editing); setContext(null);
    selection.current = { start: 0, end: 0 };
    if (window.innerWidth <= 860) setLeft(false);
  };
  const newNote = (folder: string | null = null, title = 'Без названия', body = '', pending: KbDraft['pending'] = []) => {
    if (loading || !visibleRef.current || !alive.current) return;
    const id = `draft:${kbLocalId()}`;
    changeDrafts(current => ({ ...current, [id]: { title: uniqueDraftTitle(title, articles, current), body, folder_id: folder, pending } }));
    setError(''); setMessage('');
    if (folder) setCollapsed(current => { const next = new Set(current); next.delete(folder); return next; });
    go(id, true);
    requestAnimationFrame(() => { if (visibleRef.current && selectedRef.current === id) { titleInput.current?.focus(); titleInput.current?.select(); } });
  };
  const duplicateNote = (article: KbArticle) => {
    setContext(null);
    void run(async () => {
      let body = article.body;
      const pending: KbDraft['pending'] = [];
      for (const item of article.attachments) {
        const blob = await attachmentBlob(token, item.attachment_id);
        const id = `local-${kbLocalId()}`;
        pending.push({ id, file: new File([blob], item.file_name, { type: item.mime_type }) });
        body = body.replaceAll(`attachment:${item.attachment_id}`, `attachment:${id}`);
      }
      for (const item of draftsRef.current[article.article_id]?.pending ?? []) {
        const id = `local-${kbLocalId()}`;
        pending.push({ id, file: item.file });
        body = body.replaceAll(`attachment:${item.id}`, `attachment:${id}`);
      }
      newNote(article.folder_id, `${article.title} — копия`, body, pending);
    });
  };
  const openTitle = (title: string) => {
    const target = effective.find(article => article.title.toLocaleLowerCase() === title.toLocaleLowerCase());
    if (target) go(target.article_id); else newNote(null, title);
  };
  const closeTab = (id: string) => {
    setTabs(current => {
      const next = current.filter(value => value !== id);
      if (active === id) setActive(next[Math.min(current.indexOf(id), next.length - 1)] ?? null);
      return next;
    });
  };
  const discard = (id: string) => {
    setRewrittenNotes(current => current.filter(key => key !== id));
    changeDrafts(current => { const next = { ...current }; delete next[id]; return next; });
    if (isLocal(id)) closeTab(id);
    setEdit(false);
  };
  const cancel = () => {
    if (!active) return;
    if (dirty) ask({ title: 'Отменить изменения?', text: 'Несохранённый текст и ещё не загруженные файлы этой заметки будут удалены из черновика.', accept: 'Отменить изменения', danger: true, run: () => discard(active) });
    else { discard(active); setEdit(false); }
  };
  const save = () => {
    if (!note || !active || !canEdit(active)) return;
    const initialId = active;
    const value = draftsRef.current[initialId] ?? { title: note.title, body: note.body, folder_id: note.folder_id, pending: [] };
    if (!value.title.trim() || value.title.trim().length > 200 || !value.body.trim()) { setError('Введите название до 200 символов и непустой текст заметки.'); return; }
    if ([...articles, ...effective].some(article => article.article_id !== initialId && article.title.trim().toLocaleLowerCase() === value.title.trim().toLocaleLowerCase())) { setError('Заметка с таким названием уже существует.'); return; }
    void run(async () => {
      let id = initialId;
      let working = { ...value, title: value.title.trim(), pending: [...value.pending] };
      const created = isLocal(id);
      const expected = created ? undefined : value.baseUpdatedAt ?? original?.updated_at;
      if (!created) await ensureLock(id);
      const oldTitle = original?.title;
      const renaming = oldTitle !== undefined && oldTitle !== working.title;
      let renameSnapshot: KbArticle[] = [];
      if (renaming) {
        const latest = await kbRequest<{ articles: KbArticle[] }>(token);
        if (!alive.current) return;
        renameSnapshot = latest.articles.filter(article => !article.deleted_at);
        const current = renameSnapshot.find(article => article.article_id === id);
        if (!current || current.updated_at !== original?.updated_at || current.title !== oldTitle || current.body !== original?.body) throw new Error('Заметка изменена на сервере. Черновик сохранён локально; согласуйте изменения перед переименованием.');
        if (renameSnapshot.some(article => article.article_id !== id && article.title.toLocaleLowerCase() === working.title.toLocaleLowerCase())) throw new Error('Заметка с таким названием уже существует.');
        if (/[[\]|#\r\n]/.test(working.title)) throw new Error('Название для вики-ссылки не должно содержать [, ], |, # или перенос строки.');
        working.body = rewriteWikiReferences(working.body, oldTitle, working.title);
      }
      if (isLocal(id)) {
        const initialBody = working.body.replace(/!?\[([^\]]*)\]\(attachment:local-[^)]+\)/g, '[$1]');
        const created = await kbRequest<KbArticle>(token, '', { method: 'POST', body: JSON.stringify({ title: working.title, body: initialBody, folder_id: working.folder_id }) });
        id = created.article_id;
        setArticles(current => [...current, { ...created, attachments: created.attachments ?? [] }]);
        changeDrafts(current => { const next = { ...current }; delete next[initialId]; next[id] = working; return next; });
        setTabs(current => current.map(tab => tab === initialId ? id : tab));
        setActive(current => current === initialId ? id : current);
      }
      for (const pending of [...working.pending]) {
        const form = new FormData(); form.append('file', pending.file);
        const uploaded = await kbRequest<KbAttachment>(token, `/${id}/attachments`, { method: 'POST', body: form });
        working = { ...working, body: working.body.replaceAll(`attachment:${pending.id}`, `attachment:${uploaded.attachment_id}`), pending: working.pending.filter(item => item.id !== pending.id) };
        changeDrafts(current => ({ ...current, [id]: working }));
        setArticles(current => current.map(article => article.article_id === id ? { ...article, attachments: [...article.attachments, uploaded] } : article));
      }
      if (created) await ensureLock(id);
      const saved = await kbRequest<KbArticle>(token, `/${id}`, { method: 'PUT', body: JSON.stringify({ title: working.title, body: working.body, folder_id: working.folder_id, ...(expected ? { expected_updated_at: expected } : {}) }) });
      setArticles(current => current.map(article => article.article_id === id ? { ...saved, attachments: article.attachments } : article));
      setLiveNote(null);
      if (heldLock.current === id) heldLock.current = null;
      void kbRequest(token, `/${encodeURIComponent(id)}/lock`, { method: 'DELETE' }).catch(() => undefined);
      const rewritten: string[] = [];
      changeDrafts(current => {
        const next = { ...current };
        delete next[id];
        if (!renaming) return next;
        const staged = stageWikiRename(renameSnapshot.filter(article => article.article_id !== id), next, oldTitle, saved.title);
        Object.keys(staged).forEach(key => { if (staged[key] !== next[key]) rewritten.push(key); });
        return staged;
      });
      setRewrittenNotes(current => [...new Set([...current.filter(key => key !== id), ...rewritten])]);
      if (selectedRef.current === id) setEdit(false);
      setMessage('Заметка сохранена');
      await refresh();
    });
  };
  const deleteNote = (article: KbArticle) => {
    if (locked.current || archiveModeRef.current || !visibleRef.current || !alive.current) return;
    const id = article.article_id;
    const saved = articlesRef.current.find(item => item.article_id === id);
    const local = isLocal(id);
    if (local ? !draftsRef.current[id] : !saved) return;
    const targetDirty = isKbDraftDirty(id, draftsRef.current[id], saved);
    ask({ title: 'Удалить заметку?', text: local ? `Несохранённый черновик «${article.title}» и его ещё не загруженные файлы будут удалены без возможности восстановления. В архив он не попадёт.` : `Сохранённая заметка «${saved!.title}» будет перемещена в недавно удалённые на 14 дней. Сохранённый текст и вложения останутся на сервере.${targetDirty ? ' Несохранённые изменения и ещё не загруженные файлы только этой заметки будут потеряны; восстановить можно будет только сохранённую версию.' : ''}`, danger: true, accept: 'Удалить', run: async () => {
      if (archiveModeRef.current || !visibleRef.current || !alive.current) return;
      if (local ? !draftsRef.current[id] : !articlesRef.current.some(item => item.article_id === id)) return;
      if (!local) {
        try { await kbRequest(token, `/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
        catch (reason) { throw new Error(`Не удалось удалить заметку: ${failure(reason)}. Повторите попытку.`); }
      }
      if (!alive.current) return;
      ++sequence.current;
      changeDrafts(current => { const next = { ...current }; delete next[id]; return next; });
      setRewrittenNotes(current => current.filter(key => key !== id));
      const nextTabs = tabsRef.current.filter(key => key !== id);
      if (selectedRef.current === id) {
        setActive(nextTabs[Math.min(tabsRef.current.indexOf(id), nextTabs.length - 1)] ?? null);
        setEdit(false);
      }
      setTabs(nextTabs);
      const current = articlesRef.current.filter(item => item.article_id !== id);
      articlesRef.current = current;
      setArticles(current); callback.current?.(current);
      setMessage(local ? 'Черновик удалён.' : 'Заметка перемещена в недавно удалённые.');
      if (!local) {
        const results = await Promise.allSettled([refresh(), loadArchive()]);
        if (alive.current && results.some(result => result.status === 'rejected')) setError('Заметка удалена, но не удалось обновить все списки. Откройте «Недавно удалённые» и нажмите «Обновить списки»; повторное удаление не требуется.');
      }
    } });
  };
  const newFolder = (parent: string | null = null) => ask({ title: 'Новая папка', value: 'Новая папка', maxLength: 120, accept: 'Создать', run: async name => {
    await kbRequest(token, '/folders', { method: 'POST', body: JSON.stringify({ name, parent_id: parent }) });
    if (parent) setCollapsed(current => { const next = new Set(current); next.delete(parent); return next; });
    await refresh();
  } });
  const renameFolder = (folder: KbFolder) => ask({ title: 'Переименовать папку', value: folder.name, maxLength: 120, accept: 'Сохранить', run: async name => {
    await kbRequest(token, `/folders/${folder.folder_id}`, { method: 'PUT', body: JSON.stringify({ name, parent_id: folder.parent_id }) }); await refresh();
  } });
  const deleteFolder = (folder: KbFolder) => ask({ title: 'Удалить папку?', text: `Заметки и вложенные папки из «${folder.name}» переместятся на уровень выше.`, danger: true, accept: 'Удалить папку', run: async () => {
    await kbRequest(token, `/folders/${folder.folder_id}`, { method: 'DELETE' });
    changeDrafts(current => Object.fromEntries(Object.entries(current).map(([id, value]) => [id, value.folder_id === folder.folder_id ? { ...value, folder_id: folder.parent_id } : value])));
    await refresh();
  } });
  const move = async (kind: 'note' | 'folder', id: string, parent: string | null) => {
    if (!visibleRef.current || !alive.current) return;
    if (kind === 'folder') {
      const folder = folders.find(item => item.folder_id === id);
      if (!folder || !canMoveFolder(folders, id, parent)) throw new Error('Нельзя переместить папку в себя или в её вложенную папку.');
      await kbRequest(token, `/folders/${id}`, { method: 'PUT', body: JSON.stringify({ name: folder.name, parent_id: parent }) });
    } else {
      if (!isLocal(id)) {
        const saved = await kbRequest<KbArticle>(token, `/${id}`, { method: 'PUT', body: JSON.stringify({ folder_id: parent }) });
        setArticles(current => current.map(article => article.article_id === id ? { ...saved, attachments: article.attachments } : article));
        if (draftsRef.current[id] && saved?.updated_at) patchDraft(id, { baseUpdatedAt: saved.updated_at });
      }
      if (draftsRef.current[id]) patchDraft(id, { folder_id: parent });
    }
    if (parent) setCollapsed(current => { const next = new Set(current); next.delete(parent); return next; });
    await refresh();
  };
  const changeGraphLink = (from: string, to: string, remove: boolean) => {
    if (locked.current || !visibleRef.current) return;
    const sourceNote = effective.find(article => article.article_id === from);
    const target = effective.find(article => article.article_id === to);
    if (!sourceNote || !target || from === to) return;
    const saved = articles.find(article => article.article_id === from);
    const savedTarget = articles.find(article => article.article_id === to);
    if (!saved || !savedTarget) { setError('Сначала сохраните обе заметки, затем соедините их.'); return; }
    const explicit = (saved.links ?? []).includes(to);
    const inText = wikiLinks(saved.body).some(title => title.trim().toLocaleLowerCase() === savedTarget.title.trim().toLocaleLowerCase());
    if (remove && !explicit) {
      setError(inText ? `Связь «${saved.title}» → «${savedTarget.title}» записана в тексте заметки. Чтобы удалить её, откройте «${saved.title}» в режиме правки и уберите ссылку [[${savedTarget.title}]].` : 'Связь уже удалена.');
      return;
    }
    if (!remove && (explicit || inText)) { setMessage('Связь уже существует.'); return; }
    ask({ title: remove ? 'Удалить связь?' : 'Создать связь?', text: `${sourceNote.title} → ${target.title}. ${remove ? `Связь будет удалена. Обратная связь и сами заметки не удаляются.${inText ? ' Ссылка, написанная в тексте заметки, останется — её можно убрать только в редакторе.' : ''}` : 'Связь сохраняется отдельно — текст заметок не меняется.'}`, accept: remove ? 'Удалить связь' : 'Создать связь', danger: remove, run: async () => {
      const result = remove
        ? await kbRequest<{ links: string[] }>(token, `/${encodeURIComponent(from)}/links/${encodeURIComponent(to)}`, { method: 'DELETE' })
        : await kbRequest<{ links: string[] }>(token, `/${encodeURIComponent(from)}/links`, { method: 'POST', body: JSON.stringify({ target_id: to }) });
      if (!alive.current) return;
      setArticles(current => current.map(article => article.article_id === from ? { ...article, links: result.links } : article));
      setMessage(remove ? 'Связь удалена' : 'Связь сохранена');
      await refresh();
    } });
  };  const askMove = (kind: 'note' | 'folder', id: string, parent: string | null) => ask({ title: kind === 'folder' ? 'Переместить папку' : 'Переместить заметку', text: isLocal(id) ? 'Папка нового черновика будет сохранена вместе с заметкой по кнопке «Сохранить».' : 'Перемещение сохраняется сразу. Текст и вложения сохраняются без изменений; несохранённый текст черновика не отправляется на сервер.', destination: parent, excludeFolder: kind === 'folder' ? id : undefined, accept: 'Переместить', run: value => move(kind, id, value || null) });
  const drop = (event: DragEvent, parent: string | null) => {
    if (!dragging || busy) return;
    event.preventDefault(); event.stopPropagation();
    const item = dragging; setDragging(null); setDropTarget(null);
    void run(() => move(item.kind, item.id, parent));
  };
  const tagSearch = (tag: string) => { setArchiveMode(false); setQuery(`tag:${tag}`); setPane('search'); setLeft(true); };
  const insert = (id: string, text: string, range = selection.current, caretOffset = text.length) => {
    if (!canEdit(id)) return;
    const value = draftsRef.current[id]?.body ?? effective.find(article => article.article_id === id)?.body ?? '';
    const start = Math.min(range.start, value.length); const end = Math.min(Math.max(start, range.end), value.length);
    const body = value.slice(0, start) + text + value.slice(end);
    const caret = start + caretOffset;
    if (selectedRef.current === id) {
      selection.current = { start: caret, end: caret };
      pendingCaret.current = { id, body, caret };
    }
    patchDraft(id, { body });
  };
  const upload = (files: File[]) => {
    if (!note || !active || !files.length || !canEdit(active) || dialog || overlay) return;
    const id = active;
    void run(async () => {
      for (const file of files) {
        if (!file.size) throw new Error(`Файл «${file.name}» пустой.`);
      }
      if (isLocal(id)) {
        const pending = files.map(file => ({ id: `local-${kbLocalId()}`, file }));
        patchDraft(id, { pending: [...(draftsRef.current[id]?.pending ?? []), ...pending] });
        setMessage('Файлы добавлены в черновик и будут загружены при сохранении.');
      } else {
        for (const file of files) {
          const form = new FormData(); form.append('file', file);
          const item = await kbRequest<KbAttachment>(token, `/${id}/attachments`, { method: 'POST', body: form });
          setArticles(current => current.map(article => article.article_id === id ? { ...article, attachments: [...article.attachments, item] } : article));
        }
        await refresh();
        setMessage('Вложения загружены.');
      }
    });
  };
  const download = (item: KbAttachment) => {
    void run(async () => {
      const pending = draft?.pending.find(value => value.id === item.attachment_id);
      const blob = pending?.file ?? await attachmentBlob(token, item.attachment_id);
      if (!visibleRef.current || !alive.current) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = item.file_name; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  };
  const removeAttachment = (item: KbAttachment) => {
    if (!note || !canEdit(note.article_id)) return;
    const id = note.article_id;
    ask({ title: 'Удалить вложение?', text: `«${item.file_name}» и его ссылки в этой заметке будут удалены. Это действие нельзя отменить.`, accept: 'Удалить', danger: true, run: async () => {
      if (!editRef.current || selectedRef.current !== id) return;
      const strip = (body: string) => body.replace(new RegExp(`!?\\[[^\\]]*\\]\\(attachment:${item.attachment_id}\\)`, 'g'), '');
      const local = draftsRef.current[id]?.pending.some(value => value.id === item.attachment_id);
      if (!local) {
        const saved = articles.find(article => article.article_id === id);
        if (saved && strip(saved.body) !== saved.body) {
          const body = strip(saved.body);
          if (!body.trim()) throw new Error('Сначала сохраните непустой текст без этого вложения.');
          await ensureLock(id);
          const updated = await kbRequest<KbArticle>(token, `/${id}`, { method: 'PUT', body: JSON.stringify({ body, expected_updated_at: saved.updated_at }) });
          if (draftsRef.current[id] && updated?.updated_at) patchDraft(id, { baseUpdatedAt: updated.updated_at });
        }
        await kbRequest(token, `/attachments/${item.attachment_id}`, { method: 'DELETE' });
      }
      if (draftsRef.current[id]) patchDraft(id, { body: strip(draftsRef.current[id].body), pending: draftsRef.current[id].pending.filter(value => value.id !== item.attachment_id) });
      await refresh();
    } });
  };
  const toggleEdit = () => {
    if (!edit && note && !isLocal(note.article_id) && foreignLock(articlesRef.current.find(article => article.article_id === note.article_id))) return;
    setEdit(value => !value);
  };
  const showHistory = () => {
    if (!note || isLocal(note.article_id)) return;
    const id = note.article_id;
    setHistory(null); setVersions(null); setVersionPreview(null); setOverlay('history');
    void run(async () => {
      const [events, list] = await Promise.all([
        kbRequest<{ events: KbHistoryEvent[] }>(token, `/${id}/history`),
        kbRequest<{ versions: KbVersion[] }>(token, `/${id}/versions`).catch(() => ({ versions: [] as KbVersion[] })),
      ]);
      setHistory(events.events); setVersions(list.versions ?? []);
    });
  };
  const restoreVersion = (version: KbVersion) => {
    if (!note || isLocal(note.article_id)) return;
    const id = note.article_id;
    const saved = articlesRef.current.find(article => article.article_id === id);
    const lock = foreignLock(saved);
    if (lock) { setError(`${lockBannerText(lock)}. Восстановление недоступно, пока заметку редактируют.`); return; }
    const localDirty = isKbDraftDirty(id, draftsRef.current[id], saved);
    ask({ title: 'Восстановить версию?', text: `Текст и название заметки будут заменены версией от ${kbMoscowDateTime(version.created_at)} (${version.author_name || 'автор неизвестен'}). Текущее состояние сохранится как версия — восстановление можно отменить.${localDirty ? ' Несохранённый черновик этой заметки будет отброшен.' : ''}`, accept: 'Восстановить', run: async () => {
      const restored = await kbRequest<KbArticle>(token, `/${encodeURIComponent(id)}/versions/${encodeURIComponent(version.version_id)}/restore`, { method: 'POST', body: JSON.stringify(saved ? { expected_updated_at: saved.updated_at } : {}) });
      if (!alive.current) return;
      setArticles(current => current.map(article => article.article_id === id ? { ...restored, attachments: restored.attachments ?? article.attachments } : article));
      changeDrafts(current => { const next = { ...current }; delete next[id]; return next; });
      setEdit(false); setOverlay(null); setVersionPreview(null); setLiveNote(null);
      setMessage('Версия восстановлена');
      await refresh();
    } });
  };
  const showQuick = () => { setQuickQuery(''); setQuickIndex(0); setOverlay('quick'); };
  const quickResults = useMemo(() => effective.filter(article => fuzzyMatch(article.title, quickQuery)).sort((a, b) => Number(b.title.toLocaleLowerCase().startsWith(quickQuery.toLocaleLowerCase())) - Number(a.title.toLocaleLowerCase().startsWith(quickQuery.toLocaleLowerCase())) || b.updated_at.localeCompare(a.updated_at)).slice(0, 30), [effective, quickQuery]);
  const quickCreate = !!quickQuery.trim() && !effective.some(article => article.title.toLocaleLowerCase() === quickQuery.trim().toLocaleLowerCase());
  const quickCount = quickResults.length + Number(quickCreate);
  const pickQuick = (index: number) => { if (quickResults[index]) { go(quickResults[index].article_id); setOverlay(null); } else if (quickCreate) { newNote(null, quickQuery.trim()); setOverlay(null); } };
  useEffect(() => { if (workspaceActive && overlay === 'quick') root.current?.querySelector('.kbw-qi.is-selected')?.scrollIntoView?.({ block: 'nearest' }); }, [quickIndex, overlay, workspaceActive]);
  useEffect(() => { if (workspaceActive && !archiveMode && pane === 'search' && left) searchInput.current?.focus(); }, [pane, left, workspaceActive, archiveMode]);
  useLayoutEffect(() => {
    if (workspaceActive && !archiveMode) root.current?.querySelector('.kbw-tab.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  }, [active, tabs, workspaceActive, left, right, note?.title, archiveMode]);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (!pending) return;
    if (!workspaceActive || archiveMode || !edit || active !== pending.id || note?.body !== pending.body) { pendingCaret.current = null; return; }
    if (busy) return;
    pendingCaret.current = null;
    source.current?.focus();
    source.current?.setSelectionRange(pending.caret, pending.caret);
  }, [active, busy, edit, note?.body, workspaceActive, archiveMode]);
  useEffect(() => {
    if (workspaceActive && !archiveMode && edit && source.current) { source.current.style.height = 'auto'; source.current.style.height = `${Math.max(source.current.scrollHeight, 320)}px`; }
  }, [edit, note?.body, active, workspaceActive, archiveMode]);
  useEffect(() => {
    if (!workspaceActive) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !visibleRef.current) return;
      const mod = event.ctrlKey || event.metaKey; const key = event.key.toLocaleLowerCase();
      if (event.key === 'Escape') { setContext(null); if (!busy) { setDialog(null); setOverlay(null); } return; }
      if (dialog || overlay || busy) return;
      if (archiveMode && mod && (key === 'e' || key === 's')) { event.preventDefault(); return; }
      if (mod && key === 'o') { event.preventDefault(); showQuick(); }
      else if (mod && key === 'g') { event.preventDefault(); setOverlay('graph'); }
      else if (mod && key === 'e' && note) { event.preventDefault(); toggleEdit(); }
      else if (mod && key === 's' && note) { event.preventDefault(); save(); }
      else if (event.altKey && key === 'n') { event.preventDefault(); newNote(); }
      else if (mod && event.shiftKey && key === 'f') { event.preventDefault(); setArchiveMode(false); setPane('search'); setLeft(true); searchInput.current?.focus(); }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  const relationTargets = useMemo(() => articles.map(article => effective.find(item => item.article_id === article.article_id) ?? article), [articles, effective]);
  const outgoingLinks = note ? outgoingRelations(note, relationTargets) : [];
  const outgoing = note ? [...outgoingLinks.map(item => item.article.title), ...wikiLinks(note.body).filter(title => !outgoingLinks.some(item => item.article.title.trim().toLocaleLowerCase() === title.trim().toLocaleLowerCase()))] : [];
  const backlinks = note ? incomingRelations(note, effective) : [];
  const outline = note ? headings(stripKbAttachmentReferences(note.body, note.attachments)) : [];
  const searchResults = useMemo(() => searchArticles(effective, folders, query), [effective, folders, query]);
  const archiveResults = useMemo(() => searchArchivedArticles(archive, archiveQuery), [archive, archiveQuery]);
  const archivedNote = archiveResults.find(article => article.article_id === archiveSelection);
  const archiveTerms = archiveQuery.trim().split(/\s+/).filter(Boolean);
  const deletionDate = (article: KbArticle) => article.deleted_at && Number.isFinite(Date.parse(article.deleted_at)) ? date(article.deleted_at) : 'Дата удаления неизвестна';
  const terms = searchQuery(query).terms;
  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    effective.forEach(article => tagsOf(article.body).forEach(tag => counts.set(tag, (counts.get(tag) ?? 0) + 1)));
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'));
  }, [effective]);
  const attachments = [...(note?.attachments ?? []), ...(draft?.pending ?? []).map(item => ({ attachment_id: item.id, file_name: item.file.name, mime_type: item.file.type, size_bytes: item.file.size }))];
  const openContext = (event: React.MouseEvent<HTMLElement>, target: { note?: string; folder?: string } = {}, toolbar = false) => {
    event.preventDefault(); event.stopPropagation();
    if (locked.current || !visibleRef.current || !alive.current) return;
    const anchor = toolbar || event.clientX === 0 && event.clientY === 0 ? event.currentTarget.getBoundingClientRect() : undefined;
    setContext({ x: event.clientX, y: event.clientY, anchor, trigger: event.currentTarget, ...target });
  };
  const tree = (parent: string | null, depth = 0, seen = new Set<string>()): ReactNode => {
    if (depth > 50) return null;
    return <>{folders.filter(folder => folder.parent_id === parent && !seen.has(folder.folder_id)).sort((a, b) => a.name.localeCompare(b.name, 'ru')).map(folder => {
      const open = !collapsed.has(folder.folder_id);
      return <div key={folder.folder_id}><button className={`kbw-row kbw-folder ${dropTarget === folder.folder_id ? 'is-over' : ''}`} style={{ '--depth': depth } as CSSProperties} aria-expanded={open} draggable={!busy} onDragStart={event => { event.stopPropagation(); setDragging({ kind: 'folder', id: folder.folder_id }); event.dataTransfer.setData('text/plain', folder.folder_id); event.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { setDragging(null); setDropTarget(null); }} onDragOver={event => { if (dragging) { event.preventDefault(); event.stopPropagation(); setDropTarget(folder.folder_id); } }} onDrop={event => drop(event, folder.folder_id)} onContextMenu={event => openContext(event, { folder: folder.folder_id })} onClick={() => setCollapsed(current => { const next = new Set(current); if (next.has(folder.folder_id)) next.delete(folder.folder_id); else next.add(folder.folder_id); return next; })}><Icon name="chevron" open={open} /><span>{folder.name}</span></button>{open && tree(folder.folder_id, depth + 1, new Set([...seen, folder.folder_id]))}</div>;
    })}{effective.filter(article => article.folder_id === parent || parent === null && article.folder_id && !folders.some(folder => folder.folder_id === article.folder_id)).sort((a, b) => a.title.localeCompare(b.title, 'ru')).map(article => <button key={article.article_id} className={`kbw-row ${article.article_id === active ? 'is-active' : ''} ${dragging?.id === article.article_id ? 'is-dragging' : ''}`} style={{ '--depth': depth } as CSSProperties} draggable={!busy} onDragStart={event => { if (locked.current) { event.preventDefault(); return; } setDragging({ kind: 'note', id: article.article_id }); event.dataTransfer.setData('text/plain', article.article_id); event.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { setDragging(null); setDropTarget(null); }} onClick={() => go(article.article_id)} onContextMenu={event => openContext(event, { note: article.article_id })}>{article.title}{drafts[article.article_id] && <span className="kbw-draft-dot" title="Черновик">•</span>}</button>)}</>;
  };
  const contextNote = effective.find(article => article.article_id === context?.note);
  const contextFolder = folders.find(folder => folder.folder_id === context?.folder);
  const errorBanner = error && <div className="kbw-error" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Скрыть ошибку">×</button></div>;
  const closeOverlay = () => { if (!busy) { setOverlay(null); setDialog(null); } };

  if (!workspaceActive) return null;

  return <div ref={root} className="kbw" aria-label="База знаний" aria-busy={loading || busy}>
    <div className="kbw-workspace">
      <nav className="kbw-ribbon" aria-label="Инструменты базы знаний">
        <IconButton icon="panelL" label="Боковая панель" onClick={() => setLeft(value => !value)} selected={left} />
        <IconButton icon="filePlus" label="Новая заметка (Alt+N)" onClick={() => newNote()} disabled={busy || loading} />
        <IconButton icon="search" label="Быстрый переход (Ctrl+O)" onClick={showQuick} />
        <IconButton icon="graph" label="Граф связей (Ctrl+G)" onClick={() => setOverlay('graph')} />
        <div className="kbw-spacer" />
        <IconButton icon="trash" label="Недавно удалённые" selected={archiveMode} disabled={busy} onClick={() => archiveMode ? setArchiveMode(false) : showArchive()} />
      </nav>
      {left && !archiveMode && <aside className="kbw-left" aria-label="Проводник">
        <div className="kbw-left-tabs">{(['files', 'search', 'tags'] as const).map((value, index) => <IconButton key={value} icon={(['folder', 'search', 'tag'] as const)[index]} label={['Файлы', 'Поиск', 'Теги'][index]} selected={pane === value} onClick={() => setPane(value)} />)}<div className="kbw-spacer" />{pane === 'files' && <><IconButton icon="filePlus" label="Новая заметка" onClick={() => newNote()} disabled={busy || loading} /><IconButton icon="folderPlus" label="Новая папка" onClick={() => newFolder()} disabled={busy || loading} /><IconButton icon="upload" label="Импорт заметок" onClick={() => setImportOpen(true)} disabled={busy || loading} /></>}</div>
        <div className="kbw-left-body">{pane === 'files' ? <div className="kbw-tree" onContextMenu={event => openContext(event)} onDragOver={event => { if (dragging) { event.preventDefault(); setDropTarget(null); } }} onDrop={event => drop(event, null)}>{tree(null)}{!effective.length && !folders.length && <div className="kbw-hint">{loading ? 'Загрузка…' : 'Пока нет заметок'}</div>}{dragging && <div className="kbw-root-drop">Переместить в корень</div>}</div> : pane === 'search' ? <><div className="kbw-search-input"><input ref={searchInput} aria-label="Поиск по базе" placeholder="Поиск по базе…" value={query} onChange={event => setQuery(event.target.value)} /></div><div className="kbw-hint">Фильтры: <b>tag:возврат</b>, <b>path:автоответы</b></div>{query.trim() ? <><div className="kbw-hint">Найдено: {searchResults.length}</div>{searchResults.map(article => {
          const snippet = stripKbAttachmentReferences(article.body, article.attachments).split('\n').find(line => terms.some(term => line.toLocaleLowerCase().includes(term))) ?? '';
          return <button className="kbw-search-result" key={article.article_id} onClick={() => go(article.article_id)} onContextMenu={event => openContext(event, { note: article.article_id })}><b><Highlight text={article.title} terms={terms} /></b><span className="kbw-path"><Highlight text={folderPath(folders, article.folder_id).join(' / ') || 'Корень'} terms={searchQuery(query).paths} /></span>{snippet && <small><Highlight text={snippet.slice(0, 180)} terms={terms} /></small>}</button>;
        })}</> : <div className="kbw-hint">Введите слово или фразу. Ищем в названиях и тексте заметок.</div>}</> : allTags.length ? allTags.map(([tag, count]) => <button className="kbw-tag-row" key={tag} onClick={() => tagSearch(tag)}><span className="kbw-link">#{tag}</span><em>{count}</em></button>) : <div className="kbw-hint">Тегов пока нет. Напишите #тег в тексте заметки.</div>}</div>
      </aside>}
      <section className="kbw-main">
        <div className="kbw-tabs" role="tablist" aria-label="Открытые заметки">{tabs.map(id => {
          const article = effective.find(item => item.article_id === id);
          return article && <div className={`kbw-tab ${id === active && !archiveMode ? 'is-active' : ''}`} key={id}><button role="tab" aria-selected={id === active && !archiveMode} onClick={() => go(id, edit)}>{article.title}{drafts[id] ? ' •' : ''}</button><button className="kbw-tab-close" title="Закрыть вкладку (черновик останется в проводнике)" aria-label={`Закрыть вкладку ${article.title}`} onClick={() => closeTab(id)}><Icon name="x" /></button></div>;
        })}<IconButton icon="plus" label="Добавить заметку" onClick={() => newNote()} disabled={busy || loading} /></div>
        {archiveMode ? <section className="kbw-archive" aria-label="Недавно удалённые" aria-busy={archiveLoading || busy}>
          <header className="kbw-archive-header"><h2>Недавно удалённые</h2><div className="kbw-spacer" /><button className="kbw-button" onClick={() => setArchiveMode(false)}>К заметкам</button><button className="kbw-button" disabled={busy || archiveLoading} onClick={reloadArchive}>Обновить списки</button></header>
          <p className="kbw-archive-retention">Срок хранения — 14 дней после удаления.</p>
          {!dialog && !overlay && errorBanner}
          {message && <div className="kbw-notice" role="status">{message}</div>}
          {restoredId && articles.some(article => article.article_id === restoredId) && <div className="kbw-notice"><button className="kbw-link" onClick={() => go(restoredId)}>Открыть восстановленную заметку</button></div>}
          {busy && <div className="kbw-notice" role="status">Выполняется запрос…</div>}
          {archiveError && <div className="kbw-error" role="alert">{archiveError}</div>}
          <div className="kbw-archive-content">
            <div className="kbw-archive-list">
              <div className="kbw-search-input"><input aria-label="Поиск в недавно удалённых" placeholder="Название, текст, автор удаления, файл…" value={archiveQuery} onChange={event => { setArchiveQuery(event.target.value); setArchiveSelection(null); }} /></div>
              {archiveLoading ? <div className="kbw-hint" role="status">Загрузка недавно удалённых…</div> : archiveError ? <button className="kbw-button" disabled={busy} onClick={reloadArchive}>Повторить загрузку удалённых</button> : <div className="kbw-hint" role="status">{!archive.length ? 'Недавно удалённых заметок нет' : !archiveResults.length ? 'Ничего не найдено' : `Найдено: ${archiveResults.length} · Сначала последние удалённые`}</div>}
              <div role="list" aria-label="Удалённые заметки">{archiveResults.map(article => <div role="listitem" key={article.article_id}><button className={`kbw-search-result ${article.article_id === archivedNote?.article_id ? 'is-active' : ''}`} aria-pressed={article.article_id === archivedNote?.article_id} onClick={() => setArchiveSelection(article.article_id)}><b><Highlight text={article.title} terms={archiveTerms} /></b><small>Удалил: {article.deleted_by || 'Неизвестно'}</small><small>{deletionDate(article)}</small></button></div>)}</div>
            </div>
            <div className="kbw-archive-preview" onDragOver={event => { if (isFileDrag(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'none'; } }} onDrop={event => { if (isFileDrag(event)) { event.preventDefault(); event.stopPropagation(); } }}>
              {archivedNote ? <article className="kbw-page" aria-label="Просмотр удалённой заметки">
                <h3 className="kbw-title">{archivedNote.title}</h3>
                <div className="kbw-hint">Только чтение · Удалил: {archivedNote.deleted_by || 'Неизвестно'} · {deletionDate(archivedNote)}</div>
                <div className="kbw-hint">Папка на сервере: {archivedNote.folder_id ? folderPath(folders, archivedNote.folder_id).join(' / ') || 'Недоступна в текущем списке' : 'Корень'}</div>
                <div className="kbw-editor-actions"><button className="kbw-button" disabled={busy || archiveLoading || !!archiveError} onClick={() => restoreArticle(archivedNote)}>Восстановить заметку</button></div>
                <KnowledgeBaseMarkdown body={archivedNote.body} token={token} attachments={archivedNote.attachments} exists={() => true} onWiki={title => { const target = effective.find(article => article.title.toLocaleLowerCase() === title.toLocaleLowerCase()); if (target) go(target.article_id); else setMessage('Связанная заметка недоступна. Новые заметки из недавно удалённых не создаются.'); }} onTag={tag => { setArchiveQuery(tag); setArchiveSelection(null); }} onTask={() => undefined} onDownload={download} onError={setError} disabled={busy} readOnly />
                <div className="kbw-attachments" aria-label="Файлы удалённой заметки"><div className="kbw-hint">Файлы</div><div className="kbw-attachment-list">{archivedNote.attachments.map(item => <div className="kbw-attachment" key={item.attachment_id}><button className="kbw-attachment-name" title="Скачать" disabled={busy} onClick={() => download(item)}>{item.file_name}<small>{Math.ceil(item.size_bytes / 1024)} КБ</small></button></div>)}</div>{!archivedNote.attachments.length && <div className="kbw-hint">Нет файлов</div>}</div>
              </article> : <div className="kbw-hint">Выберите удалённую заметку для просмотра.</div>}
            </div>
          </div>
        </section> : <>
        <div className="kbw-nav"><div className="kbw-crumb">{note && [...folderPath(folders, note.folder_id), note.title].join(' / ')}</div><div className="kbw-spacer" />{note && <><IconButton icon={edit ? 'book' : 'edit'} label={edit ? 'Режим чтения (Ctrl+E)' : 'Режим правки (Ctrl+E)'} onClick={toggleEdit} disabled={busy || !edit && !!activeForeignLock && !isLocal(note.article_id)} /><IconButton icon="clock" label="История заметки" onClick={showHistory} disabled={busy || isLocal(note.article_id)} /><IconButton icon="more" label="Действия с заметкой" menuId={contextId} expanded={!!context?.anchor && context.note === note.article_id} onClick={event => context ? closeContext() : openContext(event, { note: note.article_id }, true)} disabled={busy} /></>}<IconButton className="kbw-inspector-toggle" icon="panelR" label="Правая панель" onClick={() => setRight(value => !value)} selected={right} /></div>
        {!dialog && !overlay && errorBanner}
        {note && activeForeignLock && !isLocal(note.article_id) && <div className="kbw-lock-banner" role="status" aria-label="Заметка заблокирована">{lockBannerText(activeForeignLock)}</div>}
        {note && liveNote?.id === note.article_id && <div className="kbw-live-note" role="status">{liveNote.text}{draft && isKbDraftDirty(note.article_id, draft, original) ? ' · ваш черновик не изменён' : ''}</div>}
        {(loading || busy) && <div className="kbw-notice" role="status">{loading ? 'Загрузка базы знаний…' : 'Выполняется запрос…'}</div>}
        {!loading && error && !articles.length && <button className="kbw-button" disabled={busy} onClick={() => void run(async () => { await refresh(true); })}>Повторить загрузку</button>}
        {message && <div className="kbw-notice" role="status">{message}</div>}
        {rewrittenNotes.some(id => drafts[id]) && <div className="kbw-notice" role="status">Входящие ссылки обновлены только в локальных черновиках. Проверьте и сохраните каждую заметку: {rewrittenNotes.filter(id => drafts[id]).map(id => <button className="kbw-link" key={id} onClick={() => go(id, true)}>{drafts[id].title} · </button>)}</div>}
        <div className="kbw-doc">{note ? <div className={`kbw-page ${fileDragOver && edit && !busy && workspaceActive && !dialog && !overlay ? 'file-drag-over' : ''} ${filePasteFeedback && edit && workspaceActive ? 'file-paste-feedback' : ''}`} onPaste={event => {
          if (event.defaultPrevented || !canEdit(note.article_id) || dialog || overlay) return;
          const files = clipboardFiles(event.clipboardData);
          if (!files.length) return;
          event.preventDefault(); event.stopPropagation();
          setFilePasteFeedback(value => value + 1); upload(files);
        }} onDragEnter={event => {
          if (!isFileDrag(event)) return;
          event.preventDefault();
          fileDragDepth.current++;
          if (canEdit(note.article_id) && !dialog && !overlay) setFileDragOver(true);
        }} onDragOver={event => {
          if (!isFileDrag(event)) return;
          event.preventDefault();
          const allowed = canEdit(note.article_id) && !dialog && !overlay;
          event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
          setFileDragOver(allowed);
        }} onDragLeave={event => {
          if (event.relatedTarget instanceof Node) {
            if (!event.currentTarget.contains(event.relatedTarget)) clearFileDrag();
            else fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
          } else if (--fileDragDepth.current <= 0) clearFileDrag();
        }} onDrop={event => {
          clearFileDrag();
          if (!isFileDrag(event) || event.defaultPrevented) return;
          event.preventDefault(); event.stopPropagation();
          if (!canEdit(note.article_id) || dialog || overlay) return;
          upload(clipboardFiles(event.dataTransfer));
        }}>
          <input ref={titleInput} className="kbw-title" aria-label="Название заметки" placeholder="Название заметки" maxLength={200} spellCheck={false} value={note.title} readOnly={!edit} disabled={busy} onChange={event => editDraft(note.article_id, { title: event.target.value })} onKeyDown={event => { if (event.key === 'Enter' && canEdit(note.article_id)) { requestAnimationFrame(() => { if (visibleRef.current && selectedRef.current === note.article_id) source.current?.focus(); }); } }} />
          <div className="kbw-properties"><button className="kbw-properties-heading" aria-expanded={properties} onClick={() => setProperties(value => !value)}><Icon name="chevron" open={properties} />Свойства</button>{properties && <>
            <div className="kbw-property"><span className="kbw-property-key"><Icon name="folder" />Папка</span><button className="kbw-property-value" disabled={busy} title="Перемещение сохраняется сразу; текст черновика не сохраняется" onClick={() => askMove('note', note.article_id, note.folder_id)}>{folderPath(folders, note.folder_id).join(' / ') || 'Корень'}</button></div>
            <div className="kbw-property"><span className="kbw-property-key"><Icon name="user" />Создал</span><span className="kbw-property-value">{note.created_by && <i className="kbw-avatar">{note.created_by[0]}</i>}{note.created_by || '—'}<span className="kbw-when">· {date(note.created_at)}</span></span></div>
            <div className="kbw-property"><span className="kbw-property-key"><Icon name="clock" />Изменил</span><span className="kbw-property-value">{note.updated_by && <i className="kbw-avatar kbw-avatar-alt">{note.updated_by[0]}</i>}{note.updated_by || '—'}<span className="kbw-when">· {date(note.updated_at)}</span></span></div>
            <div className="kbw-property"><span className="kbw-property-key"><Icon name="tag" />Теги</span><span className="kbw-property-value">{tagsOf(note.body).map(tag => <button className="kbw-pill" key={tag} onClick={() => tagSearch(tag)}>{tag}</button>)}{!tagsOf(note.body).length && <span className="kbw-when">нет</span>}</span></div>
          </>}</div>
          {edit && <div className="kbw-editor-actions"><button className="kbw-button kbw-primary" disabled={busy || !note.title.trim() || !note.body.trim()} onClick={save}>Сохранить</button><button className="kbw-button" disabled={busy} onClick={cancel}>Отмена</button>{dirty && <span className="kbw-muted">Несохранённый черновик</span>}</div>}
          {edit ? <textarea ref={source} className="kbw-source" aria-label="Исходный текст заметки" spellCheck={false} value={note.body} placeholder="Начните писать. Ссылка на другую заметку — [[Название]], тег — #тег" disabled={busy} onChange={event => editDraft(note.article_id, { body: event.target.value })} onSelect={event => { selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }} onKeyDown={event => {
            const element = event.currentTarget; const start = element.selectionStart; const end = element.selectionEnd;
            selection.current = { start, end };
            if (event.key === 'Tab') { event.preventDefault(); insert(note.article_id, '  '); }
            if ((event.ctrlKey || event.metaKey) && ['b', 'i'].includes(event.key.toLocaleLowerCase())) { event.preventDefault(); const marker = event.key.toLocaleLowerCase() === 'b' ? '**' : '*'; const text = marker + note.body.slice(start, end) + marker; insert(note.article_id, text, { start, end }, start === end ? marker.length : text.length); }
            if (event.key === 'Enter' && !event.shiftKey && start === end) {
              const lineStart = note.body.lastIndexOf('\n', start - 1) + 1; const line = note.body.slice(lineStart, start); const match = line.match(/^(\s*)([-*]|(\d+)\.)\s(\[[ xX]\]\s)?/);
              if (match) { event.preventDefault(); if (line.length === match[0].length) insert(note.article_id, '', { start: lineStart, end: start }); else insert(note.article_id, '\n' + match[1] + (match[3] ? `${Number(match[3]) + 1}. ` : `${match[2]} `) + (match[4] ? '[ ] ' : '')); }
            }
          }} /> : <KnowledgeBaseMarkdown body={note.body} token={token} attachments={attachments} pending={draft?.pending} exists={title => effective.some(article => article.title.toLocaleLowerCase() === title.toLocaleLowerCase())} onWiki={openTitle} onTag={tagSearch} onTask={(line, checked) => { const lines = note.body.split('\n'); lines[line] = lines[line].replace(/\[([ xX])\]/, checked ? '[x]' : '[ ]'); editDraft(note.article_id, { body: lines.join('\n') }); }} onDownload={download} onError={setError} disabled={busy} readOnly />}
          <div className="kbw-attachments" tabIndex={0} aria-label="Вложения заметки"><div className="kbw-attachment-list">{attachments.map(item => <div className="kbw-attachment" key={item.attachment_id}><button className="kbw-attachment-name" title="Скачать" disabled={busy} onClick={() => download(item)}>{item.file_name}<small>{Math.ceil(item.size_bytes / 1024)} КБ</small></button>{edit && <button title="Удалить вложение" aria-label={`Удалить вложение ${item.file_name}`} disabled={busy} onClick={() => removeAttachment(item)}><Icon name="x" /></button>}</div>)}</div>{edit && <><button className="kbw-upload" disabled={busy} onClick={() => fileInput.current?.click()}>Прикрепить файлы · выберите, перетащите или вставьте (Ctrl+V)</button><input ref={fileInput} type="file" multiple hidden disabled={busy} onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} /></>}</div>
        </div> : <div className="kbw-empty"><div><b>Нет открытой заметки</b><button className="kbw-link" onClick={() => newNote()} disabled={busy || loading}>Создать заметку</button> <kbd>Alt+N</kbd><br /><button className="kbw-link" onClick={showQuick}>Открыть заметку</button> <kbd>Ctrl+O</kbd><br /><button className="kbw-link" onClick={() => setOverlay('graph')}>Граф связей</button> <kbd>Ctrl+G</kbd></div></div>}</div>
        </>}
      </section>
      {right && !archiveMode && <aside className="kbw-right" aria-label="Связи и структура">{note ? <><section className="kbw-right-section"><div className="kbw-right-heading"><span>Обратные ссылки</span><span>{backlinks.length}</span></div>{backlinks.map(article => <button className="kbw-related" key={article.article_id} onClick={() => go(article.article_id)}><Icon name="file" /><span>{article.title}</span></button>)}{!backlinks.length && <div className="kbw-muted">Сюда никто не ссылается</div>}</section><section className="kbw-right-section"><div className="kbw-right-heading"><span>Исходящие ссылки</span><span>{outgoing.length}</span></div>{outgoing.map(title => <button className={`kbw-related ${effective.some(article => article.title.toLocaleLowerCase() === title.toLocaleLowerCase()) ? '' : 'kbw-missing'}`} key={title} onClick={() => openTitle(title)}><Icon name="link" /><span>{title}</span></button>)}{!outgoing.length && <div className="kbw-muted">Ссылок нет. Добавьте [[Название]]</div>}</section><section className="kbw-right-section"><div className="kbw-right-heading"><span>Структура</span><span>{outline.length}</span></div>{outline.map(heading => <button className="kbw-outline" key={heading.line} style={{ '--level': heading.level - 1 } as CSSProperties} onClick={() => { setEdit(false); requestAnimationFrame(() => { if (visibleRef.current && selectedRef.current === note.article_id) root.current?.querySelector(`#kbw-heading-${heading.line}`)?.scrollIntoView({ block: 'start', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }); }}>{heading.title}</button>)}{!outline.length && <div className="kbw-muted">Заголовков нет</div>}</section></> : <div className="kbw-right-empty">Откройте заметку, чтобы увидеть связи и структуру.</div>}</aside>}
    </div>
    <div className="kbw-status">{hasDrafts && <span className="kbw-status-draft">Черновики хранятся до перезагрузки или выхода из аккаунта</span>}<div className="kbw-spacer" />{note && !archiveMode && <><span>{backlinks.length} обр. ссылок</span><span>{note.body.trim().split(/\s+/).filter(Boolean).length} слов</span><span>{note.body.length} симв.</span></>}</div>
    {context && <ContextMenu context={context} id={contextId} onClose={closeContext}>{contextNote ? <><button role="menuitem" autoFocus onClick={() => go(contextNote.article_id)}>Открыть</button><button role="menuitem" onClick={() => { go(contextNote.article_id, true); requestAnimationFrame(() => { if (visibleRef.current && selectedRef.current === contextNote.article_id) { titleInput.current?.focus(); titleInput.current?.select(); } }); }}>Переименовать</button><button role="menuitem" onClick={() => duplicateNote(contextNote)}>Дублировать</button><button role="menuitem" disabled={busy} onClick={() => askMove('note', contextNote.article_id, contextNote.folder_id)}>Переместить…</button><hr /><button role="menuitem" className="kbw-danger-text" disabled={busy || archiveMode} onClick={() => deleteNote(contextNote)}>Удалить</button></> : contextFolder ? <><button role="menuitem" autoFocus onClick={() => { newNote(contextFolder.folder_id); setContext(null); }}>Новая заметка</button><button role="menuitem" onClick={() => newFolder(contextFolder.folder_id)}>Новая папка</button><button role="menuitem" onClick={() => renameFolder(contextFolder)}>Переименовать</button><button role="menuitem" onClick={() => askMove('folder', contextFolder.folder_id, contextFolder.parent_id)}>Переместить…</button><hr /><button role="menuitem" className="kbw-danger-text" onClick={() => deleteFolder(contextFolder)}>Удалить папку</button></> : <><button role="menuitem" autoFocus onClick={() => { newNote(); setContext(null); }}>Новая заметка</button><button role="menuitem" onClick={() => newFolder()}>Новая папка</button></>}</ContextMenu>}
    {dialog && <Modal title={dialog.title} onClose={closeOverlay}><form className="kbw-dialog" onSubmit={event => { event.preventDefault(); if (locked.current) return; void run(async () => { await dialog.run(dialogValue.trim()); setDialog(null); }); }}>{dialog.text && <p>{dialog.text}</p>}{dialog.destination !== undefined ? <label>Папка назначения<select autoFocus value={dialogValue} onChange={event => setDialogValue(event.target.value)} disabled={busy}><option value="">Корень</option>{folders.filter(folder => !dialog.excludeFolder || canMoveFolder(folders, dialog.excludeFolder, folder.folder_id)).map(folder => <option key={folder.folder_id} value={folder.folder_id}>{folderPath(folders, folder.folder_id).join(' / ')}</option>)}</select></label> : dialog.value !== undefined && <input autoFocus aria-label={dialog.title} maxLength={dialog.maxLength} value={dialogValue} disabled={busy} onChange={event => setDialogValue(event.target.value)} />}{errorBanner}{busy && <p role="status">Выполняется запрос…</p>}<div className="kbw-dialog-actions"><button type="button" className="kbw-button" disabled={busy} onClick={closeOverlay}>Отмена</button><button type="submit" className={`kbw-button ${dialog.danger ? 'kbw-danger' : 'kbw-primary'}`} disabled={busy || dialog.value !== undefined && !dialogValue.trim()}>{dialog.accept}</button></div></form></Modal>}
    {!dialog && overlay && <Modal title={overlay === 'quick' ? 'Быстрый переход' : overlay === 'graph' ? 'Граф связей' : 'История заметки'} onClose={closeOverlay} wide={overlay === 'graph'}>{errorBanner}{overlay === 'quick' ? <><div className="kbw-quick-search"><input autoFocus aria-label="Найти или создать заметку" placeholder="Найти или создать заметку…" value={quickQuery} onChange={event => { setQuickQuery(event.target.value); setQuickIndex(0); }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setQuickIndex(value => Math.min(value + 1, quickCount - 1)); } else if (event.key === 'ArrowUp') { event.preventDefault(); setQuickIndex(value => Math.max(0, value - 1)); } else if (event.key === 'Enter') { event.preventDefault(); pickQuick(quickIndex); } }} /></div><div className="kbw-quick-list" role="listbox" aria-label="Заметки">{quickResults.map((article, index) => <button className={`kbw-qi ${index === quickIndex ? 'is-selected' : ''}`} role="option" aria-selected={index === quickIndex} key={article.article_id} onClick={() => pickQuick(index)}><span>{article.title}</span><small>{folderPath(folders, article.folder_id).join(' / ')}</small></button>)}{quickCreate && <button role="option" aria-selected={quickIndex === quickResults.length} className={`kbw-qi ${quickIndex === quickResults.length ? 'is-selected' : ''}`} onClick={() => pickQuick(quickResults.length)}><span>Создать «{quickQuery.trim()}»</span><small>Enter</small></button>}{!quickCount && <div className="kbw-hint">Нет заметок</div>}</div></> : overlay === 'graph' ? <KnowledgeBaseGraph articles={effective} active={active} disabled={busy} onConnect={(from, to) => changeGraphLink(from, to, false)} onRemove={(from, to) => changeGraphLink(from, to, true)} onOpen={id => { go(id); setOverlay(null); }} /> : <div className="kbw-history">{history === null ? <p role="status">{error ? 'История не загружена.' : 'Загрузка истории…'}</p> : visibleHistory(history).length ? visibleHistory(history).map((event, index) => <div key={index}><b>{event.action}</b><span>{event.actor_name || '—'} · {date(event.created_at)}</span>{event.title && <small>{event.title}</small>}</div>) : <p>История пока пуста.</p>}{versions !== null && <section className="kbw-versions" aria-label="Версии"><h3>Версии</h3>{versions.length ? <ul>{versions.map(version => <li key={version.version_id} className="kbw-version"><div className="kbw-version-meta"><b>{version.author_name || 'Неизвестно'}</b><span>{kbMoscowDateTime(version.created_at)}</span><small>{version.title}</small></div><div className="kbw-version-actions"><button type="button" className="kbw-button" aria-expanded={versionPreview === version.version_id} onClick={() => setVersionPreview(value => value === version.version_id ? null : version.version_id)}>Просмотреть</button><button type="button" className="kbw-button" disabled={busy || !!activeForeignLock} onClick={() => restoreVersion(version)}>Восстановить</button></div>{versionPreview === version.version_id && <div className="kbw-version-preview" aria-label={`Версия от ${kbMoscowDateTime(version.created_at)}`}>{note && version.title !== (original?.title ?? note.title) && <p className="kbw-hint">Название: {version.title}</p>}<pre>{version.body}</pre></div>}</li>)}</ul> : <p className="kbw-hint">Предыдущих версий пока нет.</p>}</section>}</div>}</Modal>}
    {importOpen && <KnowledgeBaseImport token={token} folders={folders} onClose={() => setImportOpen(false)} onImported={() => { void run(async () => { await refresh(); }); }} />}
  </div>;
}
