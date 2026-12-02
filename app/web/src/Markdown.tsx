import type { ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "./markdown.ts";

function inline(parts: Inline[]): ReactNode[] {
  return parts.map((p, i) =>
    p.type === "strong" ? <strong key={i}>{p.text}</strong> : p.type === "em" ? <em key={i}>{p.text}</em> : p.type === "code" ? <code key={i}>{p.text}</code> : p.text,
  );
}

/** Nests flat list items by depth: deeper items become a sub-list of the item above them. */
function list(items: { depth: number; inline: Inline[] }[], ordered: boolean, depth = 0): ReactNode {
  const out: ReactNode[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i++];
    const children: typeof items = [];
    while (i < items.length && items[i].depth > depth) children.push(items[i++]);
    out.push(
      <li key={out.length}>
        {inline(item.inline)}
        {children.length > 0 && list(children, false, depth + 1)}
      </li>,
    );
  }
  return ordered ? <ol>{out}</ol> : <ul>{out}</ul>;
}

function block(b: Block, key: number): ReactNode {
  switch (b.type) {
    case "h":
      return <p key={key} className="md-heading">{inline(b.inline)}</p>;
    case "list":
      return <div key={key}>{list(b.items, b.ordered)}</div>;
    case "table":
      return (
        <table key={key}>
          <thead>
            <tr>{b.header.map((c, i) => <th key={i}>{inline(c)}</th>)}</tr>
          </thead>
          <tbody>
            {b.rows.map((r, i) => (
              <tr key={i}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    default:
      return (
        <p key={key}>
          {b.lines.map((l, i) => (
            <span key={i}>
              {i > 0 && <br />}
              {inline(l)}
            </span>
          ))}
        </p>
      );
  }
}

export function Markdown({ text }: { text: string }) {
  return <>{parseMarkdown(text).map(block)}</>;
}
