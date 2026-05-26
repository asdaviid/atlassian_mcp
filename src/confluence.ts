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
} from './references.js';

type ConfluenceLinks = {
  webui?: string;
  next?: string;
  base?: string;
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
    version: page.version
      ? {
          number: page.version.number ?? null,
          createdAt: page.version.createdAt ?? null,
          message: page.version.message ?? null,
          authorId: page.version.authorId ?? null,
          minorEdit: page.version.minorEdit ?? null,
        }
      : null,
    url: confluenceWebUrl(siteUrl, page._links?.webui, page.id),
  };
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
