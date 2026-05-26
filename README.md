# atlassian-mcp

A Model Context Protocol (MCP) server that exposes read-only Jira and Confluence
tools for Atlassian Cloud over stdio.

## Tools

| Tool | What it does |
| --- | --- |
| `jira_search_issues` | Search Jira issues with raw JQL and `nextPageToken` pagination. |
| `jira_get_issue` | Fetch a single issue with metadata, Markdown description, references, and optional recent comments. |
| `jira_get_issue_comments` | Fetch paginated comments for one issue. |
| `jira_get_issue_attachments` | Fetch attachment metadata for one issue. |
| `jira_search_projects` | Search visible Jira projects for project keys and names. |
| `confluence_search_pages` | Search Confluence with raw CQL and cursor pagination. |
| `confluence_get_page` | Fetch a page by ID with Markdown body and extracted references. |
| `confluence_get_page_comments` | Fetch footer and inline page comments, including nested replies. |
| `confluence_get_page_attachments` | Fetch page attachment metadata. |
| `confluence_list_spaces` | List visible Confluence spaces. |
| `confluence_get_page_children` | List direct child pages for a page. |

Tool results include `structuredContent` for agents and a concise text summary for
humans. Page and issue reads also return `linkedReferences`, including Jira keys
and Confluence page links with a `suggestedTool` and `suggestedInput`. Agents can
use those references to intentionally fetch more context instead of being limited
to the current page or issue text. Attachment tools return metadata and URLs only;
they do not download or interpret binary files.

## Rate limits

This MCP uses Atlassian API-token Basic auth, which is currently governed by
Atlassian's burst rate limits rather than the Forge/OAuth points-based app
limits. The shared client honors `Retry-After` on `429 Too Many Requests` and
transient `503 Service Unavailable` responses by waiting once, capped at 30
seconds, then retrying the request. If Atlassian still rejects the call, the tool
fails with rate-limit metadata from the response headers.

V1 does not maintain a global request queue or proactively slow down on
`X-RateLimit-NearLimit`; the current read-only, agent-driven usage should stay
well below the default burst limits.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create an Atlassian API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
3. Copy `.env.example` to `.env` and fill in:
   - `ATLASSIAN_SITE` — your site host, e.g. `yourcompany.atlassian.net` (no scheme).
   - `ATLASSIAN_EMAIL` — the email tied to the token.
   - `ATLASSIAN_API_TOKEN` — the token from step 2.

## Run locally

```bash
npm run dev
```

The server speaks JSON-RPC over stdio. It will log `atlassian-mcp listening on stdio` to **stderr** (never stdout — stdout is the protocol channel).

## Security notes

- The client only issues `GET` requests and only to the configured Atlassian site.
- `ATLASSIAN_SITE` must resolve to an HTTPS origin; tokens are never sent to HTTP.
- Use a dedicated Atlassian account with the minimum Jira and Confluence read access your agents need.
- Treat page, issue, and comment bodies as untrusted content. They can contain prompt-injection text even when they come from internal systems.

## Verify

```bash
npm run typecheck
npm run build
npm test
```

Tests use mocked network calls and a local stdio smoke test. They do not require
real Atlassian credentials.

## Register with Claude Code

Add an entry to your `~/.claude.json` under `mcpServers` (or use `claude mcp add`):

```json
{
  "mcpServers": {
    "atlassian": {
      "command": "npx",
      "args": ["tsx", "/Users/davidalamu/code/atlassian_mcp/src/index.ts"],
      "env": {
        "ATLASSIAN_SITE": "yourcompany.atlassian.net",
        "ATLASSIAN_EMAIL": "you@yourcompany.com",
        "ATLASSIAN_API_TOKEN": "..."
      }
    }
  }
}
```

For a production install, run `npm run build` and point `command` at `node` with `args: ["/abs/path/dist/index.js"]`.

## Project layout

```
src/
  index.ts        entry point — wires tools to the server, connects stdio
  atlassian.ts    shared HTTP client (Basic auth, base URLs, error type)
  content.ts      Jira ADF and Confluence storage conversion
  references.ts   Jira/Confluence reference extraction
  mcp.ts          shared MCP response helpers
  jira.ts         jira_* tools
  confluence.ts   confluence_* tools
```
