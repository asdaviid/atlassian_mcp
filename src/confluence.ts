import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AtlassianClient } from './atlassian.js';
import { confluenceStorageToMarkdown } from './content.js';
import { toolResult } from './mcp.js';
import {
  absoluteUrl,
  cursorFromNextLink,
  dedupeReferences,
  extractConfluenceReferencesFromStorage,
  extractExternalLinksFromStorage,
  extractJiraReferencesFromText,
  type LinkedReference,
} from './references.js';

type ConfluenceLinks = {
  webui?: string;
  next?: string;
  base?: string;
  download?: string;
};

type SearchResponse = {
  results: SearchResult[];
  size: number;
  limit: number;
  totalSize?: number;
  _links?: ConfluenceLinks;
};

type SearchResult = {
  content?: {
    id?: string;
    type?: string;
    title?: string;
    space?: { key?: string; name?: string };
    version?: { number?: number; when?: string; by?: { displayName?: string } };
    _links?: ConfluenceLinks;
  };
  title?: string;
  excerpt?: string;
  url?: string;
  entityType?: string;
  lastModified?: string;
  space?: { key?: string; name?: string };
};

type PageV2 = {
  id: string;
  status?: string;
  title: string;
  spaceId?: string;
  parentId?: string;
  parentType?: string;
  createdAt?: string;
  version?: {
    number?: number;
    createdAt?: string;
    message?: string;
    authorId?: string;
    minorEdit?: boolean;
  };
  body?: { storage?: { value?: string; representation?: string } };
  _links?: ConfluenceLinks;
};

type SpaceV2 = {
  id: string;
  key: string;
  name: string;
  type?: string;
  status?: string;
  homepageId?: string;
};

type MultiEntityResponse<T> = {
  results: T[];
  _links?: ConfluenceLinks;
};

type ChildPage = {
  id: string;
  status?: string;
  title: string;
  spaceId?: string;
  childPosition?: number;
};

type ConfluenceVersion = {
  number?: number;
  createdAt?: string;
  message?: string;
  authorId?: string;
  minorEdit?: boolean;
};

type ConfluenceCommentType = 'footer' | 'inline';

type ConfluenceComment = {
  id: string;
  status?: string;
  title?: string;
  pageId?: string;
  parentCommentId?: string;
  version?: ConfluenceVersion;
  body?: { storage?: { value?: string; representation?: string } };
  resolutionStatus?: string;
  properties?: {
    inlineMarkerRef?: string;
    inlineOriginalSelection?: string;
  };
  _links?: ConfluenceLinks;
};

type NormalizedConfluenceVersion = {
  number: number | null;
  createdAt: string | null;
  message: string | null;
  authorId: string | null;
  minorEdit: boolean | null;
} | null;

type NormalizedConfluenceComment = {
  type: ConfluenceCommentType;
  id: string;
  parentCommentId: string | null;
  body: string;
  status: string | null;
  version: NormalizedConfluenceVersion;
  url: string | null;
  resolutionStatus: string | null;
  selectionText: string | null;
  inlineMarkerRef: string | null;
  linkedReferences: LinkedReference[];
  replies: NormalizedConfluenceComment[];
};

type CommentWorkItem = {
  type: ConfluenceCommentType;
  parentId: string;
  cursor?: string;
};

type AttachmentV2 = {
  id: string;
  status?: string;
  title?: string;
  createdAt?: string;
  pageId?: string;
  mediaType?: string;
  mediaTypeDescription?: string;
  comment?: string;
  fileId?: string;
  fileSize?: number;
  webuiLink?: string;
  downloadLink?: string;
  version?: ConfluenceVersion;
  _links?: ConfluenceLinks;
};

