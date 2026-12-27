export const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const inline = (line: string) => esc(line)
  .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)*]+)\)/g, '<a href="$2">$1</a>')
  .replace(/\*\*(\S|\S.*?\S)\*\*/g, '<b>$1</b>').replace(/\*(\S|\S.*?\S)\*/g, '<i>$1</i>');

/** The user's own report text as HTML: a little Markdown, with every line break kept. Everything else is escaped. */
export function rich(text: string): string {
  let html = '', list = false;
  for (const line of text.trimEnd().split(/\r?\n/)) {
    const item = /^\s*[-*]\s+(.+)/.exec(line), title = /^#{1,3}\s+(.+)/.exec(line);
    if (Boolean(item) !== list) { html += list ? '</ul>' : '<ul>'; list = !list; }
    html += item ? `<li>${inline(item[1]!)}</li>` : title ? `<h3>${inline(title[1]!)}</h3>` : `<p>${inline(line) || '<br>'}</p>`;
  }
  return html + (list ? '</ul>' : '');
}
