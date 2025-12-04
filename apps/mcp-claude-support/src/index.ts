/**
 * @claude-support MCP Server
 *
 * Unified MCP server exposing all claude-support capabilities:
 * - Memory (store, retrieve, search)
 * - Context (search docs, read, assemble)
 * - Search (semantic, code, hybrid)
 * - Assistants (create, run)
 * - Refactor (analyze, symbols, rename)
 */

import { z } from 'zod';
import { MCPServerBuilder } from '@claude-support/mcp-server';
import { createQdrantStore, createInMemoryStore, createEmbeddingProvider } from '@claude-support/memory';
import { createClaudeContext, LocalDocumentSource, RefToolsSource, MemorySource } from '@claude-support/context';
import { createSearchEngine, createCodeSearchEngine } from '@claude-support/search';
import { createAnalyzer, createRefactor } from '@claude-support/refactor';
import { createAssistant, createMemoryTool, createContextTool } from '@claude-support/assistants';
import { createMultiplexer } from '@claude-support/multiplexer';
import { loadConfig, createLogger } from '@claude-support/core';

const logger = createLogger('mcp-server');

// ============================================================================
// Configuration
// ============================================================================

interface ServerConfig {
  memory: {
    backend: 'qdrant' | 'memory';
    qdrant?: { url: string; collection?: string };
    embeddings: { provider: 'openai' | 'ollama'; model?: string };
  };
  context: {
    paths: string[];
    patterns?: string[];
    refToolsApiKey?: string;
    maxTokens?: number;
  };
  search: {
    codePaths?: string[];
  };
  multiplexer?: {
    primary: Array<{ provider: string; model: string; weight: number; apiKey?: string }>;
    fallback?: Array<{ provider: string; model: string; weight: number; apiKey?: string }>;
  };
}

async function loadServerConfig(): Promise<ServerConfig> {
  try {
    const config = await loadConfig<ServerConfig>('claude-support.config.yaml');
    return config;
  } catch {
    // Return defaults
    return {
      memory: {
        backend: 'memory',
        embeddings: { provider: 'openai' },
      },
      context: {
        paths: [process.cwd()],
        patterns: ['**/CLAUDE.md', '**/README.md', '**/docs/**/*.md'],
        maxTokens: 100000,
      },
      search: {},
    };
  }
}

// ============================================================================
// Main
// ============================================================================

