/**
 * @claude-support/assistants
 *
 * Framework for building AI assistants using the IACT (Interactive Agents Call Tree) pattern.
 * Inspired by AIlice's agent architecture.
 */

import { createLogger, EventEmitter, type MemoryEntry, type MCPTool } from '@claude-support/core';
import type { MemoryStore } from '@claude-support/memory';
import type { ClaudeContext } from '@claude-support/context';
import type { Multiplexer } from '@claude-support/multiplexer';

const logger = createLogger('assistants');

// Event types for Assistant
interface AssistantEvents extends Record<string, unknown> {
  thinking: { turn: number; maxTurns: number };
  tool_call: { name: string; arguments: Record<string, unknown> };
  tool_result: { name: string; result: ToolResult };
  response: { content: string };
  error: { error: string };
  spawn: { parentId: string; childId: string; name: string };
  complete: { content: string; turns: number };
}

// Event types for AgentTree
interface AgentTreeEvents extends Record<string, unknown> {
  spawn: { parentId: string; childId: string; name: string };
  running: { agentId: string; name: string };
  completed: { agentId: string; name: string; result: string };
  failed: { agentId: string; name: string; error: string };
}

// ============================================================================
// Types
// ============================================================================

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, ToolParameter>;
  required?: string[];
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export interface ToolParameter {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  enum?: string[];
  default?: unknown;
}

export interface ToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface AssistantEvent {
  type: 'thinking' | 'tool_call' | 'tool_result' | 'response' | 'error' | 'spawn' | 'complete';
  data: unknown;
  timestamp: Date;
}

export interface AssistantConfig {
  name: string;
  description?: string;
  systemPrompt: string;
  tools?: Tool[];
  memory?: MemoryStore;
  context?: ClaudeContext;
  llm?: Multiplexer;
  maxTurns?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface RunOptions {
  contextTokens?: number;
  stream?: boolean;
}

// ============================================================================
// Tool Execution Context
// ============================================================================

export class ToolContext {
  private assistant: Assistant;
  private executionId: string;

  constructor(assistant: Assistant, executionId: string) {
    this.assistant = assistant;
    this.executionId = executionId;
  }

  /**
   * Store something in memory
   */
  async remember(content: string, metadata?: Record<string, unknown>): Promise<string> {
    if (!this.assistant.memory) {
      throw new Error('No memory store configured');
    }
    return this.assistant.memory.store(content, { metadata: { ...metadata, executionId: this.executionId } });
  }

  /**
   * Recall from memory
   */
  async recall(query: string, limit = 5): Promise<MemoryEntry[]> {
    if (!this.assistant.memory) {
      return [];
    }
    const result = await this.assistant.memory.retrieve(query, { limit });
    return result.entries;
  }

  /**
   * Get context for a query
   */
  async getContext(query: string, tokenLimit?: number): Promise<string> {
    if (!this.assistant.context) {
      return '';
    }
    return this.assistant.context.getOptimal(query, tokenLimit);
  }

  /**
   * Spawn a child assistant
   */
  async spawn(config: AssistantConfig, input: string): Promise<string> {
    const child = new Assistant(config);
    const result = await child.runToCompletion(input);
    return result;
  }
}

// ============================================================================
// Assistant
// ============================================================================

export class Assistant extends EventEmitter<AssistantEvents> {
  name: string;
  description?: string;
  systemPrompt: string;
  tools: Map<string, Tool> = new Map();
  memory?: MemoryStore;
  context?: ClaudeContext;
  llm?: Multiplexer;

  private maxTurns: number;
  private maxTokens: number;
  private temperature: number;
  private conversationHistory: Message[] = [];

  constructor(config: AssistantConfig) {
    super();
    this.name = config.name;
    this.description = config.description;
    this.systemPrompt = config.systemPrompt;
    this.memory = config.memory;
    this.context = config.context;
    this.llm = config.llm;
    this.maxTurns = config.maxTurns ?? 10;
    this.maxTokens = config.maxTokens ?? 4096;
    this.temperature = config.temperature ?? 0.7;

    if (config.tools) {
      for (const tool of config.tools) {
        this.addTool(tool);
      }
    }

    logger.debug(`Created assistant: ${this.name}`);
  }

  /**
   * Add a tool to the assistant
   */
  addTool(tool: Tool): this {
    this.tools.set(tool.name, tool);
    logger.debug(`Added tool: ${tool.name}`);
    return this;
  }

  /**
   * Remove a tool
   */
  removeTool(name: string): boolean {
    return this.tools.delete(name);
  }