export function registerConfluenceTools(
  server: McpServer,
  client: AtlassianClient,
): void {
  server.registerTool(
    'confluence_search_pages',
    {
      title: 'Search Confluence pages (CQL)',
      description:
        'Search Confluence Cloud content using CQL. Returns normalized page summaries and a cursor when more results are available.',
      inputSchema: {
        cql: z.string().describe('Raw CQL query string.'),
        limit: z.number().int().min(1).max(50).default(15),
        cursor: z.string().optional(),
      },
    },
    async ({ cql, limit, cursor }) => {
      const data = await client.confluenceV1<SearchResponse>('/search', {
        query: {
          cql,
          cursor,
          limit,
          expand: 'content.space,content.version',
        },
      });
      const pages = data.results.map((result) =>
        normalizeSearchResult(result, client.siteUrl()),
      );

      return toolResult(
        {
          count: pages.length,
          pagination: {
            limit: data.limit,
            size: data.size,
            totalSize: data.totalSize ?? null,
            nextCursor: cursorFromNextLink(data._links?.next),
          },
          pages,
        },
        [
          `Found ${pages.length} Confluence result${pages.length === 1 ? '' : 's'}.`,
          ...pages.map((page) =>
            `- ${page.title ?? page.id}: ${page.url ?? ''}`.trim(),
          ),
        ],
      );
    },
  );

  server.registerTool(
    'confluence_get_page',
    {
      title: 'Get a Confluence page by ID',
      description:
        'Fetch a Confluence page with Markdown body and structured references to linked pages and Jira issues.',
      inputSchema: {
        id: z.string().describe('Page ID (numeric string).'),
        includeStorage: z.boolean().default(false),
      },
    },
    async ({ id, includeStorage }) => {
      const page = await client.confluenceV2<PageV2>(
        `/pages/${encodeURIComponent(id)}`,
        { query: { 'body-format': 'storage', 'include-version': true } },
      );
      const storage = page.body?.storage?.value ?? '';
      const body = confluenceStorageToMarkdown(storage);
      const linkedReferences = dedupeReferences([
        ...extractConfluenceReferencesFromStorage(storage, client.siteUrl()),
        ...extractJiraReferencesFromText(body, client.siteUrl(), 'mentioned in page'),
      ]);
      const result = {
        ...normalizePage(page, client.siteUrl()),
        body,
        linkedReferences,
        externalLinks: extractExternalLinksFromStorage(storage, client.siteUrl()),
        ...(includeStorage ? { bodyStorage: storage } : {}),
      };

      return toolResult(
        result,
        [
          `${result.title} (${result.id})`,
          body ? `Body:\n${body}` : '',
          linkedReferences.length
            ? `Linked references: ${linkedReferences
                .map((ref) => ref.key ?? ref.title ?? ref.id)
                .join(', ')}`
            : '',
        ],
      );
    },
  );

  server.registerTool(
    'confluence_list_spaces',
    {
      title: 'List Confluence spaces',
      description: 'List Confluence spaces visible to the configured user.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(25),
        cursor: z.string().optional(),
      },
    },
    async ({ limit, cursor }) => {
      const data = await client.confluenceV2<MultiEntityResponse<SpaceV2>>('/spaces', {
        query: { limit, cursor },
      });
      const spaces = data.results.map((space) =>
        normalizeSpace(space, client.siteUrl()),
      );
      return toolResult(
        {
          count: spaces.length,
          pagination: { nextCursor: cursorFromNextLink(data._links?.next) },
          spaces,
        },
        [
          `Found ${spaces.length} Confluence space${spaces.length === 1 ? '' : 's'}.`,
          ...spaces.map((space) => `- ${space.key}: ${space.name}`),
        ],
      );
    },
  );

  server.registerTool(
    'confluence_get_page_comments',
    {
      title: 'Get Confluence page comments',
      description:
        'Fetch footer and inline comments for a Confluence page, including nested replies.',
      inputSchema: {
        id: z.string().describe('Page ID (numeric string).'),
        limit: z.number().int().min(1).max(50).default(25),
        footerCursor: z.string().optional(),
        inlineCursor: z.string().optional(),
        maxComments: z.number().int().min(1).max(500).default(200),
        includeFooter: z.boolean().default(true),
        includeInline: z.boolean().default(true),
      },
    },
    async ({
      id,
      limit,
      footerCursor,
      inlineCursor,
      maxComments,
      includeFooter,
      includeInline,
    }) => {
      const result = await fetchPageComments(
        client,
        id,
        limit,
        maxComments,
        { footer: includeFooter, inline: includeInline },
        { footer: footerCursor, inline: inlineCursor },
      );

      return toolResult(
        result,
        [
          `Fetched ${result.count} Confluence comment${result.count === 1 ? '' : 's'} for page ${id}.`,
          result.truncated ? 'Comment traversal was truncated by maxComments.' : '',
        ],
      );
    },
  );

  server.registerTool(
    'confluence_get_page_attachments',
    {
      title: 'Get Confluence page attachments',
      description:
        'Fetch Confluence page attachment metadata. Does not download attachment content.',
      inputSchema: {
        id: z.string().describe('Page ID (numeric string).'),
        limit: z.number().int().min(1).max(100).default(25),
        cursor: z.string().optional(),
        mediaType: z.string().optional(),
        filename: z.string().optional(),
      },
    },
    async ({ id, limit, cursor, mediaType, filename }) => {
      const data = await client.confluenceV2<MultiEntityResponse<AttachmentV2>>(
        `/pages/${encodeURIComponent(id)}/attachments`,
        { query: { limit, cursor, mediaType, filename } },
      );
      const attachments = data.results.map((attachment) =>
        normalizeAttachment(attachment, client.siteUrl()),
      );

      return toolResult(
        {
          pageId: id,
          count: attachments.length,
          pagination: { nextCursor: cursorFromNextLink(data._links?.next) },
          attachments,
        },
        [
          `Found ${attachments.length} attachment${attachments.length === 1 ? '' : 's'} for page ${id}.`,
          ...attachments.map(
            (attachment) =>
              `- ${attachment.title ?? attachment.id}: ${attachment.mediaType ?? 'unknown'}`,
          ),
        ],
      );
    },
  );

  server.registerTool(
    'confluence_get_page_children',
    {
      title: 'Get Confluence page children',
      description: 'List direct child pages for a Confluence page.',
      inputSchema: {
        id: z.string().describe('Parent page ID.'),
        limit: z.number().int().min(1).max(100).default(25),
        cursor: z.string().optional(),
      },
    },
    async ({ id, limit, cursor }) => {
      const data = await client.confluenceV2<MultiEntityResponse<ChildPage>>(
        `/pages/${encodeURIComponent(id)}/children`,
        { query: { limit, cursor } },
      );
      const children = data.results.map((child) =>
        normalizeChildPage(child, client.siteUrl()),
      );
      return toolResult(
        {
          parentId: id,
          count: children.length,
          pagination: { nextCursor: cursorFromNextLink(data._links?.next) },
          children,
        },
        [
          `Found ${children.length} child page${children.length === 1 ? '' : 's'} for ${id}.`,
          ...children.map((child) => `- ${child.title} (${child.id})`),
        ],
      );
    },
  );
}

