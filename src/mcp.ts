import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export type JsonObject = Record<string, unknown>;

export function toolResult(
  structuredContent: JsonObject,
  summaryLines: string[],
): CallToolResult {
  return {
    structuredContent,
    content: [
      {
        type: 'text',
        text: summaryLines.filter(Boolean).join('\n'),
      },
    ],
  };
}
