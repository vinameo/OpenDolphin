import type { CallToolResult } from '@modelcontextprotocol/server';
import type { McpContext } from '@nestjs/mcp';

export function toolError(code: string, message: string, currentState?: string): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ code, message, ...(currentState ? { currentState } : {}) }),
      },
    ],
  };
}

export function grantIdFromContext(ctx: McpContext): string {
  const grantId = ctx.authInfo?.extra?.grantId;
  if (typeof grantId !== 'string') {
    throw new Error('MCP call is not tied to an OAuth grant');
  }
  return grantId;
}
