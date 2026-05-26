import TurndownService from 'turndown';

type AdfMark = {
  type?: string;
  attrs?: Record<string, unknown>;
};

type AdfNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNode[];
};

export type AdfMetadata = {
  mentions: AdfMention[];
  inlineCards: AdfInlineCard[];
  media: AdfMedia[];
};

export type AdfMention = {
  accountId: string | null;
  displayText: string | null;
};

export type AdfInlineCard = {
  url: string;
};

export type AdfMedia = {
  id: string | null;
  type: string | null;
  collection: string | null;
  alt: string | null;
};

const turndown = new TurndownService({
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  headingStyle: 'atx',
});

const CONTENT_MACROS = new Set([
  'code',
  'expand',
  'info',
  'note',
  'panel',
  'tip',
  'warning',
]);

export function adfToMarkdown(value: unknown): string {
  if (!isAdfNode(value)) return '';
  return normalizeMarkdown(renderBlocks(value.content ?? []));
}

export function extractAdfMetadata(value: unknown): AdfMetadata {
  const metadata: AdfMetadata = {
    mentions: [],
    inlineCards: [],
    media: [],
  };

  if (isAdfNode(value)) {
    collectAdfMetadata(value, metadata);
  }

  return metadata;
}

export function confluenceStorageToMarkdown(storage: string): string {
  if (!storage.trim()) return '';
  return normalizeMarkdown(turndown.turndown(normalizeConfluenceStorage(storage)));
}

export function textFromHtml(html: string): string {
  return decodeEntities(html).replace(/<[^>]+>/g, '');
}

export function decodeEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 10)),
    )
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function normalizeConfluenceStorage(storage: string): string {
  return storage
    .replace(/<ac:link\b[\s\S]*?<\/ac:link>/gi, (link) => {
      const label = confluenceLinkLabel(link);
      const href = confluenceLinkHref(link);
      return href ? `<a href="${escapeAttribute(href)}">${label}</a>` : label;
    })
    .replace(/<ri:attachment\b([^>]*)\/?>/gi, (_, attrs: string) => {
      const filename = parseAttributes(attrs)['ri:filename'];
      return filename ? `[attachment: ${filename}]` : '[attachment]';
    })
    .replace(
      /<ac:structured-macro\b([^>]*)>([\s\S]*?)<\/ac:structured-macro>/gi,
      (_, attrs: string, body: string) => structuredMacroReplacement(attrs, body),
    );
}

function structuredMacroReplacement(attrs: string, body: string): string {
  const name = parseAttributes(attrs)['ac:name'];
  if (!name) return '[macro]';
  if (!CONTENT_MACROS.has(name)) return `[macro: ${name}]`;

  if (name === 'code') {
    const code = plainTextMacroBody(body);
    if (!code) return `[macro: ${name}]`;
    const language = macroParameter(body, 'language');
    const languageClass = language
      ? ` class="language-${escapeAttribute(language)}"`
      : '';
    return `<pre><code${languageClass}>${escapeHtml(code)}</code></pre>`;
  }

  const richBody = richTextMacroBody(body);
  const plainBody = plainTextMacroBody(body);
  const content = richBody ?? (plainBody ? `<p>${escapeHtml(plainBody)}</p>` : null);
  if (!content) return `[macro: ${name}]`;

  const title = macroParameter(body, 'title');
  const heading = title ? `<p><strong>${escapeHtml(title)}</strong></p>` : '';
  return `<div>${heading}${content}</div>`;
}

function richTextMacroBody(body: string): string | null {
  return (
    body.match(/<ac:rich-text-body[^>]*>([\s\S]*?)<\/ac:rich-text-body>/i)?.[1] ??
    null
  );
}

function plainTextMacroBody(body: string): string | null {
  const value = body.match(
    /<ac:plain-text-body[^>]*>([\s\S]*?)<\/ac:plain-text-body>/i,
  )?.[1];
  return value ? decodeEntities(value).trim() : null;
}

function macroParameter(body: string, name: string): string | null {
  const pattern = new RegExp(
    `<ac:parameter\\b[^>]*ac:name=["']${name}["'][^>]*>([\\s\\S]*?)<\\/ac:parameter>`,
    'i',
  );
  const value = body.match(pattern)?.[1];
  return value ? textFromHtml(value).trim() : null;
}

function confluenceLinkLabel(link: string): string {
  const plain = link.match(
    /<ac:plain-text-link-body[^>]*>([\s\S]*?)<\/ac:plain-text-link-body>/i,
  )?.[1];
  if (plain) return textFromHtml(plain).trim();

  const rich = link.match(/<ac:link-body[^>]*>([\s\S]*?)<\/ac:link-body>/i)?.[1];
  if (rich) return textFromHtml(rich).trim();

  const pageAttrs = link.match(/<ri:page\b([^>]*)\/?>/i)?.[1];
  const pageTitle = pageAttrs
    ? parseAttributes(pageAttrs)['ri:content-title']
    : undefined;
  if (pageTitle) return pageTitle;

  const urlAttrs = link.match(/<ri:url\b([^>]*)\/?>/i)?.[1];
  const url = urlAttrs ? parseAttributes(urlAttrs)['ri:value'] : undefined;
  return url ?? 'link';
}

function confluenceLinkHref(link: string): string | null {
  const pageAttrs = link.match(/<ri:page\b([^>]*)\/?>/i)?.[1];
  if (pageAttrs) {
    const attrs = parseAttributes(pageAttrs);
    const id = attrs['ri:content-id'];
    if (id) return `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(id)}`;
  }

  const urlAttrs = link.match(/<ri:url\b([^>]*)\/?>/i)?.[1];
  if (urlAttrs) {
    return parseAttributes(urlAttrs)['ri:value'] ?? null;
  }

  return null;
}

