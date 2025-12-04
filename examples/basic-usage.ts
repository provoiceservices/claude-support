/**
 * Basic usage example for claude-support
 *
 * Run with: npx tsx examples/basic-usage.ts
 */

import { createInMemoryStore, createEmbeddingProvider } from '@claude-support/memory';
import { createClaudeContext, LocalDocumentSource } from '@claude-support/context';
import { createSearchEngine } from '@claude-support/search';
import { createAnalyzer } from '@claude-support/refactor';

async function main() {
  console.log('=== claude-support Basic Usage ===\n');

  // ============================================================================
  // 1. Memory Store
  // ============================================================================
  console.log('1. Setting up memory store...');

  const embeddings = createEmbeddingProvider({
    provider: 'openai', // Requires OPENAI_API_KEY
  });

  const memory = createInMemoryStore({ embeddings });

  // Store some memories
  await memory.store('TypeScript is a typed superset of JavaScript', { tags: ['typescript', 'programming'] });
  await memory.store('Qdrant is a vector similarity search engine', { tags: ['qdrant', 'database'] });
  await memory.store('MCP enables Claude to use external tools', { tags: ['mcp', 'claude'] });

  console.log('Stored 3 memories\n');

  // Retrieve relevant memories
  const results = await memory.retrieve('What is TypeScript?', { limit: 2 });
  console.log('Retrieved memories for "What is TypeScript?":');
  for (const entry of results) {
    console.log(`  - ${entry.content.slice(0, 60)}...`);
  }
  console.log();

  // ============================================================================
  // 2. Context Assembly
  // ============================================================================
  console.log('2. Setting up context assembly...');

  const context = createClaudeContext({ maxTokens: 50000 });

  context.addSource(new LocalDocumentSource({
    paths: [process.cwd()],
    patterns: ['**/*.md'],
    priority: 1,
  }));

  const chunks = await context.search('claude-support architecture', 5);
  console.log(`Found ${chunks.length} relevant documentation chunks\n`);

  // ============================================================================
  // 3. Search Engine
  // ============================================================================
  console.log('3. Setting up hybrid search...');

  const search = createSearchEngine({
    embeddingProvider: {
      embed: async (text) => embeddings.embed(text),
      embedBatch: async (texts) => embeddings.embedBatch(texts),
    },
    semanticWeight: 0.6,
  });

  // Index some documents
  await search.indexBatch([
    { id: 'doc1', content: 'Getting started with TypeScript', title: 'TypeScript Guide', type: 'guide' },
    { id: 'doc2', content: 'Advanced TypeScript patterns and best practices', title: 'TS Patterns', type: 'guide' },
    { id: 'doc3', content: 'Python machine learning tutorial', title: 'ML Tutorial', type: 'tutorial' },
  ]);

  const hits = await search.search('TypeScript best practices', { limit: 2 });
  console.log('Search results for "TypeScript best practices":');
  for (const hit of hits) {
    console.log(`  - ${hit.document.title} (score: ${hit.score.toFixed(2)})`);
  }
  console.log();

  // ============================================================================
  // 4. Code Analysis
  // ============================================================================
  console.log('4. Code analysis with tree-sitter...');

  const analyzer = createAnalyzer();

  const code = `
    interface User {
      id: string;
      name: string;
    }

    function getUser(id: string): User {
      return { id, name: 'Alice' };
    }

    export class UserService {
      private users: User[] = [];

      addUser(user: User): void {
        this.users.push(user);
      }

      findUser(id: string): User | undefined {
        return this.users.find(u => u.id === id);
      }
    }
  `;

  const parsed = await analyzer.parse(code.trim(), 'typescript');
  console.log('Parsed symbols:');
  for (const symbol of parsed.symbols) {
    console.log(`  - ${symbol.kind}: ${symbol.name}`);
  }
  console.log(`Exports: ${parsed.exports.join(', ') || 'none'}`);
  console.log();

  // ============================================================================
  // Summary
  // ============================================================================
  console.log('=== Summary ===');
  console.log('Memory entries:', (await memory.search({ limit: 100 })).entries.length);
  console.log('Search index:', search.getStats());
  console.log('Context sources:', context.getSources().length);
  console.log('\nDone!');
}

main().catch(console.error);