async function fetchPageComments(
  client: AtlassianClient,
  pageId: string,
  limit: number,
  maxComments: number,
  include: { footer: boolean; inline: boolean },
  cursors: { footer: string | undefined; inline: string | undefined },
) {
  const flat: NormalizedConfluenceComment[] = [];
  const queue: CommentWorkItem[] = [];
  let nextFooterCursor: string | null = null;
  let nextInlineCursor: string | null = null;
  let truncated = false;

  if (include.footer) {
    const result = await fetchRootComments(
      client,
      pageId,
      'footer',
      limit,
      cursors.footer,
      maxComments - flat.length,
    );
    flat.push(...result.comments);
    queue.push(
      ...result.comments.map(({ id, type }) => ({ parentId: id, type })),
    );
    nextFooterCursor = result.nextCursor;
    truncated ||= result.truncated;
  }

  if (include.inline && flat.length < maxComments) {
    const result = await fetchRootComments(
      client,
      pageId,
      'inline',
      limit,
      cursors.inline,
      maxComments - flat.length,
    );
    flat.push(...result.comments);
    queue.push(
      ...result.comments.map(({ id, type }) => ({ parentId: id, type })),
    );
    nextInlineCursor = result.nextCursor;
    truncated ||= result.truncated;
  } else if (include.inline) {
    truncated = true;
  }

  while (queue.length > 0 && flat.length < maxComments) {
    const work = queue.shift();
    if (!work) break;

    const result = await fetchChildComments(
      client,
      work,
      limit,
      maxComments - flat.length,
    );
    flat.push(...result.comments);
    queue.push(
      ...result.comments.map(({ id, type }) => ({ parentId: id, type })),
    );

    if (result.nextCursor && flat.length < maxComments) {
      queue.push({ ...work, cursor: result.nextCursor });
    }
    truncated ||= result.truncated;
  }

  if (queue.length > 0) truncated = true;

  return {
    pageId,
    count: flat.length,
    truncated,
    pagination: {
      nextFooterCursor,
      nextInlineCursor,
    },
    comments: commentTree(flat),
  };
}

