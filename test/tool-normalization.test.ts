import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AtlassianClient, FetchOptions } from '../src/atlassian.js';
import { registerConfluenceTools } from '../src/confluence.js';
import { registerJiraTools } from '../src/jira.js';

type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>;

test('jira comments include expansions and ADF metadata', async () => {
  const calls: Array<{
    path: string;
    query: Record<string, unknown> | undefined;
  }> = [];
  const client = jiraClient(async (path, opts) => {
    calls.push({ path, query: opts?.query });
    return {
      startAt: 0,
      maxResults: 25,
      total: 1,
      comments: [
        {
          id: '10000',
          self: '/rest/api/3/issue/ENG-1/comment/10000',
          body: {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'See ENG-2 and ' },
                  { type: 'mention', attrs: { id: 'acct-1', text: '@Ada' } },
                  {
                    type: 'inlineCard',
                    attrs: { url: 'https://example.atlassian.net/browse/ENG-3' },
                  },
                ],
              },
              {
                type: 'mediaGroup',
                content: [
                  {
                    type: 'media',
                    attrs: {
                      id: 'media-1',
                      type: 'file',
                      collection: 'jira-attachments',
                      alt: 'screen.png',
                    },
                  },
                ],
              },
            ],
          },
          renderedBody: '<p>Rendered</p>',
          properties: [{ key: 'source', value: { imported: true } }],
        },
      ],
    };
  });

  const result = await tool(registerJiraTools, client, 'jira_get_issue_comments')({
    key: 'ENG-1',
    includeRenderedBody: true,
    includeProperties: true,
  });
  const structured = result.structuredContent as {
    comments: Array<{
      selfUrl: string | null;
      renderedBody: string | null;
      properties: unknown[];
      mentions: unknown[];
      inlineCards: unknown[];
      media: unknown[];
      linkedReferences: Array<{ key?: string; resolved: boolean }>;
    }>;
  };
  const [comment] = structured.comments;

  assert.equal(calls[0].path, '/issue/ENG-1/comment');
  assert.equal(calls[0].query?.expand, 'renderedBody,properties');
  assert.equal(
    comment.selfUrl,
    'https://example.atlassian.net/rest/api/3/issue/ENG-1/comment/10000',
  );
  assert.equal(comment.renderedBody, '<p>Rendered</p>');
  assert.deepEqual(comment.mentions, [
    { accountId: 'acct-1', displayText: '@Ada' },
  ]);
  assert.deepEqual(comment.inlineCards, [
    { url: 'https://example.atlassian.net/browse/ENG-3' },
  ]);
  assert.deepEqual(comment.media, [
    {
      id: 'media-1',
      type: 'file',
      collection: 'jira-attachments',
      alt: 'screen.png',
    },
  ]);
  assert.deepEqual(
    comment.linkedReferences.map((ref) => ref.key),
    ['ENG-2', 'ENG-3'],
  );
});

test('jira attachment tool returns metadata without downloading content', async () => {
  const client = jiraClient(async () => ({
    key: 'ENG-1',
    fields: {
      attachment: [
        {
          id: '10001',
          filename: 'screen.png',
          mimeType: 'image/png',
          size: 1234,
          created: '2026-01-01T00:00:00.000+0000',
          content: '/secure/attachment/10001/screen.png',
          thumbnail: '/secure/thumbnail/10001/screen.png',
          self: '/rest/api/3/attachment/10001',
          author: { accountId: 'acct-1', displayName: 'Ada', active: true },
        },
      ],
    },
  }));

  const result = await tool(registerJiraTools, client, 'jira_get_issue_attachments')({
    key: 'ENG-1',
  });
  const structured = result.structuredContent as {
    attachments: Array<{
      id: string;
      filename: string | null;
      contentUrl: string | null;
      thumbnailUrl: string | null;
      selfUrl: string | null;
    }>;
  };
  const [attachment] = structured.attachments;

  assert.deepEqual(attachment, {
    id: '10001',
    filename: 'screen.png',
    mimeType: 'image/png',
    size: 1234,
    author: {
      accountId: 'acct-1',
      displayName: 'Ada',
      emailAddress: null,
      active: true,
    },
    created: '2026-01-01T00:00:00.000+0000',
    contentUrl: 'https://example.atlassian.net/secure/attachment/10001/screen.png',
    thumbnailUrl: 'https://example.atlassian.net/secure/thumbnail/10001/screen.png',
    selfUrl: 'https://example.atlassian.net/rest/api/3/attachment/10001',
  });
});

