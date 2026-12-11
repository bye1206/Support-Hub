import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import KnowledgeBaseWorkspace from './KnowledgeBaseWorkspace';
import KnowledgeBaseMarkdown from './KnowledgeBaseMarkdown';
import { KB_LIVE_EVENT, KbRequestError, searchArchivedArticles, kbRequest, removeWikiReferences, uniqueDraftTitle, clipboardFiles, stripKbAttachmentReferences, canMoveFolder, folderPath, fuzzyMatch, headings, kbPreferenceKey, readKbPreferences, rewriteWikiReferences, stageWikiRename, safeLink, searchArticles, tagsOf, wikiLinks } from './knowledge-base-model';
import type { KbArticle, KbAttachment, KbFolder } from './knowledge-base-model';

const first: KbArticle = { article_id: 'note-1', title: 'Первый вход', body: '# Начало\n\nПроверить доступ #старт\n\n[[Вторая заметка|Далее]]', folder_id: 'child', is_active: true, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-02T10:00:00Z', created_by: 'Анна', updated_by: 'Игорь', attachments: [] };
const second: KbArticle = { ...first, article_id: 'note-2', title: 'Вторая заметка', body: 'Другая заметка #другое', folder_id: null };
const folders: KbFolder[] = [{ folder_id: 'root', name: 'Старт работы', parent_id: null }, { folder_id: 'child', name: 'Доступ', parent_id: 'root' }];
const attachment: KbAttachment = { attachment_id: 'a1111111-1111-1111-1111-111111111111', file_name: 'image.png', mime_type: 'image/png', size_bytes: 3 };

const deleted: KbArticle = { ...first, article_id: 'deleted-1', title: 'Удалённая инструкция', body: `Архивный текст\n- [ ] Проверка\n[[Нет цели]]\n![image.png](attachment:${attachment.attachment_id})\nattachment:${attachment.attachment_id}`, deleted_at: '2026-11-20T10:00:00Z', deleted_by: 'Мария', attachments: [attachment] };
const olderDeleted: KbArticle = { ...second, article_id: 'deleted-2', title: 'Старая инструкция', deleted_at: '2026-11-19T10:00:00Z', deleted_by: null };

function setupNetwork(initial: KbArticle[] = [first, second], deletedNotes: KbArticle[] = []) {
  let notes = structuredClone(initial);
  let archived = structuredClone(deletedNotes);
  let archiveFailure = 0;
  let restoreFailure = 0;
  let liveFailure = false;
  let directories = structuredClone(folders);
  let failSave = false;
  let failUpload = false;
  const calls: { path: string; method: string; init?: RequestInit }[] = [];
  const lockCalls: { path: string; method: string; init?: RequestInit }[] = [];
  let lockConflict: { operator_name: string; acquired_at: string } | null = null;
  let versions: { version_id: string; title: string; body: string; folder_id: string | null; author_name: string | null; created_at: string }[] = [];
  const respond = (value: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace('/api/v1/admin/kb', '');
    const method = init?.method ?? 'GET';
    if (path.endsWith('/lock')) {
      lockCalls.push({ path, method, init });
      if (method === 'DELETE') return respond(null, 204);
      if (lockConflict) return respond({ error: { message: `Заметку редактирует ${lockConflict.operator_name} · с 13:05. Дождитесь окончания правки.` } }, 409);
      return respond({ operator_id: 'me', operator_name: 'Я', acquired_at: '2026-12-01T10:00:00Z', expires_at: '2099-01-01T00:00:00Z', held_by_me: true });
    }
    calls.push({ path, method, init });
    if (path.endsWith('/versions') && method === 'GET') return respond({ versions });
    if (path.includes('/versions/') && path.endsWith('/restore') && method === 'POST') {
      const [, id, , versionId] = path.split('/');
      const version = versions.find(item => item.version_id === versionId);
      const current = notes.find(note => note.article_id === id);
      if (!version || !current) return respond({ error: { message: 'Версия не найдена' } }, 404);
      versions = [{ version_id: `v-${versions.length + 10}`, title: current.title, body: current.body, folder_id: current.folder_id, author_name: current.updated_by, created_at: '2026-12-01T09:00:00Z' }, ...versions.filter(item => item !== version)].slice(0, 3);
      notes = notes.map(note => note.article_id === id ? { ...note, title: version.title, body: version.body, updated_at: '2026-12-01T12:00:00Z', updated_by: 'Я' } : note);
      return respond(notes.find(note => note.article_id === id));
    }
    if (path.includes('/links')) {
      const [, id, , target] = path.split('/');
      if (method === 'POST') {
        const payload = JSON.parse(String(init?.body));
        notes = notes.map(note => note.article_id === id ? { ...note, links: [...new Set([...(note.links ?? []), payload.target_id])] } : note);
        return respond({ article_id: id, links: notes.find(note => note.article_id === id)?.links ?? [], created: true }, 201);
      }
      if (method === 'DELETE') {
        const source = notes.find(note => note.article_id === id);
        if (!source?.links?.includes(target)) return respond({ error: { message: 'Такой отдельной связи нет.' } }, 404);
        notes = notes.map(note => note.article_id === id ? { ...note, links: (note.links ?? []).filter(item => item !== target) } : note);
        return respond({ article_id: id, links: notes.find(note => note.article_id === id)?.links ?? [] });
      }
    }
    if (path === '/archive' && method === 'GET') return archiveFailure ? respond({ detail: 'Архив недоступен' }, archiveFailure) : respond({ articles: archived });
    if (path.endsWith('/restore') && method === 'POST') {
      if (restoreFailure) return respond({ detail: 'Восстановление отклонено' }, restoreFailure);
      const id = path.split('/')[1];
      const article = archived.find(note => note.article_id === id);
      if (!article) return respond({ detail: 'Article is not in the archive' }, 404);
      const restored = { ...article, deleted_at: null, deleted_by: null };
      archived = archived.filter(note => note.article_id !== id);
      notes.push(restored);
      return respond(restored);
    }
    if (path.endsWith('/file')) return new Response('png', { headers: { 'Content-Type': 'image/png' } });
    if (path === '/folders' && method === 'GET') return respond({ folders: directories });
    if (path === '/folders' && method === 'POST') {
      const payload = JSON.parse(String(init?.body));
      const folder = { folder_id: 'new-folder', ...payload }; directories.push(folder); return respond(folder, 201);
    }
    if (path.startsWith('/folders/') && method === 'PUT') {
      const id = path.split('/')[2]; const payload = JSON.parse(String(init?.body));
      directories = directories.map(folder => folder.folder_id === id ? { ...folder, ...payload } : folder);
      return respond(directories.find(folder => folder.folder_id === id));
    }
    if (path.endsWith('/history')) return respond({ events: [{ action: 'Создана', actor_name: 'Анна', created_at: first.created_at, title: first.title }, { action: 'kb.attachment_added', actor_name: 'Анна', created_at: first.created_at, title: 'SYSTEM_ATTACHMENT' }, { action: 'kb.updated', actor_name: 'Игорь', created_at: first.updated_at, title: first.title }, { action: 'kb.deleted', actor_name: 'Мария', created_at: first.updated_at, title: null }, { action: 'Восстановлена', actor_name: 'Мария', created_at: first.updated_at, title: null }, { action: 'kb.folder_created', actor_name: null, created_at: first.updated_at, title: 'SYSTEM_FOLDER' }] });
    if (path.endsWith('/attachments') && method === 'POST') {
      if (failUpload) return respond({ error: { message: 'Загрузка отклонена' } }, 500);
      const id = path.split('/')[1];
      const file = (init?.body as FormData).get('file') as File;
      const count = calls.filter(call => call.path.endsWith('/attachments') && call.method === 'POST').length;
      const uploaded = { ...attachment, attachment_id: count === 1 ? attachment.attachment_id : `a1111111-1111-1111-1111-${String(count).padStart(12, '0')}`, file_name: file.name, mime_type: file.type, size_bytes: file.size };
      notes = notes.map(note => note.article_id === id ? { ...note, attachments: [...note.attachments, uploaded] } : note);
      return respond(uploaded);
    }
    if (!path && method === 'GET') return liveFailure ? respond({ detail: 'База недоступна' }, 503) : respond({ articles: notes });
    if (!path && method === 'POST') {
      const payload = JSON.parse(String(init?.body));
      const article = { ...first, ...payload, article_id: 'created-note', attachments: [] }; notes.push(article); return respond(article, 201);
    }
    if (method === 'PUT') {
      if (failSave) return respond({ error: { message: 'Сохранение отклонено' } }, 500);
      const { expected_updated_at: _expected, ...payload } = JSON.parse(String(init?.body)); const id = path.slice(1);
      void _expected;
      notes = notes.map(note => note.article_id === id ? { ...note, ...payload } : note);
      return respond({ ...notes.find(note => note.article_id === id), attachments: [] });
    }
    if (method === 'DELETE') {
      const target = notes.find(note => note.article_id === path.slice(1));
      if (target) archived.push({ ...target, deleted_at: '2026-11-30T10:00:00Z', deleted_by: 'Оператор' });
      notes = notes.filter(note => note.article_id !== path.slice(1));
      return respond(null, 204);
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, lockCalls, fetchMock, setLockConflict: (value: { operator_name: string; acquired_at: string } | null) => { lockConflict = value; }, setVersions: (value: typeof versions) => { versions = value; }, setNotes: (value: KbArticle[]) => { notes = structuredClone(value); }, notes: () => notes, archived: () => archived, failArchive: (status: number) => { archiveFailure = status; }, failRestore: (status: number) => { restoreFailure = status; }, failLive: (value: boolean) => { liveFailure = value; }, failSave: (value: boolean) => { failSave = value; }, failUpload: (value: boolean) => { failUpload = value; } };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  URL.createObjectURL = vi.fn(() => 'blob:kb-image');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openWorkspace() {
  render(<KnowledgeBaseWorkspace token="real-token" />);
  await screen.findByDisplayValue(first.title);
}
function editor() { return screen.getByLabelText('Исходный текст заметки') as HTMLTextAreaElement; }

const markdownProps = { token: 'real-token', attachments: [], exists: () => false, onWiki: vi.fn(), onTag: vi.fn(), onTask: vi.fn(), onDownload: vi.fn(), onError: vi.fn() };

function warnsOnUnload() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}
function graphNode(title: string) { return within(screen.getByRole('dialog')).getByRole('button', { name: `Заметка ${title}` }); }
function connectGraph(from: string, to: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Соединить заметки' }));
  fireEvent.click(graphNode(from)); fireEvent.click(graphNode(to));
}

describe('knowledge base menus and soft deletion', () => {
  const row = (title: string) => within(screen.getByLabelText('Проводник')).getByRole('button', { name: title });
  const requestDelete = (title: string) => {
    fireEvent.contextMenu(row(title), { clientX: 140, clientY: 180 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
  };
  const confirmDelete = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));

  it.each([
    { width: 1600, height: 900, right: true, x: 1080, y: 110, w: 220, h: 220, left: 890, top: 142 },
    { width: 1600, height: 900, right: false, x: 1390, y: 110, w: 260, h: 240, left: 1160, top: 142 },
    { width: 390, height: 400, right: false, x: 340, y: 350, w: 220, h: 240, left: 150, top: 106 },
    { width: 320, height: 240, right: true, x: 5, y: 5, w: 304, h: 224, left: 8, top: 8 },
  ])('anchors measured menu to the actual toolbar rect: %j', async ({ width, height, right, x, y, w, h, left, top }) => {
    vi.stubGlobal('innerWidth', width); vi.stubGlobal('innerHeight', height);
    setupNetwork(); await openWorkspace();
    if (!right) fireEvent.click(screen.getByRole('button', { name: 'Правая панель' }));
    const trigger = screen.getByRole('button', { name: 'Действия с заметкой' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, y, 30, 28));
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'menu' ? new DOMRect(0, 0, w, h) : originalRect.call(this);
    });
    fireEvent.click(trigger, { clientX: 1, clientY: 1 });
    const menu = screen.getByRole('menu');
    expect(menu.style.left).toBe(`${left}px`); expect(menu.style.top).toBe(`${top}px`);
    expect(left + w).toBeLessThanOrEqual(width - 8); expect(top + h).toBeLessThanOrEqual(height - 8);
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Открыть' }));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Удалить' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('uses measured pointer placement too and dismisses on outside click, focus, scroll and resize', async () => {
    vi.stubGlobal('innerWidth', 500); vi.stubGlobal('innerHeight', 400);
    setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Боковая панель' }));
    const trigger = row(first.title);
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'menu' ? new DOMRect(0, 0, 220, 210) : originalRect.call(this);
    });
    for (const [x, y, left, top] of [[100, 120, 100, 120], [490, 390, 270, 180], [1, 1, 8, 8]]) {
      fireEvent.contextMenu(trigger, { clientX: x, clientY: y });
      expect(screen.getByRole('menu').style.left).toBe(`${left}px`);
      expect(screen.getByRole('menu').style.top).toBe(`${top}px`);
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(trigger);
    }
    for (const dismiss of [() => fireEvent.scroll(window), () => fireEvent.scroll(document.querySelector('.kbw-doc')!), () => fireEvent.resize(window)]) {
      fireEvent.contextMenu(trigger, { clientX: 100, clientY: 120 });
      dismiss();
      expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(trigger);
    }
    fireEvent.contextMenu(trigger, { clientX: 100, clientY: 120 });
    const outside = screen.getByRole('button', { name: 'Новая заметка (Alt+N)' });
    act(() => outside.focus());
    expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(outside);
  });

  it('cancels read-mode deletion without mutations, then archives saved text and attachments and selects an adjacent tab', async () => {
    const network = setupNetwork([{ ...first, attachments: [attachment] }, second]); await openWorkspace();
    fireEvent.click(row(second.title));
    fireEvent.click(screen.getByRole('tab', { name: first.title }));
    requestDelete(first.title);
    expect(screen.getByRole('dialog').textContent).toContain('Сохранённый текст и вложения останутся на сервере.');
    expect(screen.getByRole('dialog').textContent).not.toContain('Несохранённые изменения');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Отмена' }));
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(document.activeElement).toBe(row(first.title));
    requestDelete(first.title); confirmDelete();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
    expect(screen.getByRole('tab', { name: second.title }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: first.title })).toBeNull();
    expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
    expect(network.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['DELETE', '/note-1']]);
    expect(network.archived()[0]).toMatchObject({ body: first.body, attachments: [attachment] });
    fireEvent.click(screen.getByRole('button', { name: 'Недавно удалённые' }));
    const archived = await screen.findByRole('list', { name: 'Удалённые заметки' });
    await waitFor(() => expect(archived.textContent).toContain(first.title));
    expect(screen.getByText('Срок хранения — 14 дней после удаления.').textContent).toBe('Срок хранения — 14 дней после удаления.');
    expect(screen.queryByRole('button', { name: /навсегда|окончательно/i })).toBeNull();
  });

  it.each(['read', 'edit'])('keeps a non-active note context menu and deletion dialog stable in StrictMode (%s)', async mode => {
    const network = setupNetwork();
    render(<StrictMode><main tabIndex={-1} aria-label="Рабочая область приложения"><KnowledgeBaseWorkspace token="real-token" /></main></StrictMode>);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Активный несохранённый текст' } });
    if (mode === 'read') fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    const trigger = row(second.title);
    const assertActiveDraft = () => {
      expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(first.title);
      expect(screen.getByRole('tab', { name: `${first.title} •` }).getAttribute('aria-selected')).toBe('true');
      expect(screen.queryByRole('tab', { name: second.title })).toBeNull();
      if (mode === 'edit') expect(editor().value).toBe('Активный несохранённый текст');
      else {
        expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
        expect(screen.getByText('Активный несохранённый текст')).toBeTruthy();
      }
      expect(warnsOnUnload()).toBe(true);
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      act(() => screen.getByRole('main').focus());
      fireEvent.mouseDown(trigger, { button: 2 });
      act(() => trigger.focus());
      fireEvent.mouseUp(trigger, { button: 2 });
      fireEvent.contextMenu(trigger, { button: 2, clientX: 140, clientY: 180 });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      const menu = screen.getByRole('menu');
      expect(menu.contains(document.activeElement)).toBe(true);
      assertActiveDraft();
      const remove = within(menu).getByRole('menuitem', { name: 'Удалить' });
      fireEvent.mouseDown(remove); act(() => remove.focus()); fireEvent.mouseUp(remove); fireEvent.click(remove);
      const dialog = screen.getByRole('dialog', { name: 'Удалить заметку?' });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(screen.queryByRole('menu')).toBeNull();
      assertActiveDraft();
      expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
      if (attempt < 2) {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(document.activeElement).toBe(trigger);
        assertActiveDraft();
      } else {
        const form = dialog.querySelector('form')!;
        fireEvent.submit(form); fireEvent.submit(form);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        assertActiveDraft();
      }
    }
    expect(network.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['DELETE', '/note-2']]);
    expect(network.notes()[0].body).toBe(first.body);
    expect(network.archived()[0].body).toBe(second.body);
  });

  it('deletes a different dirty target without losing the active draft or edit mode', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(row(second.title)); fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Несохранённая цель' } });
    fireEvent.click(screen.getByRole('tab', { name: first.title }));
    fireEvent.change(editor(), { target: { value: 'Мой активный черновик' } });
    requestDelete(`${second.title}•`);
    expect(screen.getByRole('dialog').textContent).toContain('Несохранённые изменения и ещё не загруженные файлы только этой заметки будут потеряны');
    confirmDelete();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(editor().value).toBe('Мой активный черновик');
    expect(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: `${first.title} •` }).getAttribute('aria-selected')).toBe('true');
    expect(warnsOnUnload()).toBe(true);
    expect(network.archived()[0].body).toBe(second.body);
    expect(network.notes()[0].body).toBe(first.body);
    expect(network.calls.filter(call => call.method !== 'GET').map(call => call.method)).toEqual(['DELETE']);
  });

  it('warns about local drafts and pending files in read mode without sending delete requests', async () => {
    const network = setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    fireEvent.change(editor(), { target: { value: 'Локальный текст' } });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(['file'], 'pending.txt')] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    expect(screen.getByRole('dialog').textContent).toContain('В архив он не попадёт.');
    confirmDelete(); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(warnsOnUnload()).toBe(false);
  });

  it('restores focus after the browser blurs a blank outside click without stealing focus from another control', async () => {
    setupNetwork(); await openWorkspace();
    const trigger = screen.getByRole('button', { name: 'Действия с заметкой' });
    fireEvent.click(trigger); fireEvent.mouseDown(document.body);
    act(() => trigger.blur());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.click(trigger); fireEvent.mouseDown(document.body);
    const outside = screen.getByRole('button', { name: 'Новая заметка (Alt+N)' });
    act(() => outside.focus());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(document.activeElement).toBe(outside);
  });

  it('does not retry a successful delete when refreshing the archive fails', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.failArchive(503);
    requestDelete(first.title); confirmDelete();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('alert').textContent).toContain('повторное удаление не требуется');
    expect(network.archived()).toHaveLength(1);
    expect(network.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
    expect(screen.queryByRole('tab', { name: first.title })).toBeNull();
    network.failArchive(0);
    fireEvent.click(screen.getByRole('button', { name: 'Недавно удалённые' }));
    await waitFor(() => expect(screen.getByRole('list', { name: 'Удалённые заметки' }).textContent).toContain(first.title));
    expect(network.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('ignores completion from a previous actor without updating the new session or fetching its archive', async () => {
    const network = setupNetwork(); const onArticlesChange = vi.fn();
    const { rerender } = render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title);
    let finish!: (value: Response) => void;
    network.fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    requestDelete(first.title); confirmDelete();
    rerender(<KnowledgeBaseWorkspace token="other-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title);
    onArticlesChange.mockClear();
    await act(async () => finish(new Response(null, { status: 204 })));
    expect(onArticlesChange).not.toHaveBeenCalled();
    expect(network.calls.some(call => call.path === '/archive')).toBe(false);
    expect(screen.getByRole('tab', { name: first.title })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('guards duplicate confirmation and leaves a failed deletion available for retry', async () => {
    const network = setupNetwork(); await openWorkspace();
    let rejectDelete!: (reason: Error) => void;
    network.fetchMock.mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectDelete = reject; }));
    requestDelete(first.title);
    const form = screen.getByRole('dialog').querySelector('form')!;
    const calls = network.fetchMock.mock.calls.length;
    fireEvent.submit(form); fireEvent.submit(form);
    expect(network.fetchMock.mock.calls.length).toBe(calls + 1);
    await act(async () => rejectDelete(new Error('Сеть недоступна')));
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain('Повторите попытку');
    expect(network.notes()).toHaveLength(2);
    confirmDelete(); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(network.archived()).toHaveLength(1);
  });

  it.each(['hidden', 'actor'])('does not confirm a stale deletion after the workspace becomes %s', async kind => {
    const network = setupNetwork();
    const { rerender } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title); requestDelete(first.title);
    const staleForm = screen.getByRole('dialog').querySelector('form')!;
    rerender(<KnowledgeBaseWorkspace token={kind === 'actor' ? 'other-token' : 'real-token'} active={kind !== 'hidden'} />);
    fireEvent.submit(staleForm);
    await act(async () => undefined);
    expect(network.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('knowledge base model', () => {
  it('preserves HTTP status separately from server error text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Already restored' }), { status: 409 })));
    const request = kbRequest('token');
    await expect(request).rejects.toBeInstanceOf(KbRequestError);
    await expect(request).rejects.toMatchObject({ status: 409, message: 'Already restored' });
  });
  it('searches archive titles, visible body, deleters and files, always newest deletion first', () => {
    const unknown = { ...olderDeleted, article_id: 'unknown', deleted_at: undefined };
    const notes = [unknown, olderDeleted, deleted];
    expect(searchArchivedArticles(notes, '').map(note => note.article_id)).toEqual([deleted.article_id, olderDeleted.article_id, 'unknown']);
    expect(searchArchivedArticles(notes, 'ИНСТРУКЦИЯ')).toEqual([deleted, olderDeleted, unknown]);
    for (const query of ['архивный текст', 'МАРИЯ', 'image.png']) expect(searchArchivedArticles(notes, query)).toEqual([deleted]);
    expect(searchArchivedArticles(notes, `attachment:${attachment.attachment_id}`)).toEqual([]);
    expect(notes[0]).toBe(unknown);
  });
  it('explains HTML proxy 413 errors and preserves structured server errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('<html>413 Request Entity Too Large</html>', { status: 413 })).mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Лимит 50 МиБ' }), { status: 413 })));
    await expect(kbRequest('token')).rejects.toThrow('Файл слишком большой (413)');
    await expect(kbRequest('token')).rejects.toThrow('Лимит 50 МиБ');
  });
  it('removes all directed wiki references but preserves labels, code, escapes and other targets', () => {
    const body = '[[Цель|Подпись]] [[ цель#Раздел]] [[Другая]] `[[Цель]]` \\[[Цель]]\n  ~~~\n[[Цель]]\n  ~~~\n[[ЦЕЛЬ]]';
    expect(removeWikiReferences(body, 'Цель')).toBe('Подпись цель#Раздел [[Другая]] `[[Цель]]` \\[[Цель]]\n  ~~~\n[[Цель]]\n  ~~~\nЦЕЛЬ');
    expect(wikiLinks(removeWikiReferences(body, 'Цель'))).toEqual(['Другая']);
  });
  it('reserves saved and draft titles case-insensitively and keeps suffixed titles within the limit', () => {
    const drafts = { [first.article_id]: { title: 'Переименованный черновик', body: first.body, folder_id: null, pending: [] } };
    expect(uniqueDraftTitle(` ${first.title.toLocaleUpperCase()} `, [first], drafts)).toBe(`${first.title.toLocaleUpperCase()} 2`);
    expect(uniqueDraftTitle('Переименованный черновик', [first], drafts)).toBe('Переименованный черновик 2');
    const long = 'Я'.repeat(200);
    expect(uniqueDraftTitle(long, [{ ...first, title: long }], {})).toBe(`${'Я'.repeat(198)} 2`);
  });
  it('combines case-insensitive tag, path and text filters with AND', () => {
    expect(searchArticles([first, second], folders, 'tag:СТАРТ path:"Старт работы" доступ вход')).toEqual([first]);
    expect(searchArticles([first, second], folders, 'tag:старт другое')).toEqual([]);
    expect(searchArticles([first, second], folders, 'tag:старт tag:другое')).toEqual([]);
  });
  it('extracts aliases, Unicode tags and outline outside code', () => {
    const body = '# Заголовок\n[[Цель#Раздел|Псевдоним]] #возврат #возврат\n```md\n# Не заголовок\n[[Не ссылка]] #скрытый\n```\n`#код`';
    expect(wikiLinks(body)).toEqual(['Цель']);
    expect(tagsOf(body)).toEqual(['возврат']);
    expect(headings(body)).toEqual([{ level: 1, title: 'Заголовок', line: 0 }]);
  });
  it('rewrites exact wiki targets, preserving aliases, fragments, code and escaped links', () => {
    const body = '[[ ЦЕЛЬ #Часть|Имя]] [[Цельность]] `[[Цель]]` \\[[Цель]]\n~~~md\n[[Цель]]\n~~~\n[[Цель]]\n```\n[[Цель]]';
    expect(rewriteWikiReferences(body, 'Цель', 'Новая')).toBe('[[ Новая #Часть|Имя]] [[Цельность]] `[[Цель]]` \\[[Цель]]\n~~~md\n[[Цель]]\n~~~\n[[Новая]]\n```\n[[Цель]]');
  });
  it('stages renames on the latest dirty body without dropping pending files or other fields', () => {
    const pending = [{ id: 'local-file', file: new File(['image'], 'pending.png') }];
    const draft = { title: 'Мой заголовок', folder_id: null, body: 'Моя правка [[Вторая заметка|Далее]]', pending };
    const result = stageWikiRename([first], { [first.article_id]: draft }, second.title, 'Новое имя');
    expect(result[first.article_id]).toEqual({ ...draft, body: 'Моя правка [[Новое имя|Далее]]' });
    expect(result[first.article_id].pending).toBe(pending);
    expect(draft.body).toContain(second.title);
  });
  it('supports fuzzy subsequences and rejects reversed letters', () => {
    expect(fuzzyMatch('Первый вход', 'пвх')).toBe(true);
    expect(fuzzyMatch('Первый вход', 'хвп')).toBe(false);
  });
  it('prevents folder cycles and permits root moves', () => {
    expect(canMoveFolder(folders, 'root', 'child')).toBe(false);
    expect(canMoveFolder(folders, 'child', 'child')).toBe(false);
    expect(canMoveFolder(folders, 'child', null)).toBe(true);
    expect(folderPath(folders, 'child')).toEqual(['Старт работы', 'Доступ']);
    expect(folderPath([{ folder_id: 'a', name: 'A', parent_id: 'a' }], 'a')).toEqual(['A']);
  });
  it('rejects active URL schemes and strips only legacy attachment references', () => {
    expect(safeLink('javascript:alert(1)')).toBeNull();
    expect(safeLink('data:text/html,hello')).toBeNull();
    expect(safeLink('https://example.test/help')).toBe('https://example.test/help');
    const body = `До ![image.png](attachment:${attachment.attachment_id})\n![Экран ошибки](attachment:${attachment.attachment_id})\n[Инструкция](attachment:${attachment.attachment_id})\nattachment:${attachment.attachment_id}\n![](attachment:local-old)\n![Внешний](https://example.test/image.png)\nПосле`;
    expect(stripKbAttachmentReferences(body, [attachment])).toBe('До \nЭкран ошибки\nИнструкция\n\n\n![Внешний](https://example.test/image.png)\nПосле');
  });
  it('tolerates absent clipboard data and unavailable file items', () => {
    expect(clipboardFiles(null)).toEqual([]);
    expect(clipboardFiles({ items: [{ kind: 'file', getAsFile: () => { throw new Error('unavailable'); } }, { kind: 'file', getAsFile: () => null }] } as unknown as DataTransfer)).toEqual([]);
  });
});