async function fetchRootComments(
  client: AtlassianClient,
  pageId: string,
  type: ConfluenceCommentType,
  limit: number,
  cursor: string | undefined,
  budget: number,
): Promise<{
  comments: NormalizedConfluenceComment[];
  nextCursor: string | null;
  truncated: boolean;
}> {
  if (budget <= 0) {
    return { comments: [], nextCursor: null, truncated: true };
  }

  const data = await client.confluenceV2<MultiEntityResponse<ConfluenceComment>>(
    rootCommentsPath(pageId, type),
    {
      query: {
        'body-format': 'storage',
        limit: Math.min(limit, budget),
        cursor,
      },
    },
  );
  const comments = data.results
    .slice(0, budget)
    .map((comment) => normalizeComment(comment, type, client.siteUrl()));
  const nextCursor = cursorFromNextLink(data._links?.next);

  return {
    comments,
    nextCursor,
    truncated: comments.length >= budget && nextCursor !== null,
  };
}

async function fetchChildComments(
  client: AtlassianClient,
  work: CommentWorkItem,
  limit: number,
  budget: number,
): Promise<{ comments: NormalizedConfluenceComment[]; nextCursor: string | null; truncated: boolean }> {
  if (budget <= 0) {
    return { comments: [], nextCursor: null, truncated: true };
  }

  const data = await client.confluenceV2<MultiEntityResponse<ConfluenceComment>>(
    childCommentsPath(work),
    {
      query: {
        'body-format': 'storage',
        limit: Math.min(limit, budget),
        cursor: work.cursor,
      },
    },
  );
  const comments = data.results
    .slice(0, budget)
    .map((comment) =>
      normalizeComment(
        { ...comment, parentCommentId: comment.parentCommentId ?? work.parentId },
        work.type,
        client.siteUrl(),
      ),
    );
  const nextCursor = cursorFromNextLink(data._links?.next);

  return {
    comments,
    nextCursor,
    truncated: comments.length >= budget && nextCursor !== null,
  };
}

function rootCommentsPath(pageId: string, type: ConfluenceCommentType): string {
  const encodedId = encodeURIComponent(pageId);
  return type === 'footer'
    ? `/pages/${encodedId}/footer-comments`
    : `/pages/${encodedId}/inline-comments`;
}

function childCommentsPath(work: CommentWorkItem): string {
  const encodedId = encodeURIComponent(work.parentId);
  return work.type === 'footer'
    ? `/footer-comments/${encodedId}/children`
    : `/inline-comments/${encodedId}/children`;
}

function normalizeComment(
  comment: ConfluenceComment,
  type: ConfluenceCommentType,
  siteUrl: string,
): NormalizedConfluenceComment {
  const storage = comment.body?.storage?.value ?? '';
  const body = confluenceStorageToMarkdown(storage);

  return {
    type,
    id: comment.id,
    parentCommentId: comment.parentCommentId ?? null,
    body,
    status: comment.status ?? null,
    version: normalizeVersion(comment.version),
    url: confluenceWebUrl(siteUrl, comment._links?.webui, undefined),
    resolutionStatus: comment.resolutionStatus ?? null,
    selectionText: comment.properties?.inlineOriginalSelection ?? null,
    inlineMarkerRef: comment.properties?.inlineMarkerRef ?? null,
    linkedReferences: dedupeReferences([
      ...extractConfluenceReferencesFromStorage(storage, siteUrl),
      ...extractJiraReferencesFromText(body, siteUrl, 'mentioned in comment'),
    ]),
    replies: [],
  };
}

function commentTree(
  comments: NormalizedConfluenceComment[],
): NormalizedConfluenceComment[] {
  const byId = new Map<string, NormalizedConfluenceComment>();
  for (const comment of comments) {
    byId.set(comment.id, { ...comment, replies: [] });
  }

  const roots: NormalizedConfluenceComment[] = [];
  for (const comment of byId.values()) {
    if (comment.parentCommentId) {
      const parent = byId.get(comment.parentCommentId);
      if (parent) {
        parent.replies.push(comment);
        continue;
      }
    }
    roots.push(comment);
  }

  sortComments(roots);
  return roots;
}