  /**
   * Run the assistant with input, yielding events
   */
  async *run(input: string, options: RunOptions = {}): AsyncIterable<AssistantEvent> {
    const executionId = `exec_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const toolContext = new ToolContext(this, executionId);

    // Build system message with context
    let systemMessage = this.systemPrompt;

    if (this.context && options.contextTokens) {
      try {
        const contextData = await this.context.getOptimal(input, options.contextTokens);
        if (contextData) {
          systemMessage += `\n\n## Relevant Context\n\n${contextData}`;
        }
      } catch (err) {
        logger.warn('Failed to get context:', err);
      }
    }

    // Initialize conversation
    this.conversationHistory = [
      { role: 'system', content: systemMessage },
      { role: 'user', content: input },
    ];

    // IACT loop
    for (let turn = 0; turn < this.maxTurns; turn++) {
      yield {
        type: 'thinking',
        data: { turn, maxTurns: this.maxTurns },
        timestamp: new Date(),
      };

      if (!this.llm) {
        throw new Error('No LLM configured');
      }

      // Build OpenAI-compatible request
      const toolDefs = this.buildToolDefinitions();

      try {
        const response = await this.llm.chat.completions.create({
          messages: this.conversationHistory as Parameters<typeof this.llm.chat.completions.create>[0]['messages'],
          max_tokens: this.maxTokens,
          temperature: this.temperature,
          tools: toolDefs.length > 0 ? toolDefs : undefined,
        });

        const message = response.choices[0]?.message;
        if (!message) {
          throw new Error('No response from LLM');
        }

        // Check for tool calls
        if (message.tool_calls && message.tool_calls.length > 0) {
          // Add assistant message to history
          this.conversationHistory.push({
            role: 'assistant',
            content: message.content || '',
          });

          // Execute each tool call
          for (const toolCall of message.tool_calls) {
            const toolName = toolCall.function.name;
            const toolArgs = JSON.parse(toolCall.function.arguments || '{}');

            yield {
              type: 'tool_call',
              data: { name: toolName, arguments: toolArgs },
              timestamp: new Date(),
            };

            const tool = this.tools.get(toolName);
            if (!tool) {
              const errorResult: ToolResult = {
                success: false,
                error: `Unknown tool: ${toolName}`,
              };

              yield {
                type: 'tool_result',
                data: { name: toolName, result: errorResult },
                timestamp: new Date(),
              };

              this.conversationHistory.push({
                role: 'tool',
                content: JSON.stringify(errorResult),
                toolCallId: toolCall.id,
                name: toolName,
              });
              continue;
            }

            try {
              // Inject tool context if handler supports it
              const result = await tool.handler({ ...toolArgs, _context: toolContext });

              yield {
                type: 'tool_result',
                data: { name: toolName, result },
                timestamp: new Date(),
              };

              this.conversationHistory.push({
                role: 'tool',
                content: JSON.stringify(result),
                toolCallId: toolCall.id,
                name: toolName,
              });
            } catch (err) {
              const errorResult: ToolResult = {
                success: false,
                error: err instanceof Error ? err.message : String(err),
              };

              yield {
                type: 'tool_result',
                data: { name: toolName, result: errorResult },
                timestamp: new Date(),
              };

              this.conversationHistory.push({
                role: 'tool',
                content: JSON.stringify(errorResult),
                toolCallId: toolCall.id,
                name: toolName,
              });
            }
          }
        } else {
          // No tool calls - this is the final response
          const content = message.content || '';

          yield {
            type: 'response',
            data: { content },
            timestamp: new Date(),
          };

          yield {
            type: 'complete',
            data: { content, turns: turn + 1 },
            timestamp: new Date(),
          };

          return;
        }
      } catch (err) {
        yield {
          type: 'error',
          data: { error: err instanceof Error ? err.message : String(err) },
          timestamp: new Date(),
        };
        throw err;
      }
    }

    // Max turns reached
    yield {
      type: 'error',
      data: { error: `Max turns (${this.maxTurns}) reached` },
      timestamp: new Date(),
    };
  }

  /**
   * Run to completion and return final response
   */
  async runToCompletion(input: string, options: RunOptions = {}): Promise<string> {
    let finalContent = '';

    for await (const event of this.run(input, options)) {
      if (event.type === 'response' || event.type === 'complete') {
        finalContent = (event.data as { content: string }).content;
      }
      if (event.type === 'error') {
        throw new Error((event.data as { error: string }).error);
      }
    }

    return finalContent;
  }

  /**
   * Build OpenAI-compatible tool definitions
   */
  private buildToolDefinitions(): Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: {
        type: 'object';
        properties: Record<string, unknown>;
        required?: string[];
      };
    };
  }> {
    const definitions: Array<{
      type: 'function';
      function: {
        name: string;
        description: string;
        parameters: {
          type: 'object';
          properties: Record<string, unknown>;
          required?: string[];
        };
      };
    }> = [];

    for (const [name, tool] of this.tools) {
      const properties: Record<string, unknown> = {};

      for (const [paramName, param] of Object.entries(tool.parameters)) {
        properties[paramName] = {
          type: param.type,
          description: param.description,
          ...(param.enum && { enum: param.enum }),
          ...(param.default !== undefined && { default: param.default }),
        };
      }

      definitions.push({
        type: 'function',
        function: {
          name,
          description: tool.description,
          parameters: {
            type: 'object',
            properties,
            required: tool.required,
          },
        },
      });
    }

    return definitions;
  }

  /**
   * Clear conversation history
   */
  clearHistory(): void {
    this.conversationHistory = [];
  }

  /**
   * Get conversation history
   */
  getHistory(): Message[] {
    return [...this.conversationHistory];
  }
}