describe('safe Markdown', () => {
  it('keeps explicit step numbers when saved pages separate them with blank lines', () => {
    const { container } = render(<KnowledgeBaseMarkdown {...markdownProps} body={'1. Первый шаг\n\n2. Второй шаг\n\n8. Восьмой шаг'} />);
    expect([...container.querySelectorAll('ol')].map(list => list.getAttribute('start'))).toEqual(['1', '2', '8']);
  });
  it('renders raw HTML as text, never as executable DOM', () => {
    const { container } = render(<KnowledgeBaseMarkdown {...markdownProps} body={'<img src=x onerror=alert(1)>\n<script>alert(1)</script>\n[unsafe](javascript:alert(1))\n**bold**'} />);
    expect(container.querySelector('script, img, [onerror], a')).toBeNull();
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.textContent).toContain('<script>');
  });
  it('activates missing wiki aliases, tasks and tag actions', () => {
    const onWiki = vi.fn(); const onTask = vi.fn(); const onTag = vi.fn();
    render(<KnowledgeBaseMarkdown {...markdownProps} body={'[[Нет заметки|Создать]] #старт\n- [ ] Проверить'} readOnly={false} onWiki={onWiki} onTask={onTask} onTag={onTag} />);
    fireEvent.click(screen.getByRole('button', { name: 'Создать' })); expect(onWiki).toHaveBeenCalledWith('Нет заметки');
    fireEvent.click(screen.getByRole('checkbox')); expect(onTask).toHaveBeenCalledWith(1, true);
    fireEvent.click(screen.getByRole('button', { name: '#старт' })); expect(onTag).toHaveBeenCalledWith('старт');
  });
  it('disables task mutation by default and when explicitly read-only without disabling links', () => {
    const onTask = vi.fn(); const onWiki = vi.fn();
    const { rerender } = render(<KnowledgeBaseMarkdown {...markdownProps} body={'- [ ] Проверить\n[[Цель]]'} onTask={onTask} onWiki={onWiki} />);
    fireEvent.click(screen.getByRole('checkbox'));
    expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
    rerender(<KnowledgeBaseMarkdown {...markdownProps} body={'- [ ] Проверить\n[[Цель]]'} readOnly onTask={onTask} onWiki={onWiki} />);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(onTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Цель' }));
    expect(onWiki).toHaveBeenCalledWith('Цель');
  });
  it('renders image attachments inside the article and hides raw markers', async () => {
    const network = setupNetwork();
    const { container } = render(<KnowledgeBaseMarkdown {...markdownProps} attachments={[attachment]} body={`![Экран ошибки](attachment:${attachment.attachment_id})\nattachment:${attachment.attachment_id}`} />);
    expect(container.textContent).not.toContain('attachment:');
    expect(await screen.findByRole('img', { name: 'image.png' })).toBeTruthy();
    expect(network.fetchMock).toHaveBeenCalled();
  });
  it('does not fetch malformed or missing local attachment references', () => {
    const network = setupNetwork();
    render(<KnowledgeBaseMarkdown {...markdownProps} body={'![bad](attachment:../../secret) ![pending](attachment:local-missing)'} />);
    expect(network.fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('img')).toBeNull();
  });
  it('keeps non-image attachment captions as text and external image links unchanged', () => {
    const network = setupNetwork();
    const document = { ...attachment, file_name: 'doc.html', mime_type: 'text/html' };
    const { container } = render(<KnowledgeBaseMarkdown {...markdownProps} attachments={[document]} body={`![Document](attachment:${attachment.attachment_id})\n![External](https://example.test/image.png)`} />);
    expect(container.querySelector('img, iframe, object, button')).toBeNull();
    expect(screen.getByText('Document')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'External' }).getAttribute('href')).toBe('https://example.test/image.png');
    expect(network.fetchMock).not.toHaveBeenCalled();
  });
  it('reports clipboard denial instead of throwing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied')); const onError = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<KnowledgeBaseMarkdown {...markdownProps} onError={onError} body={'```\n<script>literal</script>\n```'} />);
    fireEvent.click(screen.getByText('Копировать'));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(writeText).toHaveBeenCalledWith('<script>literal</script>');
  });
});