function sortComments(comments: NormalizedConfluenceComment[]): void {
  comments.sort(compareComments);
  for (const comment of comments) {
    sortComments(comment.replies);
  }
}

function compareComments(
  a: NormalizedConfluenceComment,
  b: NormalizedConfluenceComment,
): number {
  return (a.version?.createdAt ?? '').localeCompare(b.version?.createdAt ?? '');
}

function normalizeSearchResult(result: SearchResult, siteUrl: string) {
  const content = result.content;
  return {
    id: content?.id ?? null,
    title: content?.title ?? result.title ?? null,
    type: content?.type ?? result.entityType ?? null,
    space: normalizeSearchSpace(content?.space ?? result.space),
    updated: content?.version?.when ?? result.lastModified ?? null,
    updatedBy: content?.version?.by?.displayName ?? null,
    excerpt: result.excerpt ?? null,
    url: result.url
      ? absoluteUrl(result.url, siteUrl)
      : confluenceWebUrl(siteUrl, content?._links?.webui, content?.id),
  };
}

function normalizePage(page: PageV2, siteUrl: string) {
  return {
    id: page.id,
    title: page.title,
    status: page.status ?? null,
    spaceId: page.spaceId ?? null,
    parentId: page.parentId ?? null,
    parentType: page.parentType ?? null,
    createdAt: page.createdAt ?? null,
    version: normalizeVersion(page.version),
    url: confluenceWebUrl(siteUrl, page._links?.webui, page.id),
  };
}

function normalizeAttachment(attachment: AttachmentV2, siteUrl: string) {
  const webUrl = attachment.webuiLink ?? attachment._links?.webui;
  const downloadUrl = attachment.downloadLink ?? attachment._links?.download;

  return {
    id: attachment.id,
    title: attachment.title ?? null,
    status: attachment.status ?? null,
    createdAt: attachment.createdAt ?? null,
    mediaType: attachment.mediaType ?? null,
    mediaTypeDescription: attachment.mediaTypeDescription ?? null,
    fileSize: attachment.fileSize ?? null,
    comment: attachment.comment ?? null,
    pageId: attachment.pageId ?? null,
    fileId: attachment.fileId ?? null,
    version: normalizeVersion(attachment.version),
    webUrl: webUrl ? absoluteUrl(webUrl, siteUrl) : null,
    downloadUrl: downloadUrl ? absoluteUrl(downloadUrl, siteUrl) : null,
  };
}

function normalizeVersion(
  version: ConfluenceVersion | undefined,
): NormalizedConfluenceVersion {
  return version
    ? {
        number: version.number ?? null,
        createdAt: version.createdAt ?? null,
        message: version.message ?? null,
        authorId: version.authorId ?? null,
        minorEdit: version.minorEdit ?? null,
      }
    : null;
}

function normalizeSpace(space: SpaceV2, siteUrl: string) {
  return {
    id: space.id,
    key: space.key,
    name: space.name,
    type: space.type ?? null,
    status: space.status ?? null,
    homepageId: space.homepageId ?? null,
    url: `${siteUrl}/wiki/spaces/${encodeURIComponent(space.key)}`,
  };
}

function normalizeChildPage(child: ChildPage, siteUrl: string) {
  return {
    id: child.id,
    title: child.title,
    status: child.status ?? null,
    spaceId: child.spaceId ?? null,
    childPosition: child.childPosition ?? null,
    url: confluenceWebUrl(siteUrl, undefined, child.id),
  };
}

function normalizeSearchSpace(space: SearchResult['space']) {
  if (!space) return null;
  return {
    key: space.key ?? null,
    name: space.name ?? null,
  };
}

function confluenceWebUrl(
  siteUrl: string,
  webui: string | undefined,
  id: string | undefined,
): string | null {
  if (webui) {
    if (webui.startsWith('/wiki')) return absoluteUrl(webui, siteUrl);
    const path = webui.startsWith('/') ? webui : `/${webui}`;
    return absoluteUrl(`/wiki${path}`, siteUrl);
  }

  return id
    ? `${siteUrl}/wiki/pages/viewpage.action?pageId=${encodeURIComponent(id)}`
    : null;
}
