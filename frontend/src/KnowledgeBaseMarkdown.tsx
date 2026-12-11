import { Fragment, createElement, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { attachmentBlob, safeLink } from './knowledge-base-model';
import type { KbAttachment } from './knowledge-base-model';

type MarkdownProps = {
  body: string;
  token: string;
  attachments: KbAttachment[];
  pending?: { id: string; file: File }[];
  exists: (title: string) => boolean;
  onWiki: (title: string) => void;
  onTag: (tag: string) => void;
  onTask: (line: number, checked: boolean) => void;
  onDownload: (attachment: KbAttachment) => void;
  onError: (message: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
};

function KbInlineImage({ token, attachment }: { token: string; attachment: KbAttachment }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    void attachmentBlob(token, attachment.attachment_id, controller.signal).then(blob => {
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => setUrl(''));
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [token, attachment.attachment_id]);
  return url
    ? <img className="kbw-inline-image" src={url} alt={attachment.file_name} />
    : <span>{attachment.file_name}</span>;
}

function CodeBlock({ text, language, onError }: { text: string; language: string; onError: (message: string) => void }) {
  const [copied, setCopied] = useState(false);
  return <div className="kbw-code"><button className="kbw-copy" onClick={() => {
    if (!navigator.clipboard?.writeText) { onError('Буфер обмена недоступен. Выделите и скопируйте код вручную.'); return; }
    void navigator.clipboard.writeText(text).then(() => setCopied(true)).catch(() => onError('Не удалось скопировать код. Проверьте разрешение буфера обмена.'));
  }}>{copied ? 'Скопировано' : 'Копировать'}</button><pre aria-label={language || 'Код'}>{text.split(/(\{\{[^}]+\}\})/g).map((part, index) => part.startsWith('{{') ? <span className="kbw-variable" key={index}>{part}</span> : part)}</pre></div>;
}

export default function KnowledgeBaseMarkdown(props: MarkdownProps) {
  const inline = (text: string, depth = 0): ReactNode[] => {
    if (depth > 8) return [text];
    const pattern = /`([^`]+)`|\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|(!?)\[([^\]]*)\]\(([^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~|==([^=]+)==|\{\{([^}]+)\}\}|(^|[\s(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;
    const nodes: ReactNode[] = [];
    let end = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      nodes.push(text.slice(end, start));
      let node: ReactNode;
      if (match[1] !== undefined) node = <code>{match[1]}</code>;
      else if (match[2] !== undefined) {
        const title = match[2].split('#')[0].trim();
        node = <button className={`kbw-link ${props.exists(title) ? '' : 'kbw-missing'}`} onClick={() => props.onWiki(title)} title={props.exists(title) ? title : `Создать «${title}»`}>{match[3] || match[2]}</button>;
      } else if (match[6] !== undefined) {
        const target = match[6];
        const linked = target.toLowerCase().startsWith('attachment:')
          ? props.attachments.find(item => item.attachment_id.toLowerCase() === target.slice(11).toLowerCase())
          : undefined;
        if (linked?.mime_type.startsWith('image/')) node = <KbInlineImage token={props.token} attachment={linked} />;
        else if (linked) node = <span>{match[5] || linked.file_name}</span>;
        else {
          const href = safeLink(target);
          node = href ? <a href={href} target="_blank" rel="noopener noreferrer">{match[5] || href}</a> : <span>{match[5] || target}</span>;
        }
      } else if (match[7] !== undefined) node = <strong>{inline(match[7], depth + 1)}</strong>;
      else if (match[8] !== undefined) node = <em>{inline(match[8], depth + 1)}</em>;
      else if (match[9] !== undefined) node = <del>{inline(match[9], depth + 1)}</del>;
      else if (match[10] !== undefined) node = <mark>{inline(match[10], depth + 1)}</mark>;
      else if (match[11] !== undefined) node = <span className="kbw-variable">{'{{'}{match[11]}{'}}'}</span>;
      else node = <>{match[12]}<button className="kbw-pill" onClick={() => props.onTag(match[13])}>#{match[13]}</button></>;
      nodes.push(<Fragment key={start}>{node}</Fragment>);
      end = start + match[0].length;
    }
    nodes.push(text.slice(end));
    return nodes;
  };
  const visible = props.attachments.reduce((text, item) => text.replaceAll(`Изображение: ${item.file_name}`, ''), props.body);
  const lines = visible.replace(/\battachment:(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|local-[\w-]+)(?!\))/gi, '').replace(/\r/g, '').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;
  const listPattern = /^\s*([-*+] |\d+\. )(.*)/;
  const special = (line: string) => /^(?:`{3,}|~{3,}|#{1,6}\s|>|\s*[-*+] |\s*\d+\. |\s*$|(?:-{3,}|\*{3,})\s*$)/.test(line);
  while (index < lines.length) {
    const line = lines[index];
    const key = index;
    const fence = line.match(/^(`{3,}|~{3,})(.*)/);
    const heading = line.match(/^(#{1,6})\s+(.*)/);
    if (fence) {
      const code: string[] = [];
      index++;
      while (index < lines.length && !(lines[index].startsWith(fence[1]) && lines[index].slice(fence[1].length).trim() === '')) code.push(lines[index++]);
      index++;
      blocks.push(<CodeBlock key={key} text={code.join('\n')} language={fence[2].trim()} onError={props.onError} />);
    } else if (heading) {
      blocks.push(createElement(`h${heading[1].length}`, { key, id: `kbw-heading-${key}` }, inline(heading[2])));
      index++;
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key} />); index++;
    } else if (line.startsWith('>')) {
      const quote: ReactNode[] = [];
      while (index < lines.length && lines[index].startsWith('>')) { quote.push(<Fragment key={index}>{inline(lines[index].replace(/^>\s?/, ''))}<br /></Fragment>); index++; }
      blocks.push(<blockquote key={key}>{quote}</blockquote>);
    } else if (listPattern.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const start = Number(line.match(/^\s*(\d+)\./)?.[1] || 1);
      const items: ReactNode[] = [];
      while (index < lines.length && listPattern.test(lines[index]) && /^\s*\d+\./.test(lines[index]) === ordered) {
        const lineNumber = index;
        const content = lines[index].replace(listPattern, '$2');
        const task = content.match(/^\[([ xX])\]\s(.*)/);
        items.push(task ? <li key={index} className="kbw-task"><input type="checkbox" aria-label={task[2]} checked={task[1] !== ' '} disabled={props.disabled || props.readOnly !== false} onChange={event => { if (!props.disabled && props.readOnly === false) props.onTask(lineNumber, event.target.checked); }} /><span>{inline(task[2])}</span></li> : <li key={index}>{inline(content)}</li>);
        index++;
      }
      blocks.push(ordered ? <ol key={key} start={start}>{items}</ol> : <ul key={key}>{items}</ul>);
    } else if (!line.trim()) index++;
    else {
      const paragraph: ReactNode[] = [];
      do { paragraph.push(<Fragment key={index}>{paragraph.length > 0 && <br />}{inline(lines[index])}</Fragment>); index++; } while (index < lines.length && !special(lines[index]));
      blocks.push(<p key={key}>{paragraph}</p>);
    }
  }
  return <div className="kbw-rendered">{blocks.length ? blocks : <p className="kbw-muted">Заметка пуста. Нажмите на карандаш или Ctrl+E, чтобы начать писать.</p>}</div>;
}