async function main() {
  const config = await loadServerConfig();
  logger.info('Starting claude-support MCP server...');

  // ============================================================================
  // Initialize Services
  // ============================================================================

  // Memory
  const embeddings = createEmbeddingProvider({
    provider: config.memory.embeddings.provider,
    model: config.memory.embeddings.model,
  });

  const memory = config.memory.backend === 'qdrant' && config.memory.qdrant
    ? createQdrantStore({
        url: config.memory.qdrant.url,
        collection: config.memory.qdrant.collection ?? 'claude-support',
        embeddings,
      })
    : createInMemoryStore({ embeddings });

  // Context
  const context = createClaudeContext({ maxTokens: config.context.maxTokens });

  context.addSource(new LocalDocumentSource({
    paths: config.context.paths,
    patterns: config.context.patterns,
    priority: 1,
  }));

  if (config.context.refToolsApiKey) {
    context.addSource(new RefToolsSource({
      apiKey: config.context.refToolsApiKey,
      priority: 2,
    }));
  }

  context.addSource(new MemorySource({
    priority: 3,
    retrieve: async (query, options) => {
      const entries = await memory.retrieve(query, options);
      return entries.map(e => ({
        id: e.id,
        content: e.content,
        metadata: e.metadata,
        score: 0.5, // Default score
      }));
    },
  }));

  // Search
  const searchEngine = createSearchEngine({
    embeddingProvider: {
      embed: async (text) => embeddings.embed(text),
      embedBatch: async (texts) => embeddings.embedBatch(texts),
    },
    semanticWeight: 0.5,
  });

  const codeSearch = createCodeSearchEngine({
    embeddingProvider: {
      embed: async (text) => embeddings.embed(text),
      embedBatch: async (texts) => embeddings.embedBatch(texts),
    },
  });

  // Refactor
  const analyzer = createAnalyzer();
  const refactor = createRefactor(analyzer);

  // Multiplexer (optional)
  let multiplexer: ReturnType<typeof createMultiplexer> | undefined;
  if (config.multiplexer) {
    multiplexer = createMultiplexer({
      primary: config.multiplexer.primary.map(m => ({
        provider: m.provider,
        model: m.model,
        weight: m.weight,
        apiKey: m.apiKey,
      })),
      fallback: config.multiplexer.fallback?.map(m => ({
        provider: m.provider,
        model: m.model,
        weight: m.weight,
        apiKey: m.apiKey,
      })),
    });
  }

  // ============================================================================
  // Build MCP Server
  // ============================================================================

  const server = new MCPServerBuilder({
    name: 'claude-support',
    version: '0.1.0',
  });

  // ========== Memory Tools ==========

  server.addTool({
    name: 'memory_store',
    description: 'Store content in semantic memory with optional tags',
    inputSchema: z.object({
      content: z.string().describe('The content to store'),
      tags: z.array(z.string()).optional().describe('Tags for categorization'),
      metadata: z.record(z.unknown()).optional().describe('Additional metadata'),
    }),
    handler: async (args) => {
      const id = await memory.store(args.content, { tags: args.tags, ...args.metadata });
      return { id, success: true };
    },
  });

  server.addTool({
    name: 'memory_retrieve',
    description: 'Retrieve relevant memories using semantic search',
    inputSchema: z.object({
      query: z.string().describe('The search query'),
      limit: z.number().optional().default(5).describe('Maximum results'),
      tags: z.array(z.string()).optional().describe('Filter by tags'),
    }),
    handler: async (args) => {
      const entries = await memory.retrieve(args.query, { limit: args.limit, tags: args.tags });
      return { entries };
    },
  });

  server.addTool({
    name: 'memory_recall',
    description: 'Recall memories from a specific time period',
    inputSchema: z.object({
      timeQuery: z.string().describe('Natural language time query (e.g., "yesterday", "last week")'),
      limit: z.number().optional().default(10).describe('Maximum results'),
    }),
    handler: async (args) => {
      const entries = await memory.recall(args.timeQuery, { limit: args.limit });
      return { entries };
    },
  });

  server.addTool({
    name: 'memory_delete',
    description: 'Delete a memory by ID or by tags',
    inputSchema: z.object({
      id: z.string().optional().describe('Memory ID to delete'),
      tags: z.array(z.string()).optional().describe('Delete all with these tags'),
    }),
    handler: async (args) => {
      if (args.id) {
        await memory.delete(args.id);
        return { deleted: 1 };
      }
      if (args.tags) {
        const count = await memory.deleteByTags(args.tags);
        return { deleted: count };
      }
      return { error: 'Provide id or tags' };
    },
  });

  // ========== Context Tools ==========

  server.addTool({
    name: 'context_search',
    description: 'Search documentation and context sources',
    inputSchema: z.object({
      query: z.string().describe('The search query'),
      limit: z.number().optional().default(10).describe('Maximum results'),
    }),
    handler: async (args) => {
      const chunks = await context.search(args.query, args.limit);
      return { chunks };
    },
  });

  server.addTool({
    name: 'context_read',
    description: 'Read content from a specific source URL or file path',
    inputSchema: z.object({
      url: z.string().describe('The source URL or file path'),
    }),
    handler: async (args) => {
      const content = await context.read(args.url);
      return { content };
    },
  });

  server.addTool({
    name: 'context_assemble',
    description: 'Assemble optimal context for a query within token limits',
    inputSchema: z.object({
      query: z.string().describe('The query to get context for'),
      tokenLimit: z.number().optional().describe('Maximum tokens'),
    }),
    handler: async (args) => {
      const assembled = await context.assemble(args.query, args.tokenLimit);
      return assembled;
    },
  });

  // ========== Search Tools ==========

  server.addTool({
    name: 'search_semantic',
    description: 'Semantic similarity search across indexed documents',
    inputSchema: z.object({
      query: z.string().describe('The search query'),
      limit: z.number().optional().default(10).describe('Maximum results'),
      types: z.array(z.string()).optional().describe('Filter by document types'),
    }),
    handler: async (args) => {
      const hits = await searchEngine.search(args.query, {
        limit: args.limit,
        types: args.types,
        semanticWeight: 1.0, // Pure semantic search
      });
      return { hits };
    },
  });

  server.addTool({
    name: 'search_code',
    description: 'Search code for symbols, functions, classes',
    inputSchema: z.object({
      query: z.string().describe('Symbol or code to search for'),
      limit: z.number().optional().default(10).describe('Maximum results'),
      languages: z.array(z.string()).optional().describe('Filter by languages'),
    }),
    handler: async (args) => {
      const hits = codeSearch.searchSymbols(args.query, {
        limit: args.limit,
        languages: args.languages,
      });
      return { hits };
    },
  });

  server.addTool({
    name: 'search_hybrid',
    description: 'Hybrid search combining semantic and text matching',
    inputSchema: z.object({
      query: z.string().describe('The search query'),
      limit: z.number().optional().default(10).describe('Maximum results'),
      semanticWeight: z.number().optional().default(0.5).describe('Weight for semantic vs text (0-1)'),
    }),
    handler: async (args) => {
      const hits = await searchEngine.search(args.query, {
        limit: args.limit,
        semanticWeight: args.semanticWeight,
      });
      return { hits };
    },
  });

  // ========== Refactor Tools ==========

  server.addTool({
    name: 'code_analyze',
    description: 'Analyze source code and extract structure',
    inputSchema: z.object({
      source: z.string().describe('The source code to analyze'),
      language: z.enum(['typescript', 'javascript', 'python', 'go', 'rust', 'csharp'])
        .describe('Programming language'),
    }),
    handler: async (args) => {
      const result = await analyzer.parse(args.source, args.language);
      return result;
    },
  });

  server.addTool({
    name: 'code_symbols',
    description: 'Extract all symbols (functions, classes, etc.) from code',
    inputSchema: z.object({
      filePath: z.string().describe('Path to the file to analyze'),
    }),
    handler: async (args) => {
      const result = await analyzer.parseFile(args.filePath);
      return { symbols: result.symbols, imports: result.imports, exports: result.exports };
    },
  });

  server.addTool({
    name: 'code_references',
    description: 'Find all references to a symbol in code',
    inputSchema: z.object({
      source: z.string().describe('The source code'),
      language: z.enum(['typescript', 'javascript', 'python', 'go', 'rust', 'csharp'])
        .describe('Programming language'),
      symbol: z.string().describe('The symbol to find references for'),
    }),
    handler: async (args) => {
      const references = await analyzer.findReferences(args.source, args.language, args.symbol);
      return { references };
    },
  });

  server.addTool({
    name: 'code_rename',
    description: 'Rename a symbol across code',
    inputSchema: z.object({
      source: z.string().describe('The source code'),
      language: z.enum(['typescript', 'javascript', 'python', 'go', 'rust', 'csharp'])
        .describe('Programming language'),
      oldName: z.string().describe('Current symbol name'),
      newName: z.string().describe('New symbol name'),
    }),
    handler: async (args) => {
      const result = await refactor.renameSymbol(args.source, args.language, args.oldName, args.newName);
      return result;
    },
  });

  // ========== Assistant Tools ==========

  server.addTool({
    name: 'assistant_run',
    description: 'Run a simple assistant task with the configured LLM',
    inputSchema: z.object({
      prompt: z.string().describe('The task or question for the assistant'),
      systemPrompt: z.string().optional().describe('Custom system prompt'),
      useMemory: z.boolean().optional().default(true).describe('Whether to use memory'),
      useContext: z.boolean().optional().default(true).describe('Whether to use context'),
    }),
    handler: async (args) => {
      if (!multiplexer) {
        return { error: 'No LLM multiplexer configured' };
      }

      const assistant = createAssistant({
        name: 'task-assistant',
        systemPrompt: args.systemPrompt || 'You are a helpful assistant.',
        memory: args.useMemory ? memory : undefined,
        context: args.useContext ? context : undefined,
        llm: multiplexer,
      });

      // Add built-in tools
      if (args.useMemory) {
        assistant.addTool(createMemoryTool(memory));
      }
      if (args.useContext) {
        assistant.addTool(createContextTool(context));
      }

      const result = await assistant.runToCompletion(args.prompt, {
        contextTokens: 50000,
      });

      return { response: result };
    },
  });

  // ========== Utility Tools ==========

  server.addTool({
    name: 'stats',
    description: 'Get statistics about the claude-support server',
    inputSchema: z.object({}),
    handler: async () => {
      const searchStats = searchEngine.getStats();
      const contextSources = context.getSources();
      const multiplexerStats = multiplexer?.getStats();

      return {
        search: searchStats,
        context: { sources: contextSources },
        multiplexer: multiplexerStats,
      };
    },
  });

  // ============================================================================
  // Start Server
  // ============================================================================

  const transport = process.argv.includes('--stdio') ? 'stdio' : 'stdio'; // Default to stdio for MCP
  await server.build().start();

  logger.info(`claude-support MCP server started (${transport})`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
