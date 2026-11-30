// Parse only the complete envelope emitted by formatEvent, including its framing newlines.
export function parseChannelMessage(text: string) {
  if (!text.startsWith('<channel source="') || !text.endsWith("\n</channel>"))
    return;
  const openingEnd = text.indexOf(">\n");
  if (openingEnd < 0) return;
  const header = text.slice(0, openingEnd);
  const source = /^<channel source="([A-Za-z0-9_-]+)"/.exec(header);
  if (!source) return;
  const attributes = / ([A-Za-z0-9_]+)="([^"<>]*)"/gy;
  attributes.lastIndex = source[0].length;
  const meta: Record<string, string> = Object.create(null);
  while (attributes.lastIndex < header.length) {
    const match = attributes.exec(header);
    if (!match || match[1] === "source" || Object.hasOwn(meta, match[1]))
      return;
    meta[match[1]] = unescapeText(match[2]);
  }
  const body = text.slice(openingEnd + 2, -"\n</channel>".length);
  if (/[<>]/.test(body)) return;
  return { source: source[1], content: unescapeText(body), meta };
}

function unescapeText(text: string) {
  // Decode &amp; last so a sender's literal "&lt;" stays literal.
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}
