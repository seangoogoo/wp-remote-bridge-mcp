import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerBackupTools } from './tools/backup.js';
import { registerLifecycleTools } from './tools/bridge-lifecycle.js';
import type { ToolContext } from './tools/common.js';
import { registerOptionTools } from './tools/options.js';
import { registerQueryTools } from './tools/query.js';
import { registerRunTools } from './tools/run.js';
import { registerSchemaTools } from './tools/schema.js';
import { registerSchemaResourceTools } from './tools/schema-resource.js';
import { registerSearchReplaceTools } from './tools/search-replace.js';
import { registerWriteTools } from './tools/write.js';

export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'wp-remote-bridge', version: '0.1.0' });
  for (const register of [registerLifecycleTools, registerSchemaTools, registerSchemaResourceTools, registerOptionTools, registerQueryTools, registerWriteTools, registerSearchReplaceTools, registerBackupTools, registerRunTools]) {
    register(server, ctx);
  }
  return server;
}