// ============================================================================
// IACT - Interactive Agents Call Tree
// ============================================================================

export interface AgentNode {
  id: string;
  name: string;
  assistant: Assistant;
  parent?: string;
  children: string[];
  status: 'idle' | 'running' | 'completed' | 'failed';
  result?: string;
}

export class AgentTree extends EventEmitter<AgentTreeEvents> {
  private nodes: Map<string, AgentNode> = new Map();
  private rootId?: string;

  /**
   * Create the root agent
   */
  createRoot(assistant: Assistant): string {
    const id = `agent_${Date.now()}_root`;
    this.nodes.set(id, {
      id,
      name: assistant.name,
      assistant,
      children: [],
      status: 'idle',
    });
    this.rootId = id;
    logger.info(`Created root agent: ${assistant.name}`);
    return id;
  }

  /**
   * Spawn a child agent
   */
  spawn(parentId: string, assistant: Assistant): string {
    const parent = this.nodes.get(parentId);
    if (!parent) {
      throw new Error(`Parent agent not found: ${parentId}`);
    }

    const id = `agent_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    this.nodes.set(id, {
      id,
      name: assistant.name,
      assistant,
      parent: parentId,
      children: [],
      status: 'idle',
    });

    parent.children.push(id);

    this.emit('spawn', { parentId, childId: id, name: assistant.name });
    logger.info(`Spawned agent ${assistant.name} under ${parent.name}`);

    return id;
  }

  /**
   * Run an agent
   */
  async runAgent(agentId: string, input: string, options: RunOptions = {}): Promise<string> {
    const node = this.nodes.get(agentId);
    if (!node) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    node.status = 'running';
    this.emit('running', { agentId, name: node.name });

    try {
      const result = await node.assistant.runToCompletion(input, options);
      node.status = 'completed';
      node.result = result;
      this.emit('completed', { agentId, name: node.name, result });
      return result;
    } catch (err) {
      node.status = 'failed';
      node.result = err instanceof Error ? err.message : String(err);
      this.emit('failed', { agentId, name: node.name, error: node.result });
      throw err;
    }
  }

  /**
   * Get agent by ID
   */
  getAgent(agentId: string): AgentNode | undefined {
    return this.nodes.get(agentId);
  }

  /**
   * Get root agent
   */
  getRoot(): AgentNode | undefined {
    return this.rootId ? this.nodes.get(this.rootId) : undefined;
  }

  /**
   * Get all agents
   */
  getAllAgents(): AgentNode[] {
    return Array.from(this.nodes.values());
  }

  /**
   * Get tree structure
   */
  getTree(): object {
    const buildTree = (nodeId: string): object => {
      const node = this.nodes.get(nodeId);
      if (!node) return {};

      return {
        id: node.id,
        name: node.name,
        status: node.status,
        result: node.result?.slice(0, 100),
        children: node.children.map(buildTree),
      };
    };

    return this.rootId ? buildTree(this.rootId) : {};
  }
}

// ============================================================================
// Built-in Tools
// ============================================================================

/**
 * Create a memory tool for storing/retrieving information
 */
export function createMemoryTool(memory: MemoryStore): Tool {
  return {
    name: 'memory',
    description: 'Store or retrieve information from memory',
    parameters: {
      action: {
        type: 'string',
        description: 'The action to perform',
        enum: ['store', 'retrieve', 'search'],
      },
      content: {
        type: 'string',
        description: 'Content to store (for store action) or query (for retrieve/search)',
      },
      tags: {
        type: 'array',
        description: 'Tags for organizing stored content',
      },
    },
    required: ['action', 'content'],
    handler: async (args) => {
      const { action, content, tags } = args as {
        action: 'store' | 'retrieve' | 'search';
        content: string;
        tags?: string[];
      };

      try {
        switch (action) {
          case 'store':
            const id = await memory.store(content, { tags });
            return { success: true, data: { id } };

          case 'retrieve':
            const results = await memory.retrieve(content, { limit: 5 });
            return { success: true, data: { results } };

          case 'search':
            const searchResults = await memory.retrieve(content, { tags, limit: 10 });
            return { success: true, data: { results: searchResults.entries } };

          default:
            return { success: false, error: `Unknown action: ${action}` };
        }
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/**
 * Create a context search tool
 */
export function createContextTool(context: ClaudeContext): Tool {
  return {
    name: 'search_docs',
    description: 'Search documentation and context for relevant information',
    parameters: {
      query: {
        type: 'string',
        description: 'The search query',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of results',
        default: 5,
      },
    },
    required: ['query'],
    handler: async (args) => {
      const { query, limit } = args as { query: string; limit?: number };

      try {
        const chunks = await context.search(query, limit ?? 5);
        return {
          success: true,
          data: chunks.map(c => ({
            content: c.content.slice(0, 500),
            source: c.source,
            relevance: c.relevance,
          })),
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create an assistant
 */
export function createAssistant(config: AssistantConfig): Assistant {
  return new Assistant(config);
}

/**
 * Create an agent tree for IACT execution
 */
export function createAgentTree(): AgentTree {
  return new AgentTree();
}

// Export types
export type { MCPTool };
