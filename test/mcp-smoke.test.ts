import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StdioServerParameters } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

test('source stdio server exposes the read-only Atlassian tools', async () => {
  await assertToolList(['--import', 'tsx', 'src/index.ts']);
});

test('built stdio server exposes the read-only Atlassian tools', async () => {
  await assertToolList(['dist/index.js']);
});

test('server rejects invalid Jira additionalFields before calling Atlassian', async () => {
  const client = new Client({ name: 'atlassian-mcp-smoke', version: '0.0.0' });
  const transport = new StdioClientTransport(serverParams(['--import', 'tsx', 'src/index.ts']));

  await client.connect(transport);
  try {
    const result = CallToolResultSchema.parse(
      await client.callTool({
        name: 'jira_search_issues',
        arguments: {
          jql: 'project = ENG',
          additionalFields: ['bad field'],
        },
      }),
    );
    const [content] = result.content;
    const text = content?.type === 'text' ? content.text : '';

    assert.equal(result.isError, true);
    assert.match(text, /Use a Jira field name or ID/);
  } finally {
    await client.close();
  }
});

async function assertToolList(args: string[]): Promise<void> {
  const client = new Client({ name: 'atlassian-mcp-smoke', version: '0.0.0' });
  const transport = new StdioClientTransport(serverParams(args));

  await client.connect(transport);
  try {
    const result = await client.listTools();

    assert.deepEqual(
      result.tools.map((tool) => tool.name).sort(),
      [
        'confluence_get_page',
        'confluence_get_page_attachments',
        'confluence_get_page_children',
        'confluence_get_page_comments',
        'confluence_list_spaces',
        'confluence_search_pages',
        'jira_get_issue',
        'jira_get_issue_attachments',
        'jira_get_issue_comments',
        'jira_search_issues',
        'jira_search_projects',
      ],
    );
  } finally {
    await client.close();
  }
}

function serverParams(args: string[]): StdioServerParameters {
  return {
    command: process.execPath,
    args,
    cwd: process.cwd(),
    stderr: 'ignore',
    env: {
      ...process.env,
      ATLASSIAN_SITE: 'example.atlassian.net',
      ATLASSIAN_EMAIL: 'bot@example.com',
      ATLASSIAN_API_TOKEN: 'secret',
    },
  };
}