function renderBlocks(nodes: AdfNode[]): string {
  return nodes.map(renderBlock).filter(Boolean).join('\n\n');
}

function renderBlock(node: AdfNode): string {
  switch (node.type) {
    case 'paragraph':
      return renderInline(node.content ?? []);
    case 'heading': {
      const level = numberAttr(node, 'level') ?? 2;
      return `${'#'.repeat(Math.min(Math.max(level, 1), 6))} ${renderInline(
        node.content ?? [],
      )}`;
    }
    case 'bulletList':
      return renderList(node.content ?? [], false);
    case 'orderedList':
      return renderList(node.content ?? [], true);
    case 'listItem':
      return renderBlocks(node.content ?? []);
    case 'blockquote':
      return renderBlocks(node.content ?? [])
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    case 'codeBlock': {
      const language = stringAttr(node, 'language') ?? '';
      return `\`\`\`${language}\n${renderTextContent(node)}\n\`\`\``;
    }
    case 'rule':
      return '---';
    case 'table':
      return renderTable(node.content ?? []);
    case 'panel':
    case 'doc':
      return renderBlocks(node.content ?? []);
    default:
      return renderInline(node.content ?? []);
  }
}

function renderInline(nodes: AdfNode[]): string {
  return nodes.map(renderInlineNode).join('');
}

function renderInlineNode(node: AdfNode): string {
  switch (node.type) {
    case 'text':
      return applyMarks(node.text ?? '', node.marks ?? []);
    case 'hardBreak':
      return '\n';
    case 'mention':
      return stringAttr(node, 'text') ?? stringAttr(node, 'displayName') ?? '@mention';
    case 'emoji':
      return stringAttr(node, 'shortName') ?? stringAttr(node, 'text') ?? '';
    case 'inlineCard': {
      const url = stringAttr(node, 'url');
      return url ? `[${url}](${url})` : '';
    }
    case 'media':
      return `[media: ${stringAttr(node, 'alt') ?? stringAttr(node, 'id') ?? 'file'}]`;
    case 'mediaGroup':
    case 'mediaSingle':
      return renderInline(node.content ?? []);
    default:
      return renderInline(node.content ?? []);
  }
}

function applyMarks(text: string, marks: AdfMark[]): string {
  return marks.reduce((current, mark) => {
    switch (mark.type) {
      case 'strong':
        return `**${current}**`;
      case 'em':
        return `_${current}_`;
      case 'strike':
        return `~~${current}~~`;
      case 'code':
        return `\`${current}\``;
      case 'link': {
        const href = mark.attrs?.href;
        return typeof href === 'string' ? `[${current}](${href})` : current;
      }
      default:
        return current;
    }
  }, text);
}

function renderList(items: AdfNode[], ordered: boolean): string {
  return items
    .map((item, index) => {
      const marker = ordered ? `${index + 1}.` : '-';
      const rendered = renderBlock(item);
      const [first = '', ...rest] = rendered.split('\n');
      return [`${marker} ${first}`, ...rest.map((line) => `  ${line}`)].join('\n');
    })
    .join('\n');
}

function renderTable(rows: AdfNode[]): string {
  const renderedRows = rows.map((row) =>
    (row.content ?? []).map((cell) =>
      renderBlocks(cell.content ?? []).replace(/\n/g, '<br>'),
    ),
  );
  if (renderedRows.length === 0) return '';

  const columnCount = Math.max(...renderedRows.map((row) => row.length));
  const normalizedRows = renderedRows.map((row) =>
    Array.from({ length: columnCount }, (_, index) => row[index] ?? ''),
  );
  const separator = Array.from({ length: columnCount }, () => '---');

  return [normalizedRows[0], separator, ...normalizedRows.slice(1)]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n');
}

function renderTextContent(node: AdfNode): string {
  if (node.text) return node.text;
  return (node.content ?? []).map(renderTextContent).join('');
}

function normalizeMarkdown(markdown: string): string {
  return decodeEntities(markdown)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectAdfMetadata(node: AdfNode, metadata: AdfMetadata): void {
  switch (node.type) {
    case 'mention':
      metadata.mentions.push({
        accountId: stringAttr(node, 'id') ?? null,
        displayText:
          stringAttr(node, 'text') ?? stringAttr(node, 'displayName') ?? null,
      });
      break;
    case 'inlineCard': {
      const url = stringAttr(node, 'url');
      if (url) metadata.inlineCards.push({ url });
      break;
    }
    case 'media':
      metadata.media.push({
        id: stringAttr(node, 'id') ?? null,
        type: stringAttr(node, 'type') ?? null,
        collection: stringAttr(node, 'collection') ?? null,
        alt: stringAttr(node, 'alt') ?? null,
      });
      break;
  }

  for (const child of node.content ?? []) {
    collectAdfMetadata(child, metadata);
  }
}

function isAdfNode(value: unknown): value is AdfNode {
  return Boolean(value && typeof value === 'object');
}

function stringAttr(node: AdfNode, name: string): string | undefined {
  const value = node.attrs?.[name];
  return typeof value === 'string' ? value : undefined;
}

function numberAttr(node: AdfNode, name: string): number | undefined {
  const value = node.attrs?.[name];
  return typeof value === 'number' ? value : undefined;
}

function parseAttributes(attrs: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)=(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrs.matchAll(pattern)) {
    result[match[1]] = decodeEntities(match[2] ?? match[3] ?? '');
  }
  return result;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
