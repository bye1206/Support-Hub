import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import KnowledgeBaseImport from './KnowledgeBaseImport';
import KnowledgeBaseWorkspace from './KnowledgeBaseWorkspace';
import type { KbFolder } from './knowledge-base-model';

const folders: KbFolder[] = [{ folder_id: 'f1', name: 'База', parent_id: null }];
const preview = {
  dry_run: true as const,
  total: 2,
  warnings: ['Вложение «old.png» не найдено в архиве и пропущено.'],
  pages: [
    { title: 'Главная', folder_path: '', attachments: 1, warnings: [] },
    { title: 'Настройка', folder_path: 'Главная', attachments: 0, warnings: ['Вложение «doc.pdf» пропущено: файл пустой или больше 50 МБ.'] },
  ],
};
const summary = { dry_run: false as const, created: 2, skipped: 0, warnings: [], folder_id: 'root-import' };

function stubImport(respond: (dryRun: boolean) => Response) {
  const calls: { path: string; dryRun: boolean; folderId: string }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/import')) {
      const body = init?.body as FormData;
      const dryRun = String(body.get('dry_run')) === 'true';
      calls.push({ path, dryRun, folderId: String(body.get('folder_id') ?? '') });
      return respond(dryRun);
    }
    if (path.endsWith('/folders')) return Response.json({ folders });
    if (path.endsWith('/admin/kb')) return Response.json({ articles: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function pickFile(name = 'space.zip') {
  const input = screen.getByLabelText('Файл импорта') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['<html></html>'], name, { type: 'application/zip' })] } });
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('knowledge base import dialog', () => {
  it('checks the file, shows the preview and imports on demand', async () => {
    const network = stubImport(dryRun => Response.json(dryRun ? preview : summary));
    render(<KnowledgeBaseImport token="t" folders={folders} onClose={() => undefined} onImported={() => undefined} />);
    expect(screen.getByText(/Поддерживается: Confluence/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Выбрать папку' })).toBeTruthy();
    expect(screen.getByLabelText('Папка сохранённой страницы').hasAttribute('webkitdirectory')).toBe(true);
    expect((screen.getByRole('button', { name: 'Проверить' }) as HTMLButtonElement).disabled).toBe(true);
    pickFile();
    fireEvent.change(screen.getByLabelText('Папка назначения'), { target: { value: 'f1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    await screen.findByRole('table');
    expect(screen.getAllByText('Главная')).toHaveLength(2);
    expect(screen.getByText('Настройка')).toBeTruthy();
    expect(screen.getByText(/doc.pdf/)).toBeTruthy();
    expect(screen.getByText(/old.png/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Импортировать' }));
    await screen.findByText(/Импорт завершён: создано заметок — 2, пропущено — 0/);
    expect(network.calls.map(call => call.dryRun)).toEqual([true, false]);
    expect(network.calls[0].folderId).toBe('f1');
  });

  it('reports server errors in Russian and keeps the dialog usable', async () => {
    stubImport(() => Response.json({ error: { message: 'Архив содержит небезопасные пути файлов' } }, { status: 422 }));
    render(<KnowledgeBaseImport token="t" folders={folders} onClose={() => undefined} onImported={() => undefined} />);
    pickFile('evil.zip');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    await screen.findByRole('alert');
    expect(screen.getByText('Архив содержит небезопасные пути файлов')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Импортировать' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('sends a saved-page folder as files and relative paths', async () => {
    const network = stubImport(() => Response.json(preview));
    render(<KnowledgeBaseImport token="t" folders={folders} onClose={() => undefined} onImported={() => undefined} />);
    const html = new File(['<html></html>'], 'page.html', { type: 'text/html' });
    const image = new File(['png'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(html, 'webkitRelativePath', { value: 'Page/page.html' });
    Object.defineProperty(image, 'webkitRelativePath', { value: 'Page/Page_files/shot.png' });
    fireEvent.change(screen.getByLabelText('Папка сохранённой страницы'), { target: { files: [html, image] } });
    expect(screen.getByText('Page (2)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    await screen.findByRole('table');
    const body = network.fetchMock.mock.calls[0][1]?.body as FormData;
    expect(body.getAll('paths')).toEqual(['Page/page.html', 'Page/Page_files/shot.png']);
    expect(body.getAll('assets')).toHaveLength(2);
    expect(body.get('file')).toBeNull();
  });

  it('rejects unsupported file types before any request', () => {
    const network = stubImport(() => Response.json(preview));
    render(<KnowledgeBaseImport token="t" folders={folders} onClose={() => undefined} onImported={() => undefined} />);
    pickFile('notes.txt');
    expect(screen.getByRole('alert').textContent).toContain('Поддерживаются файлы .html, .htm, .zip, .pdf и .docx');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    expect(network.calls).toHaveLength(0);
  });

  it('opens from the explorer toolbar and closes on cancel', async () => {
    stubImport(() => Response.json(preview));
    render(<KnowledgeBaseWorkspace token="t" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Импорт заметок' }));
    await screen.findByRole('dialog', { name: 'Импорт заметок из Confluence' });
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Импорт заметок из Confluence' })).toBeNull());
  });
});
