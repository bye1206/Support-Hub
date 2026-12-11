export type KbAttachment = {
  attachment_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
};

export type KbArticle = {
  article_id: string;
  title: string;
  body: string;
  folder_id: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  deleted_at?: string | null;
  deleted_by?: string | null;
  attachments: KbAttachment[];
  lock?: KbLock | null;
  links?: string[];
};

export type KbLock = { operator_id: string; operator_name: string | null; acquired_at: string; expires_at: string; held_by_me?: boolean };
export type KbVersion = { version_id: string; title: string; body: string; folder_id: string | null; author_name: string | null; created_at: string };
export type KbLiveEvent = { type: string; payload: { article_id?: string | null; actor_name?: string | null; reason?: string | null; at?: string | null }; self: boolean };
export const KB_LIVE_EVENT = 'support-hub:kb-event';
export const KB_LOCK_HEARTBEAT_MS = 60000;

export type KbFolder = { folder_id: string; name: string; parent_id: string | null };
export type KbHistoryEvent = { action: string; actor_name: string | null; created_at: string; title?: string | null };
export type KbDraft = { title: string; body: string; folder_id: string | null; pending: { id: string; file: File }[]; baseUpdatedAt?: string };

let localSequence = 0;

export function kbLocalId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${++localSequence}`;
}

export function uniqueDraftTitle(title: string, articles: KbArticle[], drafts: Record<string, KbDraft>): string {
  const titles = new Set([...articles.map(article => article.title), ...Object.values(drafts).map(draft => draft.title)].map(value => value.trim().toLocaleLowerCase()));
  const base = title.trim() || 'Без названия';
  let candidate = base.slice(0, 200); let count = 1;
  while (titles.has(candidate.toLocaleLowerCase())) {
    const suffix = ` ${++count}`;
    candidate = base.slice(0, 200 - suffix.length) + suffix;
  }
  return candidate;
}

export type KbUiPreferences = { left: boolean; right: boolean; properties: boolean; pane: 'files' | 'search' | 'tags' };

export async function kbPreferenceKey(token: string): Promise<string | null> {
  if (!token || !globalThis.crypto?.subtle) return null;
  try {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`support-hub:kb-ui:v1:${token}`));
    return `support-hub:kb-ui:v1:${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch { return null; }
}

export function readKbPreferences(key: string): KbUiPreferences | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!value || typeof value !== 'object') return null;
    const prefs = value as Partial<KbUiPreferences>;
    if (typeof prefs.left !== 'boolean' || typeof prefs.right !== 'boolean' || typeof prefs.properties !== 'boolean' || !['files', 'search', 'tags'].includes(prefs.pane ?? '')) return null;
    return { left: prefs.left, right: prefs.right, properties: prefs.properties, pane: prefs.pane as KbUiPreferences['pane'] };
  } catch { return null; }
}

export function writeKbPreferences(key: string, prefs: KbUiPreferences): void {
  try { sessionStorage.setItem(key, JSON.stringify({ left: prefs.left, right: prefs.right, properties: prefs.properties, pane: prefs.pane })); } catch { return; }
}

