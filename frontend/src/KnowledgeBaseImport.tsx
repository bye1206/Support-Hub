import { useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { kbRequest } from './knowledge-base-model';
import type { KbFolder } from './knowledge-base-model';
import './KnowledgeBaseImport.css';

export type KbImportPreviewPage = { title: string; folder_path: string; attachments: number; warnings: string[] };
export type KbImportPreview = { dry_run: true; total: number; pages: KbImportPreviewPage[]; warnings: string[] };
export type KbImportSummary = { dry_run: false; created: number; skipped: number; warnings: string[]; folder_id: string | null };

type ImportSelection = { label: string; files: File[] };

type Props = { token: string; folders: KbFolder[]; onClose: () => void; onImported: () => void };

function relativePath(file: File) {
  return (file.webkitRelativePath || file.name).replaceAll('\\', '/');
}

export default function KnowledgeBaseImport({ token, folders, onClose, onImported }: Props) {
  const [selection, setSelection] = useState<ImportSelection | null>(null);
  const [folderId, setFolderId] = useState('');
  const [preview, setPreview] = useState<KbImportPreview | null>(null);
  const [summary, setSummary] = useState<KbImportSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement | null>(null);

  const pick = (selected: File | null) => {
    setPreview(null); setSummary(null); setError('');
    if (!selected) { setSelection(null); return; }
    if (!/\.(html|htm|zip|pdf|docx)$/i.test(selected.name)) { setSelection(null); setError('Поддерживаются файлы .html, .htm, .zip, .pdf и .docx.'); return; }
    setSelection({ label: selected.name, files: [selected] });
  };

  const pickFolder = (selected: FileList | File[] | null) => {
    setPreview(null); setSummary(null); setError('');
    const items = Array.from(selected ?? []).filter(item => item.size >= 0);
    if (!items.length) { setSelection(null); setError('В выбранной папке нет файлов.'); return; }
    if (!items.some(item => /\.(html|htm)$/i.test(item.name))) { setSelection(null); setError('В выбранной папке нет HTML-страницы.'); return; }
    const root = relativePath(items[0]).split('/')[0] || 'папка';
    setSelection({ label: `${root} (${items.length})`, files: items });
  };

  const send = async (dryRun: boolean) => {
    if (!selection || busy) return;
    setBusy(true); setError('');
    const data = new FormData();
    if (selection.files.length === 1 && !selection.files[0].webkitRelativePath) data.append('file', selection.files[0]);
    else selection.files.forEach(item => { data.append('assets', item); data.append('paths', relativePath(item)); });
    data.append('dry_run', String(dryRun));
    if (folderId) data.append('folder_id', folderId);
    try {
      if (dryRun) {
        const result = await kbRequest<KbImportPreview>(token, '/import', { method: 'POST', body: data });
        setPreview(result); setSummary(null);
      } else {
        const result = await kbRequest<KbImportSummary>(token, '/import', { method: 'POST', body: data });
        setSummary(result); setPreview(null); setSelection(null);
        if (inputRef.current) inputRef.current.value = '';
        if (folderRef.current) folderRef.current.value = '';
        onImported();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось выполнить операцию. Повторите попытку.');
    } finally {
      setBusy(false);
    }
  };

  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault(); setDragOver(false);
    pick(event.dataTransfer.files?.[0] ?? null);
  };

  return (
    <div className="kbi-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <div className="kbi" role="dialog" aria-modal="true" aria-label="Импорт заметок из Confluence">
        <div className="kbi-head"><b>Импорт заметок</b><button type="button" className="kbi-close" aria-label="Закрыть диалог" onClick={onClose}>×</button></div>
        <div className="kbi-body">
          <p className="kbi-muted">Поддерживается: Confluence (экспорт пространства в HTML, .zip), отдельные .html страницы, PDF и DOCX. Каждая страница станет отдельной заметкой; иерархия страниц — папками, а ссылки между страницами — вики-ссылками.</p>
          <div className={`kbi-drop ${dragOver ? 'is-over' : ''}`} role="button" tabIndex={0} aria-label="Выберите или перетащите файл" onClick={() => inputRef.current?.click()} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inputRef.current?.click(); } }}
            onDragOver={event => { event.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)} onDrop={drop}>
            {selection ? <b>{selection.label}</b> : 'Выберите файл или перетащите его сюда'}
            <small className="kbi-hint">.html, .htm, .zip, .pdf или .docx до 200 МБ</small>
          </div>
          <input ref={inputRef} type="file" accept=".html,.htm,.zip,.pdf,.docx" hidden aria-label="Файл импорта" onChange={event => { pick(event.target.files?.[0] ?? null); event.target.value = ''; }} />
          <button type="button" className="kbi-button kbi-folder" onClick={() => folderRef.current?.click()} disabled={busy}>Выбрать папку</button>
          <input ref={node => { folderRef.current = node; node?.setAttribute('webkitdirectory', ''); node?.setAttribute('directory', ''); }} className="kbi-folder-input" type="file" aria-label="Папка сохранённой страницы" multiple onChange={event => { pickFolder(event.target.files); event.currentTarget.value = ''; }} />
          <label className="kbi-field">Папка назначения
            <select value={folderId} onChange={event => setFolderId(event.target.value)} disabled={busy}>
              <option value="">Корень</option>
              {folders.map(folder => <option key={folder.folder_id} value={folder.folder_id}>{folder.name}</option>)}
            </select>
          </label>
          {error && <div className="kbi-error" role="alert">{error}</div>}
          {busy && <p className="kbi-status" role="status">{preview ? 'Импорт выполняется…' : 'Проверка файла…'}</p>}
          {summary && <div className="kbi-summary" role="status">Импорт завершён: создано заметок — {summary.created}, пропущено — {summary.skipped}.{summary.folder_id ? ' Заметки добавлены в новую папку «Импорт».' : ''}</div>}
          {summary && summary.warnings.length > 0 && <div className="kbi-warnings"><b>Предупреждения:</b><ul>{summary.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></div>}
          {preview && <>
            <div className="kbi-preview" tabIndex={0} aria-label="Предпросмотр импорта">
              <table className="kbi-table">
                <thead><tr><th>Страница</th><th>Папка</th><th>Вложения</th><th>Предупреждения</th></tr></thead>
                <tbody>
                  {preview.pages.map(page => (
                    <tr key={page.title}>
                      <td>{page.title}</td>
                      <td>{page.folder_path || 'Корень'}</td>
                      <td>{page.attachments || '—'}</td>
                      <td>{page.warnings.length ? page.warnings.join('; ') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!preview.pages.length && <p className="kbi-muted">В файле не найдено ни одной страницы.</p>}
            {preview.warnings.length > 0 && <div className="kbi-warnings"><b>Предупреждения:</b><ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></div>}
          </>}
          <div className="kbi-actions">
            <button type="button" className="kbi-button" onClick={onClose} disabled={busy}>{summary ? 'Закрыть' : 'Отмена'}</button>
            {!summary && <button type="button" className="kbi-button" onClick={() => void send(true)} disabled={!selection || busy}>Проверить</button>}
            {!summary && <button type="button" className="kbi-button kbi-primary" onClick={() => void send(false)} disabled={!selection || busy || !preview}>Импортировать</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