async function openArchive() {
  fireEvent.click(screen.getByRole('button', { name: 'Недавно удалённые' }));
  await waitFor(() => expect(screen.queryByText('Загрузка недавно удалённых…')).toBeNull());
}
function selectArchived(title = deleted.title) {
  fireEvent.click(within(screen.getByRole('list', { name: 'Удалённые заметки' })).getByRole('button', { name: new RegExp(title) }));
}

describe('recently deleted knowledge base', () => {
  it('preserves dirty saved and local drafts, pending files, tabs and edit mode across archive and hide/show navigation', async () => {
    const network = setupNetwork([first, second], [deleted]);
    const view = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Несохранённый текст' } });
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    fireEvent.change(editor(), { target: { value: 'Локальный черновик' } });
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'pending.png', { type: 'image/png' })] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    const tabNames = screen.getAllByRole('tab').map(tab => tab.textContent);
    await openArchive(); selectArchived();
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(tabNames);
    expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
    expect(warnsOnUnload()).toBe(true);
    for (const key of ['s', 'e']) fireEvent.keyDown(window, { key, ctrlKey: true });
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
    expect(fireEvent.keyDown(window, { key: 's', ctrlKey: true })).toBe(true);
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active />);
    expect(screen.getByRole('region', { name: 'Недавно удалённые' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'К заметкам' }));
    expect(editor().value).toBe('Локальный черновик');
    expect(screen.getByRole('button', { name: /pending.png.*КБ/ })).toBeTruthy();
    await openArchive();
    fireEvent.click(screen.getByRole('tab', { name: `${first.title} •` }));
    expect(editor().value).toBe('Несохранённый текст');
    expect(network.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });
  it('lists newest deletions, searches independently, and explains retention without inventing expiry dates', async () => {
    setupNetwork([first, second], [olderDeleted, deleted, { ...olderDeleted, article_id: 'unknown', title: 'Без даты', deleted_at: undefined }]);
    await openWorkspace(); await openArchive();
    const list = screen.getByRole('list', { name: 'Удалённые заметки' });
    expect(within(list).getAllByRole('button').map(button => button.textContent)).toEqual([
      expect.stringContaining(deleted.title), expect.stringContaining(olderDeleted.title), expect.stringContaining('Без даты'),
    ]);
    expect(screen.getByText(/Срок хранения — 14 дней/).textContent).toBe('Срок хранения — 14 дней после удаления.');
    expect(within(list).getByText('Удалил: Мария')).toBeTruthy();
    expect(within(list).getByText('Дата удаления неизвестна')).toBeTruthy();
    const search = screen.getByRole('textbox', { name: 'Поиск в недавно удалённых' });
    for (const query of ['АРХИВНЫЙ', 'мария', 'image.png']) {
      fireEvent.change(search, { target: { value: query } });
      expect(within(list).getAllByRole('button')).toHaveLength(1);
      expect(list.textContent).toContain(deleted.title);
    }
    selectArchived();
    fireEvent.change(search, { target: { value: 'Не существует' } });
    expect(screen.getByText('Ничего не найдено')).toBeTruthy();
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button', { name: /очистить|навсегда|purge/i })).toBeNull();
  });
  it('shows read-only body and separate downloads without markers, inline images, mutations or purge requests', async () => {
    const network = setupNetwork([first], [deleted]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const view = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    await openArchive(); selectArchived();
    const preview = screen.getByRole('article');
    expect(preview.textContent).toContain('Архивный текст');
    expect(preview.textContent).not.toContain('attachment:');
    expect(preview.querySelector('textarea, input[type="file"]')).toBeNull();
    const checkbox = within(preview).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.disabled).toBe(true); fireEvent.click(checkbox);
    fireEvent.click(within(preview).getByRole('button', { name: 'Нет цели' }));
    expect(screen.getByText(/Связанная заметка недоступна/)).toBeTruthy();
    const files = [new File(['png'], 'blocked.png', { type: 'image/png' })];
    fireEvent.paste(preview, { clipboardData: { files } });
    fireEvent.dragEnter(preview, { dataTransfer: { types: ['Files'], files } });
    fireEvent.dragOver(preview, { dataTransfer: { types: ['Files'], files } });
    fireEvent.drop(preview, { dataTransfer: { types: ['Files'], files } });
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(view.container.querySelector('.file-drag-over, .file-paste-feedback')).toBeNull();
    expect(screen.queryByRole('button', { name: /Удалить|Прикрепить|Сохранить|Переместить|Дублировать/ })).toBeNull();
    expect(network.calls.filter(call => call.method !== 'GET')).toEqual([]);
    fireEvent.click(within(preview).getByRole('button', { name: /image.png.*КБ/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(network.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(network.calls.some(call => /purge|delete/i.test(call.path))).toBe(false);
  });
  it.each(['child', null, 'root'])('restores authoritative folder %s, body, files and active flag into the live list and composer callback', async folder_id => {
    const archived = { ...deleted, folder_id, is_active: false };
    const network = setupNetwork([first, second], [archived]); const onArticlesChange = vi.fn();
    render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Мой черновик' } });
    await openArchive(); selectArchived();
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    await screen.findByText(`«${deleted.title}» восстановлена. Текст и файлы сохранены.`);
    await waitFor(() => expect(screen.queryByText('Выполняется запрос…')).toBeNull());
    const restored = { ...archived, deleted_at: null, deleted_by: null };
    expect(onArticlesChange).toHaveBeenLastCalledWith([first, second, restored]);
    expect(network.notes()).toContainEqual(restored);
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.getByText('Недавно удалённых заметок нет')).toBeTruthy();
    expect(screen.getByRole('tab', { name: `${first.title} •` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть восстановленную заметку' }));
    expect(screen.getByRole('tab', { name: deleted.title }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).readOnly).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: `${first.title} •` }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('Мой черновик');
    expect(network.calls.filter(call => call.method !== 'GET').map(call => [call.path, call.method, call.init?.body])).toEqual([['/deleted-1/restore', 'POST', undefined]]);
  });
  it('shows loading, load errors with retry, and the empty state without changing live articles', async () => {
    const network = setupNetwork(); await openWorkspace();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const implementation = network.fetchMock.getMockImplementation()!;
    network.failArchive(503);
    network.fetchMock.mockImplementationOnce(async (input, init) => { await gate; return implementation(input, init); });
    fireEvent.click(screen.getByRole('button', { name: 'Недавно удалённые' }));
    expect(screen.getByText('Загрузка недавно удалённых…')).toBeTruthy();
    await act(async () => release());
    expect((await screen.findByRole('alert')).textContent).toContain('Архив недоступен');
    expect(screen.queryByText('Недавно удалённых заметок нет')).toBeNull();
    network.failArchive(0);
    fireEvent.click(screen.getByRole('button', { name: 'Повторить загрузку удалённых' }));
    await screen.findByText('Недавно удалённых заметок нет');
    expect(network.notes()).toEqual([first, second]);
  });
  it('keeps selection after a restore failure and supports explicit retry', async () => {
    const network = setupNetwork([first], [deleted]); await openWorkspace(); await openArchive(); selectArchived();
    network.failRestore(500);
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Обновите списки перед повторной попыткой');
    expect(screen.getByRole('article').textContent).toContain(deleted.title);
    expect(network.archived()).toHaveLength(1);
    network.failRestore(0);
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    await screen.findByText(`«${deleted.title}» восстановлена. Текст и файлы сохранены.`);
  });
  it.each([404, 409])('reconciles %i after another operator restored the article without hiding the explanation', async status => {
    const network = setupNetwork([first], [deleted]); const onArticlesChange = vi.fn();
    render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title); await openArchive(); selectArchived();
    const restored = { ...deleted, deleted_at: null, deleted_by: null };
    network.notes().push(restored); network.archived().splice(0); network.failRestore(status);
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    expect((await screen.findByRole('alert')).textContent).toContain('уже восстановлена');
    expect(onArticlesChange).toHaveBeenLastCalledWith([first, restored]);
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.getByRole('button', { name: 'Открыть восстановленную заметку' })).toBeTruthy();
    expect(network.calls.filter(call => call.path === '/archive')).toHaveLength(2);
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  });
  it.each([404, 409])('explains an unavailable or conflicted restore (%i) and offers reloading', async status => {
    const network = setupNetwork([first], [deleted]); await openWorkspace(); await openArchive(); selectArchived();
    network.failRestore(status);
    if (status === 404) network.archived().splice(0);
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    expect((await screen.findByRole('alert')).textContent).toContain(status === 404 ? 'больше недоступна' : 'Конфликт восстановления');
    expect(screen.getByRole('button', { name: 'Обновить списки' })).toBeTruthy();
    expect(!!screen.queryByRole('article')).toBe(status === 409);
  });
  it('publishes a successful restore even when reloading fails and retries lists without another POST', async () => {
    const network = setupNetwork([first], [deleted]); const onArticlesChange = vi.fn();
    render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title); await openArchive(); selectArchived();
    network.failLive(true);
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Заметка восстановлена, но не удалось обновить');
    expect(onArticlesChange).toHaveBeenLastCalledWith([first, { ...deleted, deleted_at: null, deleted_by: null }]);
    network.failLive(false);
    fireEvent.click(screen.getByRole('button', { name: 'Обновить списки' }));
    await waitFor(() => expect(screen.queryByText('Выполняется запрос…')).toBeNull());
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('completes an in-flight restore while inactive without losing drafts or issuing a duplicate request', async () => {
    const network = setupNetwork([first], [deleted]); const onArticlesChange = vi.fn();
    const view = render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Сохранить позже' } });
    await openArchive(); selectArchived();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const implementation = network.fetchMock.getMockImplementation()!;
    network.fetchMock.mockImplementationOnce(async (input, init) => { await gate; return implementation(input, init); });
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    fireEvent.click(screen.getByRole('button', { name: 'Восстановить заметку' }));
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active={false} onArticlesChange={onArticlesChange} />);
    await act(async () => release());
    await waitFor(() => expect(onArticlesChange).toHaveBeenLastCalledWith([first, { ...deleted, deleted_at: null, deleted_by: null }]));
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active onArticlesChange={onArticlesChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'К заметкам' }));
    expect(editor().value).toBe('Сохранить позже');
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  });
  it('reports denied file downloads without offering mutation', async () => {
    const network = setupNetwork([first], [deleted]); await openWorkspace(); await openArchive(); selectArchived();
    network.fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    fireEvent.click(screen.getByRole('button', { name: /image.png.*КБ/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Не удалось загрузить вложение (403)');
    expect(network.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(network.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });
});

describe('knowledge base workspace', () => {
  it('persists read-mode article drag/drop immediately without draft or busy unload warnings and retains attachments', async () => {
    const network = setupNetwork([{ ...first, attachments: [attachment] }, second]);
    await openWorkspace();
    const explorer = screen.getByLabelText('Проводник');
    const item = within(explorer).getByRole('button', { name: first.title });
    expect(item.draggable).toBe(true);
    const implementation = network.fetchMock.getMockImplementation()!;
    let release = () => undefined as void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    network.fetchMock.mockImplementationOnce(async (input, init) => { await gate; return implementation(input, init); });
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' };
    fireEvent.dragStart(item, { dataTransfer });
    fireEvent.dragOver(within(explorer).getByRole('button', { name: 'Старт работы' }), { dataTransfer });
    fireEvent.drop(within(explorer).getByRole('button', { name: 'Старт работы' }), { dataTransfer });
    expect(screen.getByText('Выполняется запрос…')).toBeTruthy();
    expect(warnsOnUnload()).toBe(false);
    await act(async () => release());
    await waitFor(() => expect(network.notes()[0].folder_id).toBe('root'));
    await waitFor(() => expect(screen.queryByText('Выполняется запрос…')).toBeNull());
    expect(JSON.parse(String(network.calls.find(call => call.method === 'PUT')?.init?.body))).toEqual({ folder_id: 'root' });
    expect(network.notes()[0]).toMatchObject({ body: first.body, attachments: [attachment] });
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: first.title })).toBeTruthy();
    expect(warnsOnUnload()).toBe(false);
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).readOnly).toBe(true);
  });
  it('moves dirty articles from read mode without saving their text and clears unload protection only after save', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(warnsOnUnload()).toBe(false);
    fireEvent.change(editor(), { target: { value: 'Мой черновик' } });
    expect(warnsOnUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Переместить…' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Переместить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(network.notes()[0]).toMatchObject({ folder_id: null, body: first.body });
    expect(warnsOnUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('Мой черновик');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(warnsOnUnload()).toBe(false);
    expect(network.notes()[0]).toMatchObject({ folder_id: null, body: 'Мой черновик' });
  });
  it('leaves failed read-mode moves unchanged and does not create an unload warning', async () => {
    const network = setupNetwork([{ ...first, attachments: [attachment] }, second]); await openWorkspace(); network.failSave(true);
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Переместить…' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Переместить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Сохранение отклонено');
    expect(network.notes()[0]).toMatchObject({ folder_id: first.folder_id, body: first.body, attachments: [attachment] });
    expect(warnsOnUnload()).toBe(false);
  });
  it('stops warning when text is reverted exactly to the saved body without a save', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Изменение' } });
    expect(warnsOnUnload()).toBe(true);
    fireEvent.change(editor(), { target: { value: first.body } });
    expect(warnsOnUnload()).toBe(false);
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('warns for a new empty draft and clears the warning after its first save', async () => {
    setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    expect(warnsOnUnload()).toBe(true);
    fireEvent.change(editor(), { target: { value: 'Новый текст' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(warnsOnUnload()).toBe(false);
  });
  it.each(['paste', 'drop', 'picker'])('adds multiple files via %s as chips without replacing selected text or duplicating bubbling events', async mode => {
    const network = setupNetwork();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const source = editor(); source.focus();
    fireEvent.change(source, { target: { value: 'before replace after' } });
    source.setSelectionRange(7, 14); fireEvent.select(source);
    const files = [new File(['png'], 'image.png', { type: 'image/png' }), new File(['pdf'], 'guide.pdf', { type: 'application/pdf' })];
    if (mode === 'paste') fireEvent.paste(source, { clipboardData: { files, items: files.map(file => ({ kind: 'file', getAsFile: () => file })) } });
    else if (mode === 'drop') fireEvent.drop(source, { dataTransfer: { files, types: ['Files'] } });
    else {
      fireEvent.click(screen.getByRole('button', { name: /Прикрепить файлы/ }));
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } });
    }
    await screen.findByText('Вложения загружены.');
    expect(source.value).toBe('before replace after');
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /(?:image.png|guide.pdf).*КБ/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Вставить .* в текст|Загрузить в текст|^В текст$/ })).toBeNull();
    expect(network.notes()[0].body).toBe(first.body);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(screen.queryByRole('img')).toBeNull();
    expect(warnsOnUnload()).toBe(false);
    expect(network.notes()[0].body).toBe('before replace after');
    expect(network.notes()[0].attachments).toHaveLength(2);
  });
  it.each(['editor', 'page', 'attachments', 'title'])('pastes screenshots via items fallback on the %s without inserting text', async target => {
    const network = setupNetwork();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const files = [new File(['one'], 'screen-1.png', { type: 'image/png' }), new File(['two'], 'screen-2.png', { type: 'image/png' })];
    const element = target === 'editor' ? editor() : target === 'title' ? screen.getByLabelText('Название заметки') : container.querySelector(target === 'page' ? '.kbw-page' : '.kbw-attachments')!;
    expect(fireEvent.paste(element, { clipboardData: { items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => null }, ...files.map(file => ({ kind: 'file', getAsFile: () => file }))] } })).toBe(false);
    await screen.findByText('Вложения загружены.');
    expect(editor().value).toBe(first.body);
    expect(network.notes()[0].title).toBe(first.title);
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(2);
    expect(network.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /screen-.*КБ/ })).toHaveLength(2);
    expect(warnsOnUnload()).toBe(false);
  });
  it('highlights only editable file drags, remains stable across children and clears at every drag exit', async () => {
    const network = setupNetwork();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    const page = container.querySelector('.kbw-page')!;
    const title = screen.getByLabelText('Название заметки');
    const drag = { dataTransfer: { types: ['Files'], files: [] } };
    const highlighted = () => page.classList.contains('file-drag-over');
    fireEvent.dragEnter(title, drag);
    expect(highlighted()).toBe(false);
    fireEvent.dragLeave(title, drag);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(fireEvent.dragOver(editor(), { dataTransfer: { types: ['text/plain'], items: [{ kind: 'string' }] } })).toBe(true);
    expect(highlighted()).toBe(false);
    fireEvent.dragEnter(page, drag);
    fireEvent.dragEnter(title, drag);
    fireEvent.dragLeave(page, drag);
    fireEvent.dragEnter(editor(), drag);
    fireEvent.dragLeave(title, drag);
    expect(highlighted()).toBe(true);
    fireEvent.dragLeave(editor(), drag);
    expect(highlighted()).toBe(false);
    fireEvent.dragEnter(title, drag);
    fireEvent(title, new MouseEvent('dragleave', { bubbles: true, relatedTarget: editor() }));
    expect(highlighted()).toBe(true);
    fireEvent(editor(), new MouseEvent('dragleave', { bubbles: true, relatedTarget: document.body }));
    expect(highlighted()).toBe(false);
    for (const finish of [() => fireEvent.dragEnd(window), () => fireEvent.keyDown(window, { key: 'Escape' }), () => fireEvent.drop(document.body, drag)]) {
      fireEvent.dragEnter(editor(), drag);
      expect(highlighted()).toBe(true);
      finish();
      expect(highlighted()).toBe(false);
    }
    fireEvent.dragEnter(editor(), drag);
    fireEvent.drop(editor(), { dataTransfer: { types: ['Files'], items: [{ kind: 'file', getAsFile: () => new File(['png'], 'drop.png', { type: 'image/png' }) }] } });
    expect(highlighted()).toBe(false);
    await screen.findByText('Вложения загружены.');
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(1);
    fireEvent.dragEnter(editor(), drag);
    fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    expect(highlighted()).toBe(false);
  });
  it('rejects extra file drops and paste while uploading and clears highlighting when hidden', async () => {
    const network = setupNetwork();
    const view = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const originalFetch = network.fetchMock.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    network.fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'POST' && !String(input).endsWith('/lock')) await pending;
      return originalFetch(input, init);
    });
    const dataTransfer = { types: ['Files'], files: [new File(['png'], 'first.png', { type: 'image/png' })] };
    fireEvent.dragEnter(editor(), { dataTransfer });
    fireEvent.drop(editor(), { dataTransfer });
    fireEvent.dragEnter(editor(), { dataTransfer });
    fireEvent.paste(editor(), { clipboardData: dataTransfer });
    fireEvent.drop(editor(), { dataTransfer });
    expect(view.container.querySelector('.file-drag-over')).toBeNull();
    expect(network.fetchMock.mock.calls.filter(([input, init]) => init?.method === 'POST' && !String(input).endsWith('/lock'))).toHaveLength(1);
    await act(async () => { release(); });
    await screen.findByText('Вложения загружены.');
    expect(network.notes()[0].attachments).toHaveLength(1);
    fireEvent.dragEnter(editor(), { dataTransfer });
    expect(view.container.querySelector('.file-drag-over')).not.toBeNull();
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
    expect(view.container.querySelector('.file-drag-over')).toBeNull();
    expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
    view.rerender(<KnowledgeBaseWorkspace token="real-token" active />);
    expect(view.container.querySelector('.file-drag-over')).toBeNull();
    expect(network.fetchMock.mock.calls.filter(([input, init]) => init?.method === 'POST' && !String(input).endsWith('/lock'))).toHaveLength(1);
  });
  it('briefly highlights accepted file paste but not read-mode or text paste', async () => {
    setupNetwork();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    const page = container.querySelector('.kbw-page')!;
    const clipboardData = { files: [new File(['png'], 'paste.png', { type: 'image/png' })] };
    fireEvent.paste(page, { clipboardData });
    expect(page.classList.contains('file-paste-feedback')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.paste(editor(), { clipboardData: { items: [{ kind: 'string' }] } });
    expect(page.classList.contains('file-paste-feedback')).toBe(false);
    fireEvent.paste(editor(), { clipboardData });
    expect(page.classList.contains('file-paste-feedback')).toBe(true);
    await screen.findByText('Вложения загружены.');
    await waitFor(() => expect(page.classList.contains('file-paste-feedback')).toBe(false), { timeout: 1500 });
    expect(editor().value).toBe(first.body);
  });
  it('leaves text-only paste and copy to the browser without intercepting or uploading', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const text = 'Обычный текст\n![external](https://example.test/image.png)';
    expect(fireEvent.copy(editor())).toBe(true);
    expect(fireEvent.paste(editor(), { clipboardData: { files: [], items: [{ kind: 'string' }], getData: () => text } })).toBe(true);
    fireEvent.change(editor(), { target: { value: first.body + text } });
    expect(editor().value).toBe(first.body + text);
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('keeps stored legacy bodies and files unchanged while rendering only captions and downloadable chips', async () => {
    const body = `До ![Экран ошибки](attachment:${attachment.attachment_id})\n![](attachment:${attachment.attachment_id})\nattachment:${attachment.attachment_id}\nПосле`;
    const network = setupNetwork([{ ...first, body, attachments: [attachment] }]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    expect(container.textContent).not.toContain('attachment:');
    expect((await screen.findAllByRole('img', { name: 'image.png' })).length).toBeGreaterThan(0);
    expect(network.calls.some(call => call.path.endsWith('/file'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /image.png.*КБ/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText('Выполняется запрос…')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe(body);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.notes()[0]).toMatchObject({ body, attachments: [attachment] });
    expect(network.calls.some(call => call.method === 'DELETE')).toBe(false);
  });
  it('selects without writing and persists a confirmed graph connection as a separate link without touching the body', async () => {
    const network = setupNetwork([{ ...first, attachments: [attachment] }, second]); await openWorkspace();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    fireEvent.click(graphNode(second.title));
    expect(graphNode(second.title).getAttribute('aria-pressed')).toBe('true');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    connectGraph(second.title, first.title);
    expect(screen.getByRole('dialog').textContent).toContain('текст заметок не меняется');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Создать связь' }));
    await screen.findByText('Связь сохранена');
    await waitFor(() => expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Граф связей'));
    const writes = network.calls.filter(call => call.method !== 'GET');
    expect(writes.map(call => [call.method, call.path])).toEqual([['POST', '/note-2/links']]);
    expect(JSON.parse(String(writes[0].init?.body))).toEqual({ target_id: first.article_id });
    expect(network.notes()[1].body).toBe(second.body);
    expect(network.notes()[1].links).toEqual([first.article_id]);
    expect(network.notes()[0].attachments).toEqual([attachment]);
    expect(warnsOnUnload()).toBe(false);
    expect(screen.getByRole('button', { name: `Связь ${second.title} → ${first.title}` })).toBeTruthy();
  });
  it('removes an explicit link via the API and keeps the body and the reverse link', async () => {
    const network = setupNetwork([{ ...first, body: 'Без ссылок', links: [second.article_id] }, { ...second, body: `[[${first.title}]]` }]); await openWorkspace();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: `Связь ${first.title} → ${second.title}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранную связь' }));
    expect(screen.getByRole('dialog').textContent).toContain('Обратная связь и сами заметки не удаляются');
    fireEvent.click(screen.getByRole('button', { name: 'Удалить связь' }));
    await screen.findByText('Связь удалена');
    expect(network.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['DELETE', `/note-1/links/${second.article_id}`]]);
    expect(network.notes()[0]).toMatchObject({ body: 'Без ссылок', links: [] });
    expect(wikiLinks(network.notes()[1].body)).toEqual([first.title]);
    expect(network.calls.some(call => call.method === 'PUT')).toBe(false);
  });
  it('explains that a link written in the text must be edited there instead of removing it', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: `Связь ${first.title} → ${second.title}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранную связь' }));
    expect((await screen.findByRole('alert')).textContent).toContain('записана в тексте заметки');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(network.notes()).toEqual([first, second]);
  });
  it('shows the union of explicit and text links in the right panel', async () => {
    setupNetwork([{ ...first, body: 'Только текст', links: [second.article_id] }, { ...second, body: 'Без ссылок' }]); await openWorkspace();
    const panel = screen.getByLabelText('Связи и структура');
    expect(within(panel).getByRole('button', { name: second.title })).toBeTruthy();
    fireEvent.click(within(screen.getByLabelText('Проводник')).getByRole('button', { name: second.title }));
    expect(within(screen.getByLabelText('Связи и структура')).getByRole('button', { name: first.title })).toBeTruthy();
  });
  it('keeps a failed graph connection unchanged and leaves no draft', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { message: 'Связь отклонена' } }), { status: 500 }));
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    connectGraph(second.title, first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Создать связь' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Связь отклонена');
    expect(network.notes()).toEqual([first, second]);
    expect(warnsOnUnload()).toBe(false);
  });
  it('drags graph nodes and the background without opening notes or creating links', async () => {
    const network = setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const graph = screen.getByLabelText('Граф связей заметок');
    const node = graphNode(second.title);
    const viewport = container.querySelector('[data-viewport]')!;
    const position = node.getAttribute('transform');
    const pointer = (element: Element, type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      fireEvent(element, event);
    };
    fireEvent.click(screen.getByRole('button', { name: 'Соединить заметки' }));
    pointer(node, 'pointerdown', 100, 100);
    pointer(graph, 'pointermove', 140, 120);
    pointer(graph, 'pointerup', 140, 120);
    fireEvent.click(node);
    expect(node.getAttribute('transform')).not.toBe(position);
    expect(screen.getByRole('dialog').textContent).not.toContain(`Источник: ${second.title}`);
    pointer(graph, 'pointerdown', 200, 200);
    pointer(graph, 'pointermove', 230, 240);
    pointer(graph, 'pointerup', 230, 240);
    expect(viewport.getAttribute('transform')).toBe('translate(30,40) scale(1)');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(warnsOnUnload()).toBe(false);
  });
  it('does not mutate text or warn when a connection confirmation is cancelled', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    connectGraph(second.title, first.title);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Отмена' }));
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(warnsOnUnload()).toBe(false);
    expect(network.notes()).toEqual([first, second]);
  });
  it('supports graph keyboard selection, connection cancellation, node movement, zoom, pan and reset without writes', async () => {
    const network = setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const graph = screen.getByLabelText('Граф связей заметок');
    const viewport = container.querySelector('[data-viewport]')!;
    const node = graphNode(second.title);
    const position = node.getAttribute('transform');
    fireEvent.keyDown(node, { key: ' ' });
    expect(node.getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(node, { key: 'ArrowRight', shiftKey: true });
    expect(node.getAttribute('transform')).not.toBe(position);
    fireEvent.click(screen.getByRole('button', { name: 'Увеличить граф' }));
    expect(screen.getByLabelText('Масштаб графа').textContent).toBe('120%');
    fireEvent.wheel(graph, { deltaY: -100 });
    expect(screen.getByLabelText('Масштаб графа').textContent).toBe('138%');
    const zoomed = viewport.getAttribute('transform');
    fireEvent.keyDown(graph, { key: 'ArrowRight' });
    expect(viewport.getAttribute('transform')).not.toBe(zoomed);
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить вид' }));
    expect(viewport.getAttribute('transform')).toBe('translate(0,0) scale(1)');
    expect(node.getAttribute('transform')).toBe(position);
    fireEvent.click(screen.getByRole('button', { name: 'Соединить заметки' }));
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(screen.getByRole('dialog').textContent).toContain(`Источник: ${second.title}`);
    fireEvent.keyDown(node, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Соединить заметки' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    expect(warnsOnUnload()).toBe(false);
  });
  it('keeps rapid typing after consecutive task-list Enter events in order without waiting for animation frames', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const source = editor(); source.focus();
    const type = (text: string) => {
      for (const char of text) {
        const start = source.selectionStart; const end = source.selectionEnd;
        fireEvent.change(source, { target: { value: source.value.slice(0, start) + char + source.value.slice(end), selectionStart: start + 1, selectionEnd: start + 1 } });
      }
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      fireEvent.change(source, { target: { value: '- [ ] Task' } });
      source.setSelectionRange(source.value.length, source.value.length);
      fireEvent.keyDown(source, { key: 'Enter' });
      fireEvent.keyDown(source, { key: 'Enter' });
      type('H');
      act(() => { frames.splice(0).forEach(callback => callback(performance.now())); });
      type('TTP next paragraph');
      expect(source.value).toBe('- [ ] Task\nHTTP next paragraph');
      expect(source.selectionStart).toBe(source.value.length);
    }
  });
  it.each([
    { key: 'Enter', ctrlKey: false, body: '- item tail', start: 6, expected: '- item\n- X tail', caret: 9 },
    { key: 'Tab', ctrlKey: false, body: 'before after', start: 7, expected: 'before   Xafter', caret: 9 },
    { key: 'b', ctrlKey: true, body: 'before after', start: 7, expected: 'before **X**after', caret: 9 },
    { key: 'i', ctrlKey: true, body: 'before after', start: 7, expected: 'before *X*after', caret: 8 },
  ])('places the $key caret synchronously before typing in the middle of text', async ({ key, ctrlKey, body, start, expected, caret }) => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const source = editor(); source.focus();
    fireEvent.change(source, { target: { value: body } });
    source.setSelectionRange(start, start);
    fireEvent.keyDown(source, { key, ctrlKey });
    expect(source.selectionStart).toBe(caret);
    fireEvent.change(source, { target: { value: source.value.slice(0, source.selectionStart) + 'X' + source.value.slice(source.selectionEnd), selectionStart: caret + 1, selectionEnd: caret + 1 } });
    act(() => { frames.splice(0).forEach(callback => callback(performance.now())); });
    expect(source.value).toBe(expected);
    expect(source.selectionStart).toBe(caret + 1);
  });
  it('reveals newly created, selected and restored active tabs on mobile without stealing focus', async () => {
    vi.stubGlobal('innerWidth', 390);
    const originalScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    try {
      setupNetwork();
      const { rerender } = render(<KnowledgeBaseWorkspace token="real-token" />);
      await screen.findByDisplayValue(first.title);
      for (let index = 0; index < 5; index++) {
        fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
        expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('tab', { selected: true }).parentElement);
        expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
      }
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Название заметки')));
      fireEvent.click(screen.getByRole('tab', { name: first.title }));
      expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('tab', { name: first.title }).parentElement);
      scroll.mockClear();
      rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
      expect(scroll).not.toHaveBeenCalled();
      rerender(<KnowledgeBaseWorkspace token="real-token" active />);
      expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('tab', { name: first.title }).parentElement);
    } finally {
      if (originalScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });
  it.each([390, 760, 860, 861, 1440])('uses the inclusive explorer breakpoint at %ipx', async width => {
    vi.stubGlobal('innerWidth', width);
    setupNetwork();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    const toggle = screen.getByRole('button', { name: 'Боковая панель' });
    expect(toggle.getAttribute('aria-pressed')).toBe(String(width > 860));
    expect(!!container.querySelector('.kbw-left')).toBe(width > 860);
    if (width <= 860) fireEvent.click(toggle);
    const explorer = container.querySelector<HTMLElement>('.kbw-left')!;
    fireEvent.click(within(explorer).getByRole('button', { name: second.title }));
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
    expect(!!container.querySelector('.kbw-left')).toBe(width > 860);
    expect(toggle.getAttribute('aria-pressed')).toBe(String(width > 860));
  });
  it('loads authoritative articles with bearer auth and notifies the composer callback', async () => {
    const network = setupNetwork(); const onArticlesChange = vi.fn();
    render(<KnowledgeBaseWorkspace token="real-token" onArticlesChange={onArticlesChange} />);
    await screen.findByDisplayValue(first.title);
    expect(onArticlesChange).toHaveBeenCalledWith([first, second]);
    expect(network.calls.every(call => new Headers(call.init?.headers).get('Authorization') === 'Bearer real-token')).toBe(true);
    expect(screen.getByRole('button', { name: 'Недавно удалённые' }).title).toBe('Недавно удалённые');
    expect(network.calls.some(call => call.path === '/archive')).toBe(false);
  });
  it('creates visible editable drafts without secure-context randomUUID', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    expect(editor().value).toBe('');
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe('Без названия');
    expect(screen.getByRole('tab', { name: 'Без названия •' }).getAttribute('aria-selected')).toBe('true');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    expect(editor().value).toBe('');
    fireEvent.change(editor(), { target: { value: 'Текст с отдельным вложением' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.notes().find(note => note.article_id === 'created-note')).toMatchObject({ body: 'Текст с отдельным вложением', attachments: [attachment] });
  });
  it.each(['Новая заметка (Alt+N)', 'Новая заметка', 'Добавить заметку', 'Создать заметку'])('opens an editable draft from %s in an empty library', async name => {
    const network = setupNetwork([]);
    render(<KnowledgeBaseWorkspace token="real-token" />);
    await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name }));
    expect(editor().value).toBe('');
    const title = screen.getByLabelText('Название заметки') as HTMLInputElement;
    expect(title.readOnly).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('uses the latest draft map for batched creation under StrictMode', async () => {
    const network = setupNetwork([{ ...first, title: 'Без названия' }]);
    render(<StrictMode><KnowledgeBaseWorkspace token="real-token" /></StrictMode>);
    await screen.findByDisplayValue('Без названия');
    act(() => {
      for (let index = 0; index < 3; index++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', altKey: true }));
    });
    expect(screen.getByRole('tab', { name: 'Без названия 2 •' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Без названия 3 •' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Без названия 4 •' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.change(editor(), { target: { value: 'Последний черновик' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Без названия 2 •' }));
    expect(editor().value).toBe('');
    fireEvent.click(screen.getByRole('tab', { name: 'Без названия 4 •' }));
    expect(editor().value).toBe('Последний черновик');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('rejects blank titles, blank bodies and duplicate titles before creating a note', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.keyDown(window, { key: 'n', altKey: true });
    fireEvent.change(editor(), { target: { value: '   \n  ' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.change(editor(), { target: { value: 'Текст' } });
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: '   \n  ' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect((screen.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: ` ${first.title.toLocaleUpperCase()} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(screen.getByRole('alert').textContent).toContain('уже существует');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: ' Новая инструкция ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.notes().find(note => note.article_id === 'created-note')).toMatchObject({ title: 'Новая инструкция', body: 'Текст' });
  });
  it('keeps a new empty note local until a valid explicit save', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    expect((screen.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true);
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(0);
    fireEvent.change(editor(), { target: { value: 'Новая инструкция' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(network.notes().find(note => note.article_id === 'created-note')?.body).toBe('Новая инструкция');
  });
  it('blocks article and attachment mutations in read mode while allowing downloads and navigation', async () => {
    const body = '- [ ] Проверить\n\n[[Вторая заметка|Далее]]';
    const network = setupNetwork([{ ...first, body, attachments: [attachment] }, second]);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    const title = screen.getByLabelText('Название заметки') as HTMLInputElement;
    expect(title.readOnly).toBe(true);
    fireEvent.change(title, { target: { value: 'Нельзя менять' } });
    fireEvent.keyDown(title, { key: 'Enter' });
    expect(title.value).toBe(first.title);
    const task = screen.getByRole('checkbox') as HTMLInputElement;
    expect(task.disabled).toBe(true);
    fireEvent.click(task);
    expect(task.checked).toBe(false);
    expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(container.querySelector('input[type="file"], .kbw-upload')).toBeNull();
    expect(screen.queryByRole('button', { name: /Вставить .* в текст|Удалить вложение/ })).toBeNull();
    const files = [new File(['png'], 'image.png', { type: 'image/png' })];
    for (const element of [title, container.querySelector('.kbw-page')!, container.querySelector('.kbw-attachments')!]) {
      fireEvent.paste(element, { clipboardData: { files } });
      fireEvent.paste(element, { clipboardData: { items: files.map(file => ({ kind: 'file', getAsFile: () => file })) } });
      fireEvent.drop(element, { dataTransfer: { files, types: ['Files'] } });
    }
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    expect((screen.getByRole('menuitem', { name: 'Удалить' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('menuitem', { name: 'Переместить…' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /image.png.*КБ/ }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(network.calls.some(call => call.path.endsWith('/file'))).toBe(true);
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Далее' }));
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
    fireEvent.click(screen.getByRole('tab', { name: first.title }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe(body);
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Можно менять' } });
    expect(screen.queryByRole('button', { name: /Вставить .* в текст/ })).toBeNull();
    expect(editor().value).toBe(body);
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe('Можно менять');
  });
  it('guards dirty local drafts and pending attachments after switching to read mode', async () => {
    const network = setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.keyDown(window, { key: 'n', altKey: true });
    fireEvent.change(editor(), { target: { value: '- [ ] Задача' } });
    fireEvent.drop(screen.getByRole('button', { name: /Прикрепить файлы/ }), { dataTransfer: { files: [new File(['png'], 'pending.png', { type: 'image/png' })] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Нельзя' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(container.querySelector('input[type="file"], .kbw-upload')).toBeNull();
    expect(screen.queryByRole('button', { name: /Вставить .* в текст|Удалить вложение/ })).toBeNull();
    expect(screen.getByRole('button', { name: /pending.png.*КБ/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('- [ ] Задача');
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe('Без названия');
    fireEvent.click(screen.getByRole('button', { name: 'Удалить вложение pending.png' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: /pending.png.*КБ/ })).toBeNull();
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('retains drafts across mode, note and tab changes without sending them to the server', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Несохранённый текст' } });
    fireEvent.click(screen.getByRole('button', { name: 'Режим чтения (Ctrl+E)' }));
    expect(screen.getByText('Несохранённый текст')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Закрыть вкладку ${first.title}` }));
    fireEvent.click(screen.getByRole('button', { name: /Первый вход/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('Несохранённый текст');
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('retains the draft after save failure and permits retry', async () => {
    const network = setupNetwork(); await openWorkspace(); network.failSave(true);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Сохранить позже' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Сохранение отклонено');
    expect(editor().value).toBe('Сохранить позже');
    network.failSave(false); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.notes()[0].body).toBe('Сохранить позже');
  });
  it('omits the close ribbon button while preserving unload and discard protection', async () => {
    setupNetwork(); const onClose = vi.fn();
    const { container } = render(<KnowledgeBaseWorkspace token="real-token" onClose={onClose} />); await screen.findByDisplayValue(first.title);
    expect(screen.queryByRole('button', { name: 'Закрыть базу знаний' })).toBeNull();
    expect(container.querySelector('[title="Закрыть базу знаний"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Черновик' } });
    const unload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Отменить изменения' }));
    await waitFor(() => expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(first.title));
  });
  it('uses fuzzy keyboard navigation and creates missing notes locally', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.keyDown(window, { key: 'o', ctrlKey: true });
    const search = screen.getByRole('textbox', { name: 'Найти или создать заметку' });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: 'втзм' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
    fireEvent.keyDown(window, { key: 'o', ctrlKey: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Найти или создать заметку' }), { target: { value: 'Не существует' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Найти или создать заметку' }), { key: 'Enter' });
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe('Не существует');
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  });
  it('highlights AND search results and filters by folder and tag', async () => {
    setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Поиск по базе' }), { target: { value: 'tag:старт path:доступ вход проверить' } });
    expect(container.querySelectorAll('.kbw-search-result')).toHaveLength(1);
    expect(container.querySelector('.kbw-search-result mark')?.textContent).toBe('вход');
  });
  it('moves nested folders to the root while preserving their name', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Доступ' }), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Переместить…' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Переместить' }));
    await waitFor(() => expect(network.calls.some(call => call.path === '/folders/child' && call.method === 'PUT')).toBe(true));
    const request = network.calls.find(call => call.path === '/folders/child' && call.method === 'PUT');
    expect(JSON.parse(String(request?.init?.body))).toEqual({ name: 'Доступ', parent_id: null });
  });
  it('pastes authenticated uploads as chips and preserves existing attachment metadata after save', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'before after' } }); editor().setSelectionRange(7, 7);
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await screen.findByText('Вложения загружены.');
    expect(editor().value).toBe('before after');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(false));
    const upload = network.calls.find(call => call.path.endsWith('/attachments'));
    expect(upload?.init?.body).toBeInstanceOf(FormData);
    expect(new Headers(upload?.init?.headers).has('Content-Type')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(screen.queryByRole('button', { name: 'Вставить image.png в текст' })).toBeNull();
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Вставить .* в текст/ })).toBeNull();
  });
  it('queues draft uploads locally and saves separate files without attachment markers', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    expect(editor().value).toBe('');
    fireEvent.change(editor(), { target: { value: 'Текст с отдельным вложением' } });
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.notes().find(note => note.article_id === 'created-note')).toMatchObject({ body: 'Текст с отдельным вложением', attachments: [attachment] });
  });
  it('does not recreate a note when retrying a failed pending upload', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    fireEvent.change(editor(), { target: { value: 'Текст с отдельным вложением' } });
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(false));
    network.failUpload(true); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Загрузка отклонена');
    expect(editor().value).toBe('Текст с отдельным вложением');
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    network.failUpload(false); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    expect(network.calls.filter(call => call.path === '' && call.method === 'POST')).toHaveLength(1);
  });
  it('loads history inside the workspace and confirms soft deletion', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'История заметки' }));
    expect(await within(screen.getByRole('dialog')).findByText('Создана')).toBeTruthy();
    const historyDialog = screen.getByRole('dialog');
    expect(Array.from(historyDialog.querySelectorAll('.kbw-history b')).map(node => node.textContent)).toEqual(['Создана', 'Изменена', 'Удалена', 'Восстановлена']);
    expect(historyDialog.textContent).not.toContain('kb.');
    expect(historyDialog.textContent).not.toContain('SYSTEM_');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть диалог' }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    expect(screen.getByRole('dialog').textContent).toContain('14 дней');
    expect(network.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(network.calls.filter(call => call.method === 'DELETE')).toHaveLength(1));
  });
  it('opens graph nodes with the keyboard after force positioning', async () => {
    setupNetwork(); await openWorkspace();
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    const node = within(screen.getByRole('dialog')).getByRole('button', { name: `Заметка ${second.title}` });
    expect(node.getAttribute('transform')).toMatch(/^translate\([\d.]+,[\d.]+\)$/);
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
  });
  it('supports attachment-only uploads without changing the body', async () => {
    const network = setupNetwork(); const { container } = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await screen.findByRole('button', { name: /image.png.*КБ/ });
    expect(network.notes()[0].body).toBe(first.body);
    expect(network.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  });
  it('duplicates attachments into a local draft rather than sharing their ownership', async () => {
    const network = setupNetwork([{ ...first, body: `![image.png](attachment:${attachment.attachment_id})`, attachments: [attachment] }]); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Действия с заметкой' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Дублировать' }));
    await screen.findByDisplayValue(`${first.title} — копия`);
    expect(editor().value).toContain('attachment:local-');
    expect(editor().value).not.toContain(attachment.attachment_id);
    expect(screen.getByRole('button', { name: /image.png.*КБ/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Вставить .* в текст/ })).toBeNull();
    expect(network.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  });
  it('shows folder mutation errors inside the active dialog', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Новая папка' }));
    network.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Папка не создана' } }), { status: 500 }));
    fireEvent.click(screen.getByRole('button', { name: 'Создать' }));
    expect((await within(screen.getByRole('dialog')).findByRole('alert')).textContent).toContain('Папка не создана');
  });
  it('does not intercept hidden shortcuts and keeps drafts through repeated hide/show cycles', async () => {
    const network = setupNetwork();
    const { rerender, container } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Скрытый черновик' } });
    fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
    expect(screen.getByRole('dialog')).toBeTruthy();
    for (let cycle = 0; cycle < 2; cycle++) {
      rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
      expect(container.innerHTML).toBe('');
      for (const key of ['o', 'g', 'e', 's', 'f']) expect(fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey: key === 'f' })).toBe(true);
      expect(fireEvent.keyDown(window, { key: 'n', altKey: true })).toBe(true);
      expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(true);
      expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
      rerender(<KnowledgeBaseWorkspace token="real-token" active />);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(editor().value).toBe('Скрытый черновик');
    }
    expect(fireEvent.keyDown(window, { key: 'o', ctrlKey: true })).toBe(false);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });
  it('retains pending uploads and unload protection while inactive', async () => {
    const network = setupNetwork(); const { rerender } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Новая заметка (Alt+N)' }));
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'pending.png', { type: 'image/png' })] } });
    await screen.findByText('Файлы добавлены в черновик и будут загружены при сохранении.');
    const body = editor().value;
    rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
    const unload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    rerender(<KnowledgeBaseWorkspace token="real-token" active />);
    expect(editor().value).toBe(body);
    expect(screen.getByRole('button', { name: /pending.png.*КБ/ })).toBeTruthy();
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
  it('finishes an in-flight upload on its original note without stealing focus or changing another note', async () => {
    const network = setupNetwork(); const { rerender } = render(<KnowledgeBaseWorkspace token="real-token" />);
    await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'before after' } }); editor().setSelectionRange(7, 7);
    let complete: (response: Response) => void = () => undefined;
    network.fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }));
    fireEvent.paste(editor(), { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    fireEvent.click(screen.getAllByRole('button', { name: second.title })[0]);
    rerender(<KnowledgeBaseWorkspace token="real-token" active={false} />);
    const outside = document.createElement('input'); document.body.appendChild(outside); outside.focus();
    await act(async () => { complete(new Response(JSON.stringify(attachment))); });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(document.activeElement).toBe(outside);
    rerender(<KnowledgeBaseWorkspace token="real-token" active />);
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe(second.title);
    expect(screen.getByText(second.body.split(' #')[0])).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Первый вход/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('before after');
    outside.remove();
  });
  it('persists only layout preferences under an auth-session SHA-256 key', async () => {
    const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    setupNetwork(); const key = await kbPreferenceKey('real-token'); expect(key).toMatch(/^support-hub:kb-ui:v1:[a-f0-9]{64}$/);
    const mounted = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    await waitFor(() => expect(sessionStorage.getItem(key!)).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Правая панель' }));
    fireEvent.click(screen.getByRole('button', { name: 'Свойства' }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Секретный черновик' } });
    await waitFor(() => expect(readKbPreferences(key!)?.right).toBe(false));
    expect(Object.keys(JSON.parse(sessionStorage.getItem(key!)!)).sort()).toEqual(['left', 'pane', 'properties', 'right']);
    expect(sessionStorage.getItem(key!)).not.toMatch(/real-token|Секретный|note-1|body/);
    mounted.unmount();
    const next = render(<KnowledgeBaseWorkspace token="real-token" />); await screen.findByDisplayValue(first.title);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Правая панель' }).getAttribute('aria-pressed')).toBe('false'));
    expect(screen.getByRole('button', { name: 'Свойства' }).getAttribute('aria-expanded')).toBe('false');
    next.rerender(<KnowledgeBaseWorkspace token="another-token" />); await screen.findByDisplayValue(first.title);
    expect(screen.getByRole('button', { name: 'Правая панель' }).getAttribute('aria-pressed')).toBe('true');
    expect(await kbPreferenceKey('another-token')).not.toBe(key);
  });
  it('stages incoming references after successful rename, preserving dirty body and leaving other server notes untouched', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Моя правка [[Вторая заметка#Раздел|Далее]]' } });
    fireEvent.click(screen.getAllByRole('button', { name: second.title })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Новое имя' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText(/Входящие ссылки обновлены только/);
    expect(network.notes()[0].body).toBe(first.body);
    expect(network.calls.filter(call => call.method === 'PUT').map(call => call.path)).toEqual(['/note-2']);
    fireEvent.click(screen.getByRole('tab', { name: /Первый вход/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toBe('Моя правка [[Новое имя#Раздел|Далее]]');
    network.failSave(true); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сохранение отклонено');
    expect(editor().value).toContain('Моя правка');
    expect(editor().value).toContain('[[Новое имя#Раздел|Далее]]');
  });
  it('does not rewrite incoming drafts on failed rename, and stages them after retry', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getAllByRole('button', { name: second.title })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Новое имя' } });
    network.failSave(true); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сохранение отклонено');
    expect(screen.queryByText(/Входящие ссылки обновлены только/)).toBeNull();
    expect(network.notes()[0].body).toContain(second.title);
    network.failSave(false); fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText(/Входящие ссылки обновлены только/);
    fireEvent.click(screen.getByRole('tab', { name: /Первый вход/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect(editor().value).toContain('[[Новое имя|Далее]]');
  });
  it('blocks renaming a server-modified note without losing its draft', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Новый заголовок' } });
    network.notes()[0].body = 'Чужая правка';
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText(/Заметка изменена на сервере/);
    expect((screen.getByLabelText('Название заметки') as HTMLInputElement).value).toBe('Новый заголовок');
    expect(network.calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  });
  it('clears the previous account state on token change', async () => {
    const network = setupNetwork(); const { rerender } = render(<KnowledgeBaseWorkspace token="first-token" />); await screen.findByDisplayValue(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(screen.getByLabelText('Название заметки'), { target: { value: 'Частный черновик' } });
    rerender(<KnowledgeBaseWorkspace token="second-token" />);
    await screen.findByDisplayValue(first.title);
    expect(screen.queryByDisplayValue('Частный черновик')).toBeNull();
    expect(new Headers(network.calls.at(-1)?.init?.headers).get('Authorization')).toBe('Bearer second-token');
  });
});

describe('knowledge base locks, live updates and versions', () => {
  const lockedByOther = { operator_id: 'other', operator_name: 'Мария Петрова', acquired_at: '2026-12-01T10:05:00Z', expires_at: '2099-01-01T00:00:00Z', held_by_me: false };
  const dispatchKb = (type: string, payload: Record<string, unknown>, self = false) => act(() => { window.dispatchEvent(new CustomEvent(KB_LIVE_EVENT, { detail: { type, payload, self } })); });

  it('shows a read-only banner with Moscow time and disables editing when another operator holds the lock', async () => {
    const network = setupNetwork([{ ...first, lock: lockedByOther }, second]); await openWorkspace();
    const banner = screen.getByLabelText('Заметка заблокирована');
    expect(banner.textContent).toBe('Редактирует Мария Петрова · с 13:05');
    expect(banner.textContent).not.toContain('UTC');
    const toggle = screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull();
    expect(network.lockCalls).toHaveLength(0);
  });

  it('acquires the lock on edit, sends expected_updated_at on save and releases the lock', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    await waitFor(() => expect(network.lockCalls.some(call => call.method === 'POST' && call.path === '/note-1/lock')).toBe(true));
    fireEvent.change(editor(), { target: { value: 'Новая версия' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Заметка сохранена');
    const put = network.calls.find(call => call.method === 'PUT');
    expect(JSON.parse(String(put?.init?.body))).toMatchObject({ body: 'Новая версия', expected_updated_at: first.updated_at });
    await waitFor(() => expect(network.lockCalls.some(call => call.method === 'DELETE' && call.path === '/note-1/lock')).toBe(true));
  });

  it('leaves edit mode with a clear message when the lock is taken by someone else', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.setLockConflict({ operator_name: 'Мария Петрова', acquired_at: lockedByOther.acquired_at });
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Заметку редактирует Мария Петрова');
    await waitFor(() => expect(screen.queryByLabelText('Исходный текст заметки')).toBeNull());
    expect(network.calls.some(call => call.method === 'PUT')).toBe(false);
  });

  it('applies live updates for a reader and shows who updated the note', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.setNotes([{ ...first, body: 'Обновлённый текст другим оператором', updated_by: 'Мария', updated_at: '2026-12-01T11:00:00Z' }, second]);
    dispatchKb('kb.article.updated', { article_id: first.article_id, actor_name: 'Мария Петрова', at: '2026-12-01T11:00:00Z' });
    expect(await screen.findByText('Обновлённый текст другим оператором')).toBeTruthy();
    expect(screen.getByText('Обновлено Мария Петрова · 14:00')).toBeTruthy();
  });

  it('never overwrites the local dirty draft on a live update', async () => {
    const network = setupNetwork(); await openWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Режим правки (Ctrl+E)' }));
    fireEvent.change(editor(), { target: { value: 'Мой черновик' } });
    network.setNotes([{ ...first, body: 'Серверный текст', updated_at: '2026-12-01T11:00:00Z' }, second]);
    dispatchKb('kb.article.updated', { article_id: first.article_id, actor_name: 'Мария', at: '2026-12-01T11:00:00Z' });
    await screen.findByText(/Обновлено Мария/);
    expect(editor().value).toBe('Мой черновик');
  });

  it('refreshes the list on folder and delete events without reloading the page', async () => {
    const network = setupNetwork(); await openWorkspace();
    const before = network.calls.filter(call => call.method === 'GET' && call.path === '').length;
    network.setNotes([first]);
    dispatchKb('kb.article.deleted', { article_id: second.article_id, actor_name: 'Мария' });
    await waitFor(() => expect(within(screen.getByLabelText('Проводник')).queryByRole('button', { name: second.title })).toBeNull());
    dispatchKb('kb.folder.changed', { article_id: null });
    await waitFor(() => expect(network.calls.filter(call => call.method === 'GET' && call.path === '').length).toBe(before + 2));
  });

  it('lists versions with author and Moscow time, previews read-only and restores after confirmation', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.setVersions([{ version_id: 'v1', title: first.title, body: 'Старый текст версии', folder_id: 'child', author_name: 'Игорь', created_at: '2026-11-30T09:15:00Z' }]);
    fireEvent.click(screen.getByRole('button', { name: 'История заметки' }));
    const versionsSection = await within(screen.getByRole('dialog')).findByLabelText('Версии');
    expect(versionsSection.textContent).toContain('Игорь');
    expect(versionsSection.textContent).toContain('12:15');
    expect(versionsSection.textContent).not.toContain('UTC');
    fireEvent.click(within(versionsSection).getByRole('button', { name: 'Просмотреть' }));
    expect(within(versionsSection).getByText('Старый текст версии')).toBeTruthy();
    expect(network.calls.filter(call => call.method !== 'GET')).toHaveLength(0);
    fireEvent.click(within(versionsSection).getByRole('button', { name: 'Восстановить' }));
    expect(screen.getByRole('dialog').textContent).toContain('Текущее состояние сохранится как версия');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Восстановить' }));
    await screen.findByText('Версия восстановлена');
    expect(network.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', '/note-1/versions/v1/restore']]);
    expect(network.notes()[0].body).toBe('Старый текст версии');
    expect(await screen.findByText('Старый текст версии')).toBeTruthy();
  });

  it('labels version restore in the history and hides technical events', async () => {
    const network = setupNetwork(); await openWorkspace();
    network.fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ events: [{ action: 'kb.version_restored', actor_name: 'Анна', created_at: first.updated_at, title: first.title }, { action: 'kb.link_added', actor_name: 'Анна', created_at: first.updated_at, title: 'SYSTEM_LINK' }] }), { status: 200 }));
    fireEvent.click(screen.getByRole('button', { name: 'История заметки' }));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(Array.from(dialog.querySelectorAll('.kbw-history > div > b')).map(node => node.textContent)).toEqual(['Восстановлена версия']));
    expect(dialog.textContent).not.toContain('SYSTEM_LINK');
  });
});