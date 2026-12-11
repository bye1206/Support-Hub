import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";
import type { VFile } from "vfile";
import { safeLink } from "./knowledge-base-model";
import "./MessageMarkdown.css";

type Props = { text: string; className?: string };

function remarkChatText() {
  return (tree: Root, file: VFile) => {
    const source = String(file);
    const plain = tree.children.every(node => node.type === "paragraph"
      && node.children.every(child => child.type === "text")
      && node.children.map(child => child.type === "text" ? child.value : "").join("")
        === source.slice(node.position?.start.offset, node.position?.end.offset).replace(/\r\n?/g, "\n"));
    if (plain) {
      tree.children = source ? [{
        type: "paragraph",
        data: { hProperties: { className: ["message-markdown-plain"] } },
        children: [{ type: "text", value: source }],
      }] : [];
      return;
    }
    const visit = (node: Root | RootContent) => {
      if (!("children" in node)) return;
      const children: RootContent[] = [];
      for (const child of node.children) {
        if (child.type === "text") {
          child.value.split(/\r\n?|\n/).forEach((value, index) => {
            if (index) children.push({ type: "break" });
            if (value) children.push({ type: "text", value });
          });
        } else {
          visit(child);
          children.push(child);
        }
      }
      Object.assign(node, { children });
    };
    visit(tree);
  };
}

const components: Components = {
  a: ({ href, title, children }) => {
    const url = safeLink(href ?? "");
    return url
      ? <a href={url} title={title} target="_blank" rel="noopener noreferrer">{children}</a>
      : <span>{children}</span>;
  },
  img: ({ alt }) => <span className="message-markdown-image">{alt || "Изображение"}</span>,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly aria-label={checked ? "Выполнено" : "Не выполнено"} />,
  p: ({ children, className }) => <p className={["message-markdown-paragraph", className].filter(Boolean).join(" ")}>{children}</p>,
  pre: ({ children }) => <pre tabIndex={0} aria-label="Блок кода">{children}</pre>,
  table: ({ children }) => <div className="message-markdown-table" tabIndex={0} role="region" aria-label="Таблица"><table>{children}</table></div>,
};

const remarkPlugins = [remarkGfm, remarkChatText];

function MessageMarkdown({ text, className }: Props) {
  return <div className={["message-markdown", className].filter(Boolean).join(" ")}>
    <ReactMarkdown remarkPlugins={remarkPlugins} components={components} urlTransform={url => safeLink(url) ?? ""}>{text}</ReactMarkdown>
  </div>;
}

export default memo(MessageMarkdown);