function mapWikiReferences(body: string, replace: (match: string, title: string, suffix: string) => string): string {
  let fence = '';
  return body.split('\n').map(line => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
      return line;
    }
    if (marker) { fence = marker[1]; return line; }
    return line.replace(/(`+)[\s\S]*?\1|\\\[\[|\[\[([^\]|#]+)((?:#[^\]|]*)?(?:\|[^\]]*)?)\]\]/g, (match, code: string | undefined, title: string | undefined, suffix: string) => {
      if (code || title === undefined) return match;
      return replace(match, title, suffix);
    });
  }).join('\n');
}

export function rewriteWikiReferences(body: string, from: string, to: string): string {
  return mapWikiReferences(body, (match, title, suffix) => {
    if (title.trim().toLocaleLowerCase() !== from.trim().toLocaleLowerCase()) return match;
    const leading = title.match(/^\s*/)?.[0] ?? '';
    const trailing = title.match(/\s*$/)?.[0] ?? '';
    return `[[${leading}${to}${trailing}${suffix}]]`;
  });
}

export function removeWikiReferences(body: string, target: string): string {
  return mapWikiReferences(body, (match, title, suffix) => title.trim().toLocaleLowerCase() === target.trim().toLocaleLowerCase() ? (suffix.includes('|') ? suffix.slice(suffix.indexOf('|') + 1) : title.trim() + suffix) : match);
}

export function isKbDraftDirty(id: string, draft: KbDraft | undefined, saved: KbArticle | undefined): boolean {
  return id.startsWith('draft:') || !!draft && (!saved || draft.pending.length > 0 || draft.title !== saved.title || draft.body !== saved.body || draft.folder_id !== saved.folder_id);
}

export function stageWikiRename(articles: KbArticle[], drafts: Record<string, KbDraft>, from: string, to: string): Record<string, KbDraft> {
  const next = { ...drafts };
  const ids = new Set([...articles.map(article => article.article_id), ...Object.keys(drafts)]);
  for (const id of ids) {
    const article = articles.find(item => item.article_id === id);
    const base = drafts[id] ?? (article ? { title: article.title, body: article.body, folder_id: article.folder_id, pending: [] } : undefined);
    if (!base) continue;
    const body = rewriteWikiReferences(base.body, from, to);
    if (body !== base.body) next[id] = { ...base, body };
  }
  return next;
}

export function withoutCode(body: string): string {
  return body.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, '').replace(/`[^`\n]*`/g, '');
}

export function wikiLinks(body: string): string[] {
  const titles = new Map<string, string>();
  mapWikiReferences(body, (match, title) => { titles.set(title.trim().toLocaleLowerCase(), title.trim()); return match; });
  return [...titles.values()];
}

export function tagsOf(body: string): string[] {
  return [...new Set([...withoutCode(body).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu)].map(match => match[1]))];
}

export function headings(body: string): { level: number; title: string; line: number }[] {
  let fence = '';
  const result: { level: number; title: string; line: number }[] = [];
  body.split('\n').forEach((text, line) => {
    const marker = text.match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = '';
    } else if (!fence) {
      const match = text.match(/^(#{1,6})\s+(.*)/);
      if (match) result.push({ level: match[1].length, title: match[2], line });
    }
  });
  return result;
}

export function folderPath(folders: KbFolder[], id: string | null): string[] {
  const path: string[] = [];
  const visited = new Set<string>();
  while (id && !visited.has(id)) {
    visited.add(id);
    const folder = folders.find(item => item.folder_id === id);
    if (!folder) break;
    path.unshift(folder.name);
    id = folder.parent_id;
  }
  return path;
}

export function canMoveFolder(folders: KbFolder[], id: string, parent: string | null): boolean {
  const visited = new Set<string>([id]);
  while (parent) {
    if (visited.has(parent)) return false;
    visited.add(parent);
    parent = folders.find(folder => folder.folder_id === parent)?.parent_id ?? null;
  }
  return true;
}

export function searchQuery(query: string): { terms: string[]; tags: string[]; paths: string[] } {
  const result = { terms: [] as string[], tags: [] as string[], paths: [] as string[] };
  const tokens = query.match(/(?:tag:|path:)?"[^"]+"|\S+/gi) ?? [];
  tokens.forEach(token => {
    const lower = token.toLocaleLowerCase();
    if (lower.startsWith('tag:')) result.tags.push(lower.slice(4).replaceAll('"', '').replace(/^#/, ''));
    else if (lower.startsWith('path:')) result.paths.push(lower.slice(5).replaceAll('"', ''));
    else result.terms.push(lower.replaceAll('"', ''));
  });
  return result;
}

export function searchArticles(articles: KbArticle[], folders: KbFolder[], query: string): KbArticle[] {
  const { terms, tags, paths } = searchQuery(query);
  return articles.filter(article => {
    const path = folderPath(folders, article.folder_id).join('/').toLocaleLowerCase();
    const articleTags = tagsOf(article.body).map(tag => tag.toLocaleLowerCase());
    const text = `${article.title}\n${article.body}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term)) && tags.every(tag => articleTags.includes(tag)) && paths.every(part => path.includes(part));
  }).sort((a, b) => Number(terms.some(term => b.title.toLocaleLowerCase().includes(term))) - Number(terms.some(term => a.title.toLocaleLowerCase().includes(term))));
}

export function searchArchivedArticles(articles: KbArticle[], query: string): KbArticle[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const deletedTime = (article: KbArticle) => Date.parse(article.deleted_at ?? '') || 0;
  return articles.filter(article => {
    const text = `${article.title}\n${stripKbAttachmentReferences(article.body, article.attachments)}\n${article.deleted_by ?? ''}\n${article.attachments.map(item => item.file_name).join('\n')}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => deletedTime(b) - deletedTime(a));
}

export function fuzzyMatch(title: string, query: string): boolean {
  let index = 0;
  const needle = query.trim().toLocaleLowerCase();
  for (const char of title.toLocaleLowerCase()) {
    if (char === needle[index]) index++;
  }
  return index === needle.length;
}

export function safeLink(value: string): string | null {
  return /^(https?:\/\/|mailto:)[^\s<>]+$/i.test(value) ? value : null;
}

export function stripKbAttachmentReferences(body: string, attachments: KbAttachment[] = []): string {
  const withoutCaptions = attachments.reduce((text, item) => text.replaceAll(`Изображение: ${item.file_name}`, ''), body);
  return withoutCaptions.replace(/!?\[([^\]\n]*)\]\(([^\s)]+)\)|\battachment:(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|local-[\w-]+)/gi, (match, label: string | undefined, target: string | undefined) => {
    if (target === undefined) return '';
    if (!target.toLowerCase().startsWith('attachment:')) return match;
    const attachment = attachments.find(item => item.attachment_id.toLowerCase() === target.slice(11).toLowerCase());
    return label === attachment?.file_name || /^\(?скриншот\s+\d+\)?$/i.test(label?.trim() ?? '') ? '' : label ?? '';
  });
}

export function clipboardFiles(data: Pick<DataTransfer, 'files' | 'items'> | null): File[] {
  const files = Array.from(data?.files ?? []);
  if (files.length) return files;
  return Array.from(data?.items ?? []).flatMap(item => {
    if (item.kind !== 'file') return [];
    try {
      const file = item.getAsFile?.();
      return file ? [file] : [];
    } catch { return []; }
  });
}

export class KbRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'KbRequestError';
  }
}

export async function kbRequest<T>(token: string, path = '', init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api/v1/admin/kb${path}`, { ...init, headers });
  if (!response.ok) {
    let message = response.status === 413 ? 'Файл слишком большой (413). Уменьшите размер файла или обратитесь к администратору для проверки лимита загрузки сервера и прокси.' : `Ошибка ${response.status}`;
    try {
      const data = await response.json();
      message = data.error?.message || data.message || (typeof data.detail === 'string' ? data.detail : message);
    } catch { if (response.status !== 413) message = `${message}: ${response.statusText || 'запрос не выполнен'}`; }
    throw new KbRequestError(message, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export async function attachmentBlob(token: string, id: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(`/api/v1/admin/kb/attachments/${encodeURIComponent(id)}/file`, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (!response.ok) throw new Error(`Не удалось загрузить вложение (${response.status})`);
  return response.blob();
}

const moscowClockFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
const moscowDateFormat = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function kbMoscowClock(value?: string | null): string {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? moscowClockFormat.format(time) : '';
}

export function kbMoscowDateTime(value?: string | null): string {
  const time = Date.parse(value ?? '');
  return Number.isFinite(time) ? moscowDateFormat.format(time) : '—';
}

export function foreignLock(article: Pick<KbArticle, 'lock'> | undefined, now = Date.now()): KbLock | null {
  const lock = article?.lock;
  if (!lock || lock.held_by_me) return null;
  return Date.parse(lock.expires_at) > now ? lock : null;
}

export function lockBannerText(lock: KbLock): string {
  const since = kbMoscowClock(lock.acquired_at);
  return `Редактирует ${lock.operator_name || 'другой оператор'}${since ? ` · с ${since}` : ''}`;
}

export type KbRelation = { article: KbArticle; explicit: boolean; inText: boolean };

function findByTitle(articles: KbArticle[], title: string): KbArticle | undefined {
  const key = title.trim().toLocaleLowerCase();
  return articles.find(article => article.title.trim().toLocaleLowerCase() === key);
}

export function outgoingRelations(source: KbArticle, articles: KbArticle[]): KbRelation[] {
  const result = new Map<string, KbRelation>();
  for (const id of source.links ?? []) {
    const article = articles.find(item => item.article_id === id);
    if (article && article.article_id !== source.article_id) result.set(id, { article, explicit: true, inText: false });
  }
  for (const title of wikiLinks(source.body)) {
    const article = findByTitle(articles, title);
    if (!article || article.article_id === source.article_id) continue;
    const existing = result.get(article.article_id);
    result.set(article.article_id, { article, explicit: existing?.explicit ?? false, inText: true });
  }
  return [...result.values()];
}

export function incomingRelations(target: KbArticle, articles: KbArticle[]): KbArticle[] {
  return articles.filter(article => article.article_id !== target.article_id && outgoingRelations(article, [target]).length > 0);
}

export function kbKeepaliveUnlock(token: string, id: string): void {
  try {
    void fetch(`/api/v1/admin/kb/${encodeURIComponent(id)}/lock`, { method: 'DELETE', keepalive: true, headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
  } catch { return; }
}