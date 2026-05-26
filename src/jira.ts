import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AtlassianClient } from './atlassian.js';
import { adfToMarkdown, extractAdfMetadata } from './content.js';
import { toolResult } from './mcp.js';
import {
  absoluteUrl,
  dedupeReferences,
  extractJiraReferencesFromText,
  jiraIssueReference,
  type LinkedReference,
} from './references.js';

type JiraUser = {
  accountId?: string;
  displayName?: string;
  emailAddress?: string;
  active?: boolean;
};

type NamedEntity = {
  id?: string;
  key?: string;
  name?: string;
};

type RawIssueFields = {
  summary?: string;
  status?: { name?: string; statusCategory?: { key?: string; name?: string } };
  assignee?: JiraUser | null;
  reporter?: JiraUser | null;
  priority?: NamedEntity | null;
  issuetype?: NamedEntity | null;
  updated?: string;
  created?: string;
  labels?: string[];
  description?: unknown;
  project?: NamedEntity | null;
  components?: NamedEntity[];
  fixVersions?: NamedEntity[];
  versions?: NamedEntity[];
  parent?: RawLinkedIssue;
  subtasks?: RawLinkedIssue[];
  issuelinks?: RawIssueLink[];
  attachment?: RawAttachment[];
  [field: string]: unknown;
};

type RawIssue = {
  id?: string;
  key: string;
  fields: RawIssueFields;
};

type RawLinkedIssue = {
  id?: string;
  key: string;
  fields?: Pick<RawIssueFields, 'summary' | 'status' | 'issuetype' | 'priority'>;
};

type RawIssueLink = {
  id?: string;
  type?: { name?: string; inward?: string; outward?: string };
  inwardIssue?: RawLinkedIssue;
  outwardIssue?: RawLinkedIssue;
};

type RawComment = {
  id: string;
  self?: string;
  body?: unknown;
  renderedBody?: string;
  author?: JiraUser;
  updateAuthor?: JiraUser;
  created?: string;
  updated?: string;
  visibility?: { type?: string; value?: string };
  properties?: RawEntityProperty[];
};

type RawEntityProperty = {
  id?: string;
  key?: string;
  value?: unknown;
};

type RawAttachment = {
  id: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  author?: JiraUser;
  created?: string;
  content?: string;
  thumbnail?: string;
  self?: string;
};

type IssueSearchResponse = {
  issues: RawIssue[];
  nextPageToken?: string;
  isLast?: boolean;
};

type CommentsResponse = {
  startAt: number;
  maxResults: number;
  total?: number;
  comments: RawComment[];
};

type ProjectSearchResponse = {
  startAt: number;
  maxResults: number;
  total?: number;
  isLast?: boolean;
  nextPage?: string;
  values: RawProject[];
};

type RawProject = {
  id: string;
  key: string;
  name: string;
  projectTypeKey?: string;
  simplified?: boolean;
  style?: string;
  insight?: { totalIssueCount?: number; lastIssueUpdateTime?: string };
};

const SEARCH_FIELDS = [
  'summary',
  'status',
  'assignee',
  'reporter',
  'priority',
  'issuetype',
  'updated',
  'created',
  'labels',
  'project',
];

const DETAIL_FIELDS = [
  ...SEARCH_FIELDS,
  'description',
  'parent',
  'subtasks',
  'issuelinks',
  'components',
  'fixVersions',
  'versions',
];

const additionalFieldsSchema = z
  .array(
    z
      .string()
      .regex(/^[A-Za-z0-9_.-]+$/, 'Use a Jira field name or ID.'),
  )
  .max(25)
  .default([])
  .describe('Optional extra Jira field IDs or names, e.g. customfield_12345.');

export function registerJiraTools(
  server: McpServer,
  client: AtlassianClient,
): void {
  server.registerTool(
    'jira_search_issues',
    {
      title: 'Search Jira issues (JQL)',
      description:
        'Search Jira Cloud issues using JQL. Returns normalized issue summaries and a nextPageToken when more results are available.',
      inputSchema: {
        jql: z.string().describe('Raw JQL query string.'),
        maxResults: z.number().int().min(1).max(100).default(25),
        nextPageToken: z.string().optional(),
        additionalFields: additionalFieldsSchema,
      },
    },
    async ({ jql, maxResults, nextPageToken, additionalFields }) => {
      const data = await client.jira<IssueSearchResponse>('/search/jql', {
        query: {
          jql,
          fields: fieldList(SEARCH_FIELDS, additionalFields),
          maxResults,
          nextPageToken,
        },
      });
      const issues = data.issues.map((issue) =>
        normalizeIssueSummary(issue, client.siteUrl(), additionalFields),
      );
      return toolResult(
        {
          count: issues.length,
          pagination: {
            isLast: data.isLast ?? true,
            nextPageToken: data.nextPageToken ?? null,
          },
          issues,
        },
        [
          `Found ${issues.length} Jira issue${issues.length === 1 ? '' : 's'}.`,
          data.nextPageToken ? `Next page token: ${data.nextPageToken}` : '',
          ...issues.map((issue) => `- ${issue.key}: ${issue.summary ?? '(no summary)'}`),
        ],
      );
    },
  );

  server.registerTool(
    'jira_get_issue',
    {
      title: 'Get a Jira issue by key',
      description:
        'Fetch a single Jira issue with normalized metadata, Markdown description, linked references, and optional recent comments.',
      inputSchema: {
        key: z.string().describe('Issue key, e.g. ENG-1234.'),
        includeComments: z.boolean().default(true),
        commentsLimit: z.number().int().min(0).max(50).default(10),
        includeRenderedBody: z.boolean().default(false),
        includeProperties: z.boolean().default(false),
        includeRaw: z.boolean().default(false),
        additionalFields: additionalFieldsSchema,
      },
    },
    async ({
      key,
      includeComments,
      commentsLimit,
      includeRenderedBody,
      includeProperties,
      includeRaw,
      additionalFields,
    }) => {
      const raw = await client.jira<RawIssue>(`/issue/${encodeURIComponent(key)}`, {
        query: { fields: fieldList(DETAIL_FIELDS, additionalFields) },
      });
      const comments =
        includeComments && commentsLimit > 0
          ? await fetchComments(
              client,
              key,
              0,
              commentsLimit,
              '-created',
              commentExpand(includeRenderedBody, includeProperties),
            )
          : null;
      const issue = normalizeIssueDetail(
        raw,
        comments,
        client.siteUrl(),
        additionalFields,
        includeRaw,
      );

      return toolResult(
        issue,
        [
          `${issue.key}: ${issue.summary ?? '(no summary)'}`,
          `Status: ${issue.status ?? 'unknown'}`,
          issue.description ? `Description:\n${issue.description}` : '',
          issue.linkedReferences.length
            ? `Linked references: ${issue.linkedReferences
                .map(referenceLabel)
                .join(', ')}`
            : '',
        ],
      );
    },
  );

  server.registerTool(
    'jira_get_issue_comments',
    {
      title: 'Get Jira issue comments',
      description:
        'Fetch comments for a Jira issue with Markdown bodies and pagination metadata.',
      inputSchema: {
        key: z.string().describe('Issue key, e.g. ENG-1234.'),
        startAt: z.number().int().min(0).default(0),
        maxResults: z.number().int().min(1).max(100).default(25),
        orderBy: z.string().default('-created'),
        includeRenderedBody: z.boolean().default(false),
        includeProperties: z.boolean().default(false),
      },
    },
    async ({
      key,
      startAt,
      maxResults,
      orderBy,
      includeRenderedBody,
      includeProperties,
    }) => {
      const data = await fetchComments(
        client,
        key,
        startAt,
        maxResults,
        orderBy,
        commentExpand(includeRenderedBody, includeProperties),
      );
      const comments = normalizeComments(data.comments, client.siteUrl());
      return toolResult(
        {
          key,
          pagination: {
            startAt: data.startAt,
            maxResults: data.maxResults,
            total: data.total ?? null,
          },
          comments,
        },
        [
          `Fetched ${comments.length} comment${comments.length === 1 ? '' : 's'} for ${key}.`,
          ...comments.map(
            (comment) =>
              `- ${comment.id} by ${comment.author?.displayName ?? 'unknown'}`,
          ),
        ],
      );
    },
  );

  server.registerTool(
    'jira_get_issue_attachments',
    {
      title: 'Get Jira issue attachments',
      description:
        'Fetch Jira issue attachment metadata. Does not download attachment content.',
      inputSchema: {
        key: z.string().describe('Issue key, e.g. ENG-1234.'),
      },
    },
    async ({ key }) => {
      const raw = await client.jira<RawIssue>(`/issue/${encodeURIComponent(key)}`, {
        query: { fields: 'attachment' },
      });
      const attachments = (raw.fields.attachment ?? []).map((attachment) =>
        normalizeAttachment(attachment, client.siteUrl()),
      );

      return toolResult(
        {
          key: raw.key,
          count: attachments.length,
          attachments,
        },
        [
          `Found ${attachments.length} attachment${attachments.length === 1 ? '' : 's'} for ${raw.key}.`,
          ...attachments.map(
            (attachment) =>
              `- ${attachment.filename ?? attachment.id}: ${attachment.mimeType ?? 'unknown'}`,
          ),
        ],
      );
    },
  );

  server.registerTool(
    'jira_search_projects',
    {
      title: 'Search Jira projects',
      description: 'Search visible Jira projects for project keys and names.',
      inputSchema: {
        query: z.string().optional(),
        startAt: z.number().int().min(0).default(0),
        maxResults: z.number().int().min(1).max(100).default(25),
      },
    },
    async ({ query, startAt, maxResults }) => {
      const data = await client.jira<ProjectSearchResponse>('/project/search', {
        query: { query, startAt, maxResults },
      });
      const projects = data.values.map((project) =>
        normalizeProject(project, client.siteUrl()),
      );
      return toolResult(
        {
          count: projects.length,
          pagination: {
            startAt: data.startAt,
            maxResults: data.maxResults,
            total: data.total ?? null,
            isLast: data.isLast ?? null,
            nextPage: data.nextPage ?? null,
          },
          projects,
        },
        [
          `Found ${projects.length} Jira project${projects.length === 1 ? '' : 's'}.`,
          ...projects.map((project) => `- ${project.key}: ${project.name}`),
        ],
      );
    },
  );
}

async function fetchComments(
  client: AtlassianClient,
  key: string,
  startAt: number,
  maxResults: number,
  orderBy: string,
  expand: string | undefined,
): Promise<CommentsResponse> {
  return client.jira<CommentsResponse>(`/issue/${encodeURIComponent(key)}/comment`, {
    query: {
      startAt,
      maxResults,
      orderBy,
      expand,
    },
  });
}

function commentExpand(
  includeRenderedBody: boolean,
  includeProperties: boolean,
): string | undefined {
  const fields = [
    ...(includeRenderedBody ? ['renderedBody'] : []),
    ...(includeProperties ? ['properties'] : []),
  ];
  return fields.length ? fields.join(',') : undefined;
}

function normalizeIssueSummary(
  raw: RawIssue,
  siteUrl: string,
  additionalFields: string[],
) {
  const fields = raw.fields ?? {};
  return {
    id: raw.id ?? null,
    key: raw.key,
    url: `${siteUrl}/browse/${raw.key}`,
    summary: fields.summary ?? null,
    status: fields.status?.name ?? null,
    statusCategory: fields.status?.statusCategory?.key ?? null,
    type: fields.issuetype?.name ?? null,
    priority: fields.priority?.name ?? null,
    assignee: normalizeUser(fields.assignee),
    reporter: normalizeUser(fields.reporter),
    project: normalizeNamedEntity(fields.project),
    labels: fields.labels ?? [],
    created: fields.created ?? null,
    updated: fields.updated ?? null,
    extraFields: pickFields(fields, additionalFields),
  };
}

function normalizeIssueDetail(
  raw: RawIssue,
  comments: CommentsResponse | null,
  siteUrl: string,
  additionalFields: string[],
  includeRaw: boolean,
) {
  const fields = raw.fields ?? {};
  const description = adfToMarkdown(fields.description);
  const normalizedComments = comments
    ? {
        pagination: {
          startAt: comments.startAt,
          maxResults: comments.maxResults,
          total: comments.total ?? null,
        },
        items: normalizeComments(comments.comments, siteUrl),
      }
    : null;
  const issueLinks = (fields.issuelinks ?? []).map((link) =>
    normalizeIssueLink(link, siteUrl),
  );
  const linkedReferences = dedupeReferences([
    ...issueLinks.flatMap((link) => link.references),
    ...extractJiraReferencesFromText(description, siteUrl, 'mentioned in description'),
    ...(normalizedComments?.items.flatMap((comment) => comment.linkedReferences) ?? []),
  ]);

  return {
    ...normalizeIssueSummary(raw, siteUrl, additionalFields),
    description,
    project: normalizeNamedEntity(fields.project),
    parent: fields.parent ? normalizeLinkedIssue(fields.parent, siteUrl) : null,
    subtasks: (fields.subtasks ?? []).map((issue) => normalizeLinkedIssue(issue, siteUrl)),
    components: (fields.components ?? []).map(normalizeNamedEntity),
    fixVersions: (fields.fixVersions ?? []).map(normalizeNamedEntity),
    affectsVersions: (fields.versions ?? []).map(normalizeNamedEntity),
    issueLinks: issueLinks.map(({ id, relationship, issue }) => ({
      id,
      relationship,
      issue,
    })),
    comments: normalizedComments,
    linkedReferences,
    ...(includeRaw
      ? {
          raw: {
            description: fields.description ?? null,
            comments: comments?.comments ?? null,
          },
        }
      : {}),
  };
}

function normalizeComments(comments: RawComment[], siteUrl: string) {
  return comments.map((comment) => {
    const body = adfToMarkdown(comment.body);
    const metadata = extractAdfMetadata(comment.body);
    return {
      id: comment.id,
      selfUrl: comment.self ? absoluteUrl(comment.self, siteUrl) : null,
      author: normalizeUser(comment.author),
      updateAuthor: normalizeUser(comment.updateAuthor),
      body,
      renderedBody: comment.renderedBody ?? null,
      created: comment.created ?? null,
      updated: comment.updated ?? null,
      visibility: comment.visibility ?? null,
      properties: comment.properties ?? [],
      mentions: metadata.mentions,
      inlineCards: metadata.inlineCards,
      media: metadata.media,
      linkedReferences: extractJiraReferencesFromText(body, siteUrl, 'mentioned in comment'),
    };
  });
}

function normalizeAttachment(attachment: RawAttachment, siteUrl: string) {
  return {
    id: attachment.id,
    filename: attachment.filename ?? null,
    mimeType: attachment.mimeType ?? null,
    size: attachment.size ?? null,
    author: normalizeUser(attachment.author),
    created: attachment.created ?? null,
    contentUrl: attachment.content ? absoluteUrl(attachment.content, siteUrl) : null,
    thumbnailUrl: attachment.thumbnail
      ? absoluteUrl(attachment.thumbnail, siteUrl)
      : null,
    selfUrl: attachment.self ? absoluteUrl(attachment.self, siteUrl) : null,
  };
}

function normalizeIssueLink(link: RawIssueLink, siteUrl: string) {
  const linkedIssue = link.outwardIssue ?? link.inwardIssue;
  const relationship = link.outwardIssue
    ? link.type?.outward
    : (link.type?.inward ?? link.type?.name);
  const issue = linkedIssue ? normalizeLinkedIssue(linkedIssue, siteUrl) : null;
  const references = linkedIssue
    ? [
        jiraIssueReference(
          linkedIssue.key,
          siteUrl,
          relationship ?? 'linked issue',
          linkedIssue.key,
        ),
      ]
    : [];

  return {
    id: link.id ?? null,
    relationship: relationship ?? null,
    issue,
    references,
  };
}

function normalizeLinkedIssue(issue: RawLinkedIssue, siteUrl: string) {
  return {
    id: issue.id ?? null,
    key: issue.key,
    url: `${siteUrl}/browse/${issue.key}`,
    summary: issue.fields?.summary ?? null,
    status: issue.fields?.status?.name ?? null,
    type: issue.fields?.issuetype?.name ?? null,
    priority: issue.fields?.priority?.name ?? null,
  };
}

function normalizeProject(project: RawProject, siteUrl: string) {
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    projectTypeKey: project.projectTypeKey ?? null,
    simplified: project.simplified ?? null,
    style: project.style ?? null,
    issueCount: project.insight?.totalIssueCount ?? null,
    lastIssueUpdateTime: project.insight?.lastIssueUpdateTime ?? null,
    url: `${siteUrl}/browse/${project.key}`,
  };
}

function normalizeUser(user: JiraUser | null | undefined) {
  if (!user) return null;
  return {
    accountId: user.accountId ?? null,
    displayName: user.displayName ?? null,
    emailAddress: user.emailAddress ?? null,
    active: user.active ?? null,
  };
}

function normalizeNamedEntity(entity: NamedEntity | null | undefined) {
  if (!entity) return null;
  return {
    id: entity.id ?? null,
    key: entity.key ?? null,
    name: entity.name ?? null,
  };
}

function pickFields(
  fields: RawIssueFields,
  additionalFields: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    additionalFields
      .filter((field) => Object.prototype.hasOwnProperty.call(fields, field))
      .map((field) => [field, fields[field]]),
  );
}

function fieldList(baseFields: string[], additionalFields: string[]): string {
  return Array.from(new Set([...baseFields, ...additionalFields])).join(',');
}

function referenceLabel(ref: LinkedReference): string {
  return ref.key ?? ref.title ?? ref.id ?? ref.url ?? ref.type;
}
