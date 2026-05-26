import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adfToMarkdown,
  confluenceStorageToMarkdown,
  extractAdfMetadata,
} from '../src/content.js';
import {
  extractExternalLinksFromStorage,
  extractConfluenceReferencesFromStorage,
  extractJiraReferencesFromText,
  jiraIssueReference,
} from '../src/references.js';

test('converts Jira ADF to Markdown', () => {
  const markdown = adfToMarkdown({
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See ' },
          {
            type: 'text',
            text: 'ENG-123',
            marks: [{ type: 'strong' }],
          },
          { type: 'text', text: ' and docs.' },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
          },
        ],
      },
    ],
  });

  assert.equal(markdown, 'See **ENG-123** and docs.\n\n- first');
});

test('extracts Jira ADF mentions, inline cards, and media metadata', () => {
  const adf = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'mention',
            attrs: { id: 'abc-123', text: '@Ada Lovelace' },
          },
          {
            type: 'inlineCard',
            attrs: { url: 'https://example.atlassian.net/browse/ENG-1' },
          },
        ],
      },
      {
        type: 'mediaSingle',
        content: [
          {
            type: 'media',
            attrs: {
              id: 'media-1',
              type: 'file',
              collection: 'jira-attachments',
              alt: 'screenshot.png',
            },
          },
        ],
      },
    ],
  };

  assert.equal(
    adfToMarkdown(adf),
    '@Ada Lovelace[https://example.atlassian.net/browse/ENG-1](https://example.atlassian.net/browse/ENG-1)\n\n[media: screenshot.png]',
  );
  assert.deepEqual(extractAdfMetadata(adf), {
    mentions: [{ accountId: 'abc-123', displayText: '@Ada Lovelace' }],
    inlineCards: [{ url: 'https://example.atlassian.net/browse/ENG-1' }],
    media: [
      {
        id: 'media-1',
        type: 'file',
        collection: 'jira-attachments',
        alt: 'screenshot.png',
      },
    ],
  });
});

test('converts Confluence storage links to Markdown text', () => {
  const markdown = confluenceStorageToMarkdown(`
    <p>For details:
      <ac:link>
        <ri:page ri:content-id="456" ri:content-title="Retail Media Program Handoff" />
        <ac:plain-text-link-body><![CDATA[Retail Media Program Handoff]]></ac:plain-text-link-body>
      </ac:link>
    </p>
  `);

  assert.equal(
    markdown,
    'For details: [Retail Media Program Handoff](/wiki/pages/viewpage.action?pageId=456)',
  );
});

test('extracts followable Jira and Confluence references', () => {
  const siteUrl = 'https://example.atlassian.net';
  const jiraRefs = extractJiraReferencesFromText(
    'See ENG-123, OPS_ABC-9, and ENG-123 again.',
    siteUrl,
  );
  assert.deepEqual(
    jiraRefs.map((ref) => ref.key),
    ['ENG-123', 'OPS_ABC-9'],
  );
  assert.deepEqual(
    jiraRefs.map((ref) => ref.resolved),
    [false, false],
  );
  assert.equal(
    extractJiraReferencesFromText(
      'HTTP-2 and COVID-19 are not guaranteed Jira issues.',
      siteUrl,
    ).every((ref) => ref.resolved === false),
    true,
  );
  assert.equal(
    jiraIssueReference('ENG-123', siteUrl, 'blocks', 'ENG-123').resolved,
    true,
  );

  const confluenceRefs = extractConfluenceReferencesFromStorage(
    `
      <ac:link>
        <ri:page ri:content-title="Retail Media Program Handoff" ri:space-key="ENG" />
        <ac:plain-text-link-body><![CDATA[Retail Media Program Handoff]]></ac:plain-text-link-body>
      </ac:link>
      <a href="/wiki/spaces/ENG/pages/456/Architecture">Architecture</a>
    `,
    siteUrl,
  );

  assert.equal(confluenceRefs[0].resolved, false);
  assert.equal(confluenceRefs[0].suggestedTool, 'confluence_search_pages');
  assert.equal(confluenceRefs[1].resolved, true);
  assert.deepEqual(confluenceRefs[1].suggestedInput, { id: '456' });
});

test('preserves content-bearing Confluence macros', () => {
  assert.equal(
    confluenceStorageToMarkdown(`
      <ac:structured-macro ac:name="code">
        <ac:parameter ac:name="language">typescript</ac:parameter>
        <ac:plain-text-body><![CDATA[const x = 1;]]></ac:plain-text-body>
      </ac:structured-macro>
    `),
    '```typescript\nconst x = 1;\n```',
  );

  assert.equal(
    confluenceStorageToMarkdown(`
      <ac:structured-macro ac:name="panel">
        <ac:parameter ac:name="title">Heads up</ac:parameter>
        <ac:rich-text-body><p>Important <strong>details</strong>.</p></ac:rich-text-body>
      </ac:structured-macro>
    `),
    '**Heads up**\n\nImportant **details**.',
  );

  assert.equal(
    confluenceStorageToMarkdown(`
      <ac:structured-macro ac:name="expand">
        <ac:parameter ac:name="title">More</ac:parameter>
        <ac:rich-text-body><p>Hidden info.</p></ac:rich-text-body>
      </ac:structured-macro>
    `),
    '**More**\n\nHidden info.',
  );
});

test('extracts external link labels when available', () => {
  assert.deepEqual(
    extractExternalLinksFromStorage(
      `
        <ac:link>
          <ri:url ri:value="https://example.com/deep" />
          <ac:plain-text-link-body><![CDATA[Deep Link]]></ac:plain-text-link-body>
        </ac:link>
        <ri:url ri:value="https://raw.example" />
      `,
      'https://example.atlassian.net',
    ),
    [
      { title: 'Deep Link', url: 'https://example.com/deep' },
      { title: 'https://raw.example', url: 'https://raw.example' },
    ],
  );
});
