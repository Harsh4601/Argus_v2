// A small Markdown subset for assistant replies: paragraphs, headings, bullet and numbered
// lists (nested by indent), tables, **bold**, *italic* and `code`. It produces a tree that
// React renders as elements, never as HTML, so text from tool results (an employee name, say)
// can't inject markup.

export type Inline = { type: "text" | "strong" | "em" | "code"; text: string };

export type Block =
  | { type: "p"; lines: Inline[][] }
  | { type: "h"; level: number; inline: Inline[] }
  | { type: "list"; ordered: boolean; items: { depth: number; inline: Inline[] }[] }
  | { type: "table"; header: Inline[][]; rows: Inline[][][] };

const LIST_ITEM = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{0,}:?\s*\|?\s*$/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const re = /\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`|(?<![\w*])\*(?!\s)([^*]+?)(?<!\s)\*(?![\w*])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ type: "text", text: text.slice(last, m.index) });
    if (m[1] !== undefined || m[2] !== undefined) out.push({ type: "strong", text: m[1] ?? m[2] });
    else if (m[3] !== undefined) out.push({ type: "code", text: m[3] });
    else out.push({ type: "em", text: m[4] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => parseInline(c.trim()));

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: "h", level: heading[1].length, inline: parseInline(heading[2]) });
      i++;
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] ?? "")) {
      const header = cells(line);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i])) rows.push(cells(lines[i++]));
      blocks.push({ type: "table", header, rows });
      continue;
    }
    const first = line.match(LIST_ITEM);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const items: { depth: number; inline: Inline[] }[] = [];
      const base = first[1].length;
      while (i < lines.length) {
        const m = lines[i].match(LIST_ITEM);
        if (!m) break;
        items.push({ depth: Math.max(0, Math.floor((m[1].length - base) / 2)), inline: parseInline(m[3]) });
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    const para: Inline[][] = [];
    while (i < lines.length && lines[i].trim() && !LIST_ITEM.test(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !TABLE_ROW.test(lines[i])) {
      para.push(parseInline(lines[i].trim()));
      i++;
    }
    blocks.push({ type: "p", lines: para });
  }
  return blocks;
}
