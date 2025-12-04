# claude-support

A unified Node/TypeScript monorepo providing AI assistant building, memory, search, MCP integration, and context management for Claude.

## Architecture

```
claude-support/
├── packages/
│   ├── core/           # Shared types, utilities, configuration
│   ├── memory/         # Semantic memory (Qdrant, FalkorDB, Graphiti)
│   ├── search/         # Hybrid search (semantic + full-text)
│   ├── context/        # Just-in-time documentation (docuserv + ref-tools)
│   ├── multiplexer/    # Multi-provider LLM routing with failover
│   ├── mcp-server/     # MCP server builder infrastructure
│   ├── assistants/     # IACT-pattern assistant framework
│   └── refactor/       # Code intelligence (tree-sitter)
├── apps/
│   └── mcp-claude-support/  # Unified MCP server
├── examples/           # Usage examples
└── claude-support.config.yaml  # Configuration
```

## Quick Start

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run the MCP server
pnpm --filter @claude-support/mcp-server start:stdio
```

## Package Overview

### @claude-support/core

Shared types, configuration, and utilities.

```typescript
import { loadConfig, createLogger, EventEmitter } from '@claude-support/core';
import type { MemoryEntry, SearchResult, ContextSource } from '@claude-support/core';

const config = await loadConfig('claude-support.config.yaml');
const logger = createLogger('my-module');
```

### @claude-support/memory

Semantic memory with vector storage and knowledge graphs.

```typescript
import { createQdrantStore, createInMemoryStore, createEmbeddingProvider } from '@claude-support/memory';
import { FalkorDBGraphStore, GraphitiClient } from '@claude-support/memory';

// Vector memory
const embeddings = createEmbeddingProvider({ provider: 'openai' });
const memory = createQdrantStore({ url: 'http://localhost:6333', embeddings });

await memory.store('Important fact about X', { tags: ['facts'] });
const results = await memory.retrieve('What do I know about X?');
const recent = await memory.recall('yesterday');

// Graph memory (FalkorDB)
const graph = new FalkorDBGraphStore({ url: 'redis://localhost:6379' });
await graph.createMemoryNode(entry);
await graph.createRelationship(node1, node2, 'RELATES_TO');
const related = await graph.findRelated(nodeId);

// Graphiti MCP integration
const graphiti = new GraphitiClient({ url: 'http://localhost:8000' });
await graphiti.addKnowledge('Claude learned about embeddings');
```

### @claude-support/context

Just-in-time documentation assembly.

```typescript
import { createClaudeContext, LocalDocumentSource, RefToolsSource } from '@claude-support/context';

const context = createClaudeContext({ maxTokens: 100000 });

// Add local CLAUDE.md and README files
context.addSource(new LocalDocumentSource({
  paths: ['/Users/claude', '/Volumes/T7/CODE'],
  patterns: ['**/CLAUDE.md', '**/README.md', '**/docs/**/*.md'],
  priority: 1,
}));

// Add ref.tools API for external documentation
context.addSource(new RefToolsSource({
  apiKey: process.env.REF_API_KEY,
  priority: 2,
}));

// Search and assemble context
const chunks = await context.search('How to use embeddings?');
const assembled = await context.assemble('embeddings tutorial', 50000);
const optimal = await context.getOptimal('vector database setup');
```

### @claude-support/multiplexer

Multi-provider LLM routing with automatic failover.

```typescript
import { createMultiplexer, Multiplexer } from '@claude-support/multiplexer';

const mux = createMultiplexer({
  primary: [
    { provider: 'anthropic', model: 'claude-sonnet-4-20250514', weight: 5 },
    { provider: 'openai', model: 'gpt-4.1', weight: 3 },
  ],
  fallback: [
    { provider: 'ollama', model: 'llama3', weight: 1 },
  ],
  retryDelay: 1000,
  maxRetries: 3,
});

// OpenAI-compatible interface
const response = await mux.chat.completions.create({
  messages: [{ role: 'user', content: 'Hello!' }],
});

// Streaming
for await (const chunk of mux.createCompletionStream({ messages })) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}

console.log(mux.getStats()); // Per-model usage statistics
```

### @claude-support/search

Hybrid semantic and full-text search.

```typescript
import { createSearchEngine, createCodeSearchEngine } from '@claude-support/search';

const search = createSearchEngine({
  embeddingProvider: embeddings,
  semanticWeight: 0.6, // 60% semantic, 40% text
});

// Index documents
await search.index({ id: 'doc1', content: 'TypeScript guide', title: 'TS Guide' });
await search.indexBatch(documents);

// Hybrid search
const results = await search.search('async functions', {
  limit: 10,
  minScore: 0.3,
  types: ['guide', 'tutorial'],
});

// Code-specific search
const codeSearch = createCodeSearchEngine({ embeddingProvider: embeddings });
await codeSearch.indexCode({ id: 'f1', content: code, language: 'typescript', symbols: ['fetchData'] });
const symbols = codeSearch.searchSymbols('fetchData', { languages: ['typescript'] });
```

### @claude-support/refactor

Code intelligence using tree-sitter.

```typescript
import { createAnalyzer, createRefactor } from '@claude-support/refactor';

const analyzer = createAnalyzer();

// Parse and extract symbols
const result = await analyzer.parse(sourceCode, 'typescript');
console.log(result.symbols);  // Functions, classes, interfaces
console.log(result.imports);  // Import statements
console.log(result.exports);  // Exported symbols

// Parse from file
const fileResult = await analyzer.parseFile('/path/to/file.ts');

// Find references
const refs = await analyzer.findReferences(sourceCode, 'typescript', 'myFunction');

