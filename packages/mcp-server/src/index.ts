/**
 * @claude-support/mcp-server
 *
 * Base MCP server infrastructure with tool registration and transport handling.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  type CallToolRequest,
  type ListToolsRequest,
  type ListResourcesRequest,
  type ReadResourceRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { z, type ZodSchema } from 'zod';
import { type MCPTool, type MCPResource, type MCPServerConfig, createLogger } from '@claude-support/core';

const logger = createLogger('mcp-server');

// ============================================================================
// Types
// ============================================================================

export type { MCPTool, MCPResource, MCPServerConfig };

export interface ToolHandler<T = unknown> {
  (args: T): Promise<unknown>;
}

export interface RegisteredTool {
  name: string;
  description: string;
  inputSchema: z.ZodSchema;
  handler: ToolHandler;
}

export interface RegisteredResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  handler: () => Promise<string>;
}

// ============================================================================
// MCP Server Builder
// ============================================================================

export class MCPServerBuilder {
  private name: string;
  private version: string;
  private description: string;
  private tools: Map<string, RegisteredTool> = new Map();
  private resources: Map<string, RegisteredResource> = new Map();
  private server: Server | null = null;

  constructor(config: MCPServerConfig) {
    this.name = config.name;
    this.version = config.version;
    this.description = config.description || '';

    // Register provided tools
    if (config.tools) {
      for (const tool of config.tools) {
        this.addTool({
          name: tool.name,
          description: tool.description,
          inputSchema: z.object(tool.inputSchema.properties as z.ZodRawShape),
          handler: tool.handler,
        });
      }
    }
  }

  /**
   * Add a tool with Zod schema validation
   */
  addTool<T extends z.ZodSchema>(tool: {
    name: string;
    description: string;
    inputSchema: T;
    handler: (args: z.infer<T>) => Promise<unknown>;
  }): this {
    this.tools.set(tool.name, {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      handler: tool.handler as ToolHandler,
    });
    logger.debug(`Registered tool: ${tool.name}`);
    return this;
  }

  /**
   * Add a resource
   */
  addResource(resource: RegisteredResource): this {
    this.resources.set(resource.uri, resource);
    logger.debug(`Registered resource: ${resource.uri}`);
    return this;
  }

  /**
   * Build and return the MCP server
   */
  build(): Server {
    this.server = new Server(
      {
        name: this.name,
        version: this.version,
      },
      {
        capabilities: {
          tools: this.tools.size > 0 ? {} : undefined,
          resources: this.resources.size > 0 ? {} : undefined,
        },
      }
    );

    this.setupHandlers();
    return this.server;
  }

  /**
   * Setup request handlers
   */
  private setupHandlers(): void {
    if (!this.server) return;

    // List tools handler
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = Array.from(this.tools.values()).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: this.zodToJsonSchema(tool.inputSchema),
      }));

      return { tools };
    });

    // Call tool handler
    this.server.setRequestHandler(CallToolRequestSchema, async (request: CallToolRequest) => {
      const toolName = request.params.name;
      const tool = this.tools.get(toolName);

      if (!tool) {
        throw new Error(`Unknown tool: ${toolName}`);
      }

      try {
        // Validate input
        const validatedArgs = tool.inputSchema.parse(request.params.arguments);

        // Execute handler
        const result = await tool.handler(validatedArgs);

        return {
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Tool ${toolName} failed: ${message}`);

        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
    });

    // List resources handler
    if (this.resources.size > 0) {
      this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
        const resources = Array.from(this.resources.values()).map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));

        return { resources };
      });

      // Read resource handler
      this.server.setRequestHandler(ReadResourceRequestSchema, async (request: ReadResourceRequest) => {
        const resource = this.resources.get(request.params.uri);

        if (!resource) {
          throw new Error(`Unknown resource: ${request.params.uri}`);
        }

        const content = await resource.handler();

        return {
          contents: [
            {
              uri: resource.uri,
              mimeType: resource.mimeType || 'text/plain',
              text: content,
            },
          ],
        };
      });
    }
  }

  /**
   * Convert Zod schema to JSON Schema for MCP
   */
  private zodToJsonSchema(schema: z.ZodSchema): Record<string, unknown> {
    // Simple conversion for common types
    // In production, use zod-to-json-schema package
    if (schema instanceof z.ZodObject) {
      const shape = schema.shape;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, value] of Object.entries(shape)) {
        properties[key] = this.zodTypeToJsonSchema(value as z.ZodType);

        // Check if required (not optional)
        if (!(value instanceof z.ZodOptional)) {
          required.push(key);
        }
      }

      return {
        type: 'object',
        properties,
        required: required.length > 0 ? required : undefined,
      };
    }

    return { type: 'object', properties: {} };
  }

  private zodTypeToJsonSchema(type: z.ZodType): Record<string, unknown> {
    if (type instanceof z.ZodString) {
      return { type: 'string', description: type.description };
    }
    if (type instanceof z.ZodNumber) {
      return { type: 'number', description: type.description };
    }
    if (type instanceof z.ZodBoolean) {
      return { type: 'boolean', description: type.description };
    }
    if (type instanceof z.ZodArray) {
      return {
        type: 'array',
        items: this.zodTypeToJsonSchema(type.element),
        description: type.description,
      };
    }
    if (type instanceof z.ZodOptional) {
      return this.zodTypeToJsonSchema(type.unwrap());
    }
    if (type instanceof z.ZodEnum) {
      return { type: 'string', enum: type.options, description: type.description };
    }

    return { type: 'string' };
  }

  /**
   * Start the server with STDIO transport
   */
  async start(): Promise<void> {
    if (!this.server) {
      this.build();
    }

    const transport = new StdioServerTransport();
    await this.server!.connect(transport);

    logger.info(`MCP Server ${this.name} v${this.version} started`);
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a new MCP server builder
 */
export function createMCPServer(config: MCPServerConfig): MCPServerBuilder {
  return new MCPServerBuilder(config);
}

/**
 * Quick start: Create and start an MCP server
 */
export async function startMCPServer(config: MCPServerConfig): Promise<MCPServerBuilder> {
  const builder = createMCPServer(config);
  await builder.start();
  return builder;
}

// ============================================================================
// Tool Schema Helpers
// ============================================================================

export const schemas = {
  string: (description?: string) => z.string().describe(description || ''),
  number: (description?: string) => z.number().describe(description || ''),
  boolean: (description?: string) => z.boolean().describe(description || ''),
  array: <T extends z.ZodType>(itemSchema: T, description?: string) =>
    z.array(itemSchema).describe(description || ''),
  optional: <T extends z.ZodType>(schema: T) => schema.optional(),
  enum: <T extends [string, ...string[]]>(values: T, description?: string) =>
    z.enum(values).describe(description || ''),
};

export { z } from 'zod';
