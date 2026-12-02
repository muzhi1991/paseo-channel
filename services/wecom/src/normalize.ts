export interface NormalizedMediaItem {
  mediaType: string;
  originalName: string | null;
  mimeType: string | null;
  metadataJson: string;
  downloadUrl: string;
  aesKey: string | null;
}

export interface NormalizedInboundMessage {
  sourceMessageId: string;
  conversationRef: string | null;
  conversationType: 'single' | 'group' | 'unknown';
  senderRef: string | null;
  messageType: string;
  /** Rendered display text archived into SQLite (may include quoted context). */
  textContent: string;
  /** Strictly the text authored by the current sender (excludes quoted content). */
  authoredText: string;
  /** Quoted text from the referenced message, if present. */
  quotedText: string;
  rawJson: string;
  platformCreatedAt: string | null;
  recordedAt: string;
  media: NormalizedMediaItem[];
}

const SENSITIVE_KEYS = /^(secret|aeskey|aes_key|url|response_url|media_id)$/i;

export function sanitizePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizePayload);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !SENSITIVE_KEYS.test(key))
      .map(([key, child]) => [key, sanitizePayload(child)]),
  );
}

export function normalizeFrame(frame: any, now: Date = new Date()): NormalizedInboundMessage {
  const body = frame?.body;
  if (!body || typeof body !== 'object') throw new Error('Message frame has no body');
  if (typeof body.msgid !== 'string' || !body.msgid) throw new Error('Message has no msgid');

  const messageType = typeof body.msgtype === 'string' ? body.msgtype : 'unknown';
  const recordedAt = now.toISOString();
  const platformCreatedAt = normalizeTime(body.create_time);
  const conversationType =
    body.chattype === 'single' || body.chattype === 'group' ? body.chattype : 'unknown';
  const conversationRef =
    conversationType === 'group' ? (body.chatid ?? null) : (body.from?.userid ?? body.chatid ?? null);

  const authoredText = extractPrimaryText(body);
  const quotedText = extractQuoteText(body.quote).trim();
  const textContent = quotedText
    ? `${formatQuoteBlock(quotedText)}${authoredText ? `\n\n${authoredText}` : ''}`
    : authoredText;

  return {
    sourceMessageId: body.msgid,
    conversationRef: typeof conversationRef === 'string' && conversationRef ? conversationRef : null,
    conversationType,
    senderRef: typeof body.from?.userid === 'string' && body.from.userid ? body.from.userid : null,
    messageType,
    textContent,
    authoredText,
    quotedText,
    rawJson: JSON.stringify(sanitizePayload(frame)),
    platformCreatedAt,
    recordedAt,
    media: extractMedia(body),
  };
}

function normalizeTime(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const date = new Date(num < 1e12 ? num * 1000 : num);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extractMixedText(mixed: any): string {
  return (mixed?.msg_item ?? [])
    .filter((item: any) => item?.msgtype === 'text' && typeof item.text?.content === 'string')
    .map((item: any) => item.text.content)
    .join('\n');
}

function extractPrimaryText(body: any): string {
  if (body.msgtype === 'text') return typeof body.text?.content === 'string' ? body.text.content : '';
  if (body.msgtype === 'voice') return typeof body.voice?.content === 'string' ? body.voice.content : '';
  if (body.msgtype === 'mixed') return extractMixedText(body.mixed);
  return '';
}

function extractQuoteText(quote: any): string {
  if (!quote || typeof quote !== 'object') return '';
  if (quote.msgtype === 'text' && typeof quote.text?.content === 'string') return quote.text.content;
  if (quote.msgtype === 'voice' && typeof quote.voice?.content === 'string') return quote.voice.content;
  if (quote.msgtype === 'mixed') return extractMixedText(quote.mixed);
  return '';
}

function formatQuoteBlock(quotedText: string): string {
  return `> ${quotedText.replace(/\r?\n/g, '\n> ')}`;
}

function extractMedia(body: any): NormalizedMediaItem[] {
  const results: NormalizedMediaItem[] = [];
  const add = (mediaType: string, payload: any, metadata: Record<string, unknown> = {}) => {
    if (!payload?.url || typeof payload.url !== 'string') return;
    results.push({
      mediaType,
      originalName: typeof payload.filename === 'string' ? payload.filename : null,
      mimeType: typeof (payload.content_type ?? payload.mime_type) === 'string'
        ? (payload.content_type ?? payload.mime_type)
        : null,
      metadataJson: JSON.stringify(metadata),
      downloadUrl: payload.url,
      aesKey: typeof payload.aeskey === 'string' ? payload.aeskey : null,
    });
  };

  if (['image', 'file', 'voice', 'video'].includes(body.msgtype)) {
    add(body.msgtype, body[body.msgtype]);
  }
  if (body.msgtype === 'mixed') {
    (body.mixed?.msg_item ?? []).forEach((item: any, index: number) => {
      if (item?.msgtype === 'image') add('image', item.image, { mixed_item_index: index });
    });
  }
  if (body.quote && typeof body.quote === 'object') {
    const q = body.quote;
    if (q.msgtype === 'image') add('image', q.image, { quoted: true });
    else if (q.msgtype === 'file') add('file', q.file, { quoted: true });
    else if (q.msgtype === 'mixed') {
      (q.mixed?.msg_item ?? []).forEach((item: any, index: number) => {
        if (item?.msgtype === 'image') add('image', item.image, { quoted: true, mixed_item_index: index });
      });
    }
  }
  return results;
}
