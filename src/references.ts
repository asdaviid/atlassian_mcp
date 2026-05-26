import { decodeEntities, textFromHtml } from './content.js';

export type LinkedReference = {
  type: 'jira_issue' | 'confluence_page';
  key?: string;
  id?: string;
  title?: string;
  spaceKey?: string;
  url?: string;
  sourceText: string;
  relationship: string;
  resolved: boolean;
  suggestedTool: string;
  suggestedInput: Record<string, string>;
};

export type ExternalLink = {
  title: string;
  url: string;
};

const JIRA_KEY_PATTERN = /\b[A-Z][A-Z0-9_]*-\d+\b/g;

export function extractJiraReferencesFromText(
  text: string,
  siteUrl: string,
  relationship = 'mentioned',
): LinkedReference[] {
  const refs = Array.from(text.matchAll(JIRA_KEY_PATTERN), ([key]) =>
    jiraIssueReference(key, siteUrl, relationship, key, false),
  );
  return dedupeReferences(refs);
}

export function jiraIssueReference(
  key: string,
  siteUrl: string,
  relationship: string,
  sourceText: string,
  resolved = true,
): LinkedReference {
  return {
    type: 'jira_issue',
    key,
    url: `${siteUrl}/browse/${key}`,
    sourceText,
    relationship,
    resolved,
    suggestedTool: 'jira_get_issue',
    suggestedInput: { key },
  };
}

export function extractConfluenceReferencesFromStorage(
  storage: string,
  siteUrl: string,
): LinkedReference[] {
  const refs: LinkedReference[] = [];

  for (const match of storage.matchAll(/<ac:link\b[\s\S]*?<\/ac:link>/gi)) {
    const ref = confluenceReferenceFromAcLink(match[0], siteUrl);
    if (ref) refs.push(ref);
  }

  for (const match of storage.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseAttributes(match[1]);
    const href = attrs.href;
    if (!href) continue;

    const id = confluencePageIdFromUrl(href);
    if (!id) continue;

    const title = textFromHtml(match[2]).trim() || undefined;
    refs.push({
      type: 'confluence_page',
      id,
      url: absoluteUrl(href, siteUrl),
      sourceText: title ?? href,
      relationship: 'linked page',
      resolved: true,
      suggestedTool: 'confluence_get_page',
      suggestedInput: { id },
      ...(title ? { title } : {}),
    });
  }

  return dedupeReferences(refs);
}

export function extractExternalLinksFromStorage(
  storage: string,
  siteUrl: string,
): ExternalLink[] {
  const links: ExternalLink[] = [];

  for (const match of storage.matchAll(/<ac:link\b[\s\S]*?<\/ac:link>/gi)) {
    const urlAttrs = match[0].match(/<ri:url\b([^>]*)\/?>/i)?.[1];
    const url = urlAttrs ? parseAttributes(urlAttrs)['ri:value'] : undefined;
    if (!url) continue;

    links.push({
      title: confluenceLinkLabel(match[0]) ?? url,
      url,
    });
  }

  for (const match of storage.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseAttributes(match[1]);
    const href = attrs.href;
    if (!href || confluencePageIdFromUrl(href)) continue;
    links.push({
      title: textFromHtml(match[2]).trim() || href,
      url: absoluteUrl(href, siteUrl),
    });
  }

  for (const match of storage.matchAll(/<ri:url\b([^>]*)\/?>/gi)) {
    const url = parseAttributes(match[1])['ri:value'];
    if (url) links.push({ title: url, url });
  }

  const seen = new Set<string>();
  return links.filter((link) => {
    if (seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
}

export function dedupeReferences(refs: LinkedReference[]): LinkedReference[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.type}:${ref.key ?? ref.id ?? ref.url ?? ref.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function cursorFromNextLink(next: string | undefined): string | null {
  if (!next) return null;

  try {
    return new URL(next, 'https://example.invalid').searchParams.get('cursor');
  } catch {
    return null;
  }
}

export function absoluteUrl(url: string, siteUrl: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const normalized = url.startsWith('/') ? url : `/${url}`;
  return `${siteUrl}${normalized}`;
}

function confluenceReferenceFromAcLink(
  link: string,
  siteUrl: string,
): LinkedReference | null {
  const pageAttrs = link.match(/<ri:page\b([^>]*)\/?>/i)?.[1];
  if (!pageAttrs) return null;

  const attrs = parseAttributes(pageAttrs);
  const id = attrs['ri:content-id'];
  const title = attrs['ri:content-title'] ?? confluenceLinkLabel(link);
  const spaceKey = attrs['ri:space-key'];

  if (id) {
    return {
      type: 'confluence_page',
      id,
      title,
      spaceKey,
      url: `${siteUrl}/wiki/pages/viewpage.action?pageId=${encodeURIComponent(id)}`,
      sourceText: title ?? id,
      relationship: 'linked page',
      resolved: true,
      suggestedTool: 'confluence_get_page',
      suggestedInput: { id },
    };
  }

  if (!title) return null;

  return {
    type: 'confluence_page',
    title,
    spaceKey,
    sourceText: title,
    relationship: 'linked page',
    resolved: false,
    suggestedTool: 'confluence_search_pages',
    suggestedInput: { cql: pageTitleCql(title, spaceKey) },
  };
}

function confluenceLinkLabel(link: string): string | undefined {
  const plain = link.match(
    /<ac:plain-text-link-body[^>]*>([\s\S]*?)<\/ac:plain-text-link-body>/i,
  )?.[1];
  if (plain) return textFromHtml(plain).trim();

  const rich = link.match(/<ac:link-body[^>]*>([\s\S]*?)<\/ac:link-body>/i)?.[1];
  return rich ? textFromHtml(rich).trim() : undefined;
}

function confluencePageIdFromUrl(url: string): string | null {
  const decoded = decodeEntities(url);
  return (
    decoded.match(/[?&]pageId=(\d+)/)?.[1] ??
    decoded.match(/\/pages\/(\d+)(?:\/|$)/)?.[1] ??
    null
  );
}

function pageTitleCql(title: string, spaceKey: string | undefined): string {
  const escapedTitle = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const titleClause = `type=page AND title="${escapedTitle}"`;
  return spaceKey ? `${titleClause} AND space="${spaceKey}"` : titleClause;
}

function parseAttributes(attrs: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)=(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrs.matchAll(pattern)) {
    result[match[1]] = decodeEntities(match[2] ?? match[3] ?? '');
  }
  return result;
}
