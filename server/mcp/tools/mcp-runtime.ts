import { McpToolError } from '@lark-apaas/fullstack-nestjs-core';
import { McpDomainError } from '@server/mcp/mcp-context';

/**
 * 将纯领域 handler 抛出的 McpDomainError 转为平台 SDK 识别的 McpToolError。
 */
export async function runMcpTool<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof McpToolError) throw err;
    if (err instanceof McpDomainError) {
      throw new McpToolError(err.message, { code: err.code, data: err.data });
    }
    throw err;
  }
}