// Rename symbol
const refactor = createRefactor(analyzer);
const { source, edits } = await refactor.renameSymbol(sourceCode, 'typescript', 'old', 'new');

// Extract function
const extracted = refactor.extractFunction(sourceCode, range, 'newFunctionName', 'typescript');
```

Supported languages: TypeScript, JavaScript, Python, Go, Rust, C#

### @claude-support/assistants

IACT-pattern assistant framework.

```typescript
import { createAssistant, createAgentTree, createMemoryTool, createContextTool } from '@claude-support/assistants';

const assistant = createAssistant({
  name: 'code-helper',
  systemPrompt: 'You are an expert TypeScript developer.',
  memory,
  context,
  llm: multiplexer,
  maxTurns: 10,
});

// Add custom tools
assistant.addTool({
  name: 'run_tests',
  description: 'Run the test suite',
  parameters: { path: { type: 'string', description: 'Test path' } },
  handler: async (args) => {
    // Execute tests...
    return { success: true, data: { passed: 42, failed: 0 } };
  },
});

// Add built-in tools
assistant.addTool(createMemoryTool(memory));
assistant.addTool(createContextTool(context));

// Run with events
for await (const event of assistant.run('Fix the type errors in src/')) {
  switch (event.type) {
    case 'thinking': console.log('Thinking...'); break;
    case 'tool_call': console.log('Calling:', event.data.name); break;
    case 'response': console.log('Response:', event.data.content); break;
  }
}

// Or run to completion
const result = await assistant.runToCompletion('Explain this code');

// IACT: Multi-agent tree
const tree = createAgentTree();
const rootId = tree.createRoot(mainAssistant);
const childId = tree.spawn(rootId, specialistAssistant);
await tree.runAgent(childId, 'Analyze the database schema');
```

### @claude-support/mcp-server

MCP server builder infrastructure.

```typescript
import { MCPServerBuilder } from '@claude-support/mcp-server';
import { z } from 'zod';

const server = new MCPServerBuilder({ name: 'my-server', version: '1.0.0' });

server.addTool({
  name: 'my_tool',
  description: 'Does something useful',
  inputSchema: z.object({
    query: z.string().describe('The query'),
    limit: z.number().optional().default(10),
  }),
  handler: async (args) => {
    return { result: 'Done!' };
  },
});

server.addResource({
  name: 'config',
  scheme: 'config://',
  description: 'Access configuration',
  handler: async (uri) => ({ contents: [{ uri, text: JSON.stringify(config) }] }),
});

await server.build().start();
```

## MCP Server Tools

The unified MCP server exposes these tools:

### Memory
- `memory_store` - Store content with tags
- `memory_retrieve` - Semantic search
- `memory_recall` - Time-based queries ("yesterday", "last week")
- `memory_delete` - Delete by ID or tags

### Context
- `context_search` - Search documentation
- `context_read` - Read from URL/path
- `context_assemble` - Optimal context for query

### Search
- `search_semantic` - Pure vector search
- `search_code` - Symbol/code search
- `search_hybrid` - Combined semantic + text

### Refactor
- `code_analyze` - Parse and extract structure
- `code_symbols` - Extract symbols from file
- `code_references` - Find all references
- `code_rename` - Rename symbol

### Assistant
- `assistant_run` - Run task with LLM

## Configuration

Create `claude-support.config.yaml`:

```yaml
memory:
  backend: qdrant  # qdrant | memory
  qdrant:
    url: http://localhost:6333
    collection: claude-support
  embeddings:
    provider: openai
    model: text-embedding-3-small

context:
  paths:
    - /Users/claude
    - /Volumes/T7/CODE
  patterns:
    - "**/CLAUDE.md"
    - "**/README.md"
    - "**/docs/**/*.md"
  refToolsApiKey: ${REF_API_KEY}
  maxTokens: 100000

search:
  codePaths:
    - /Users/claude/PROJECTS

multiplexer:
  primary:
    - provider: anthropic
      model: claude-sonnet-4-20250514
      weight: 5
    - provider: openai
      model: gpt-4.1
      weight: 3
  fallback:
    - provider: ollama
      model: llama3
      weight: 1
```

## Claude Desktop Integration

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "claude-support": {
      "command": "node",
      "args": ["/Users/claude/claude-support/apps/mcp-claude-support/dist/index.js", "--stdio"]
    }
  }
}
```

## Development

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Watch mode for development
pnpm dev

# Run tests
pnpm test

# Type check
pnpm typecheck

# Clean build artifacts
pnpm clean
```

## Dependencies

- **Vector Databases**: Qdrant (primary), ChromaDB (adapter available)
- **Graph Databases**: FalkorDB, Neo4j (via Graphiti)
- **Embeddings**: OpenAI, Ollama
- **LLM Providers**: Anthropic, OpenAI, Google, Ollama, Fireworks, Groq
- **Code Parsing**: tree-sitter (TypeScript, JavaScript, Python, Go, Rust, C#)
- **Search**: MiniSearch (full-text), Qdrant (vector)

## Source Projects

This consolidates patterns and code from:

- `claude-model-multiplexer/` - Multi-provider routing
- `mcp-memory-service/` - Semantic memory
- `docuserv-mcp/` - CLAUDE.md indexing
- `ref-tools-mcp/` - Just-in-time docs
- `claude-refactor-mcp/` - Code refactoring
- `KATE-AIlice/` - IACT agent pattern
- `claude-dex-code-context-mcp/` - Code context
- Graphiti/FalkorDB - Knowledge graphs

## License

MIT