test('confluence comments are returned as a nested tree', async () => {
  const client = confluenceClient(async (path) => {
    if (path === '/pages/123/footer-comments') {
      return {
        results: [
          {
            id: 'c1',
            status: 'current',
            body: { storage: { value: '<p>See ENG-1</p>' } },
            version: { number: 1, createdAt: '2026-01-01T00:00:00Z' },
            _links: { webui: '/wiki/pages/123?focusedCommentId=c1' },
          },
        ],
        _links: {},
      };
    }

    if (path === '/footer-comments/c1/children') {
      return {
        results: [
          {
            id: 'c2',
            parentCommentId: 'c1',
            body: { storage: { value: '<p>Reply</p>' } },
            version: { number: 1, createdAt: '2026-01-01T00:01:00Z' },
          },
        ],
        _links: {},
      };
    }

    return { results: [], _links: {} };
  });

  const result = await tool(
    registerConfluenceTools,
    client,
    'confluence_get_page_comments',
  )({
    id: '123',
    limit: 25,
    maxComments: 200,
    includeFooter: true,
    includeInline: false,
  });
  const structured = result.structuredContent as {
    count: number;
    truncated: boolean;
    comments: Array<{
      body: string;
      linkedReferences: Array<{ key?: string }>;
      replies: Array<{ id: string; body: string }>;
    }>;
  };
  const [comment] = structured.comments;

  assert.equal(structured.count, 2);
  assert.equal(structured.truncated, false);
  assert.equal(comment.body, 'See ENG-1');
  assert.deepEqual(comment.linkedReferences.map((ref) => ref.key), ['ENG-1']);
  assert.deepEqual(comment.replies, [
    {
      type: 'footer',
      id: 'c2',
      parentCommentId: 'c1',
      body: 'Reply',
      status: null,
      version: {
        number: 1,
        createdAt: '2026-01-01T00:01:00Z',
        message: null,
        authorId: null,
        minorEdit: null,
      },
      url: null,
      resolutionStatus: null,
      selectionText: null,
      inlineMarkerRef: null,
      linkedReferences: [],
      replies: [],
    },
  ]);
});

test('confluence attachment tool returns metadata and pagination', async () => {
  const client = confluenceClient(async () => ({
    results: [
      {
        id: 'att1',
        title: 'diagram.png',
        status: 'current',
        mediaType: 'image/png',
        mediaTypeDescription: 'PNG image',
        fileSize: 2048,
        pageId: '123',
        webuiLink: '/wiki/download/attachments/123/diagram.png',
        downloadLink: '/wiki/download/attachments/123/diagram.png?download=true',
        version: { number: 2, createdAt: '2026-01-01T00:00:00Z' },
      },
    ],
    _links: { next: '/wiki/api/v2/pages/123/attachments?cursor=next' },
  }));

  const result = await tool(
    registerConfluenceTools,
    client,
    'confluence_get_page_attachments',
  )({ id: '123' });
  const structured = result.structuredContent as {
    pagination: { nextCursor: string | null };
    attachments: Array<{
      id: string;
      webUrl: string | null;
      downloadUrl: string | null;
    }>;
  };
  const [attachment] = structured.attachments;

  assert.equal(structured.pagination.nextCursor, 'next');
  assert.deepEqual(attachment, {
    id: 'att1',
    title: 'diagram.png',
    status: 'current',
    createdAt: null,
    mediaType: 'image/png',
    mediaTypeDescription: 'PNG image',
    fileSize: 2048,
    comment: null,
    pageId: '123',
    fileId: null,
    version: {
      number: 2,
      createdAt: '2026-01-01T00:00:00Z',
      message: null,
      authorId: null,
      minorEdit: null,
    },
    webUrl: 'https://example.atlassian.net/wiki/download/attachments/123/diagram.png',
    downloadUrl:
      'https://example.atlassian.net/wiki/download/attachments/123/diagram.png?download=true',
  });
});

function tool(
  registerTools: (server: McpServer, client: AtlassianClient) => void,
  client: AtlassianClient,
  name: string,
): ToolHandler {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (
      toolName: string,
      _definition: unknown,
      handler: ToolHandler,
    ) => {
      tools.set(toolName, handler);
    },
  } as unknown as McpServer;

  registerTools(server, client);

  const handler = tools.get(name);
  assert.ok(handler, `Expected ${name} to be registered`);
  return handler;
}

function jiraClient(
  handler: (path: string, opts?: FetchOptions) => Promise<unknown> | unknown,
): AtlassianClient {
  return {
    siteUrl: () => 'https://example.atlassian.net',
    jira: async <T>(path: string, opts?: FetchOptions) =>
      (await handler(path, opts)) as T,
  } as AtlassianClient;
}

function confluenceClient(
  handler: (path: string, opts?: FetchOptions) => Promise<unknown> | unknown,
): AtlassianClient {
  return {
    siteUrl: () => 'https://example.atlassian.net',
    confluenceV2: async <T>(path: string, opts?: FetchOptions) =>
      (await handler(path, opts)) as T,
  } as AtlassianClient;
}
