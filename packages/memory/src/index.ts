/**
 * @claude-support/memory
 *
 * Unified memory layer with semantic search and vector storage.
 */

import {
  type MemoryStore,
  type MemoryConfig,
  type EmbeddingConfig,
  getConfigSection,
  createLogger,
} from '@claude-support/core';
import { QdrantMemoryStore } from './qdrant.js';
import { createEmbeddingProvider, OpenAIEmbeddingProvider, OllamaEmbeddingProvider } from './embeddings.js';

const logger = createLogger('memory');

// Re-export types
export type {
  MemoryStore,
  MemoryEntry,
  MemoryStoreOptions,
  MemoryRetrieveOptions,
  MemorySearchResult,
  MemoryStats,
  EmbeddingProvider,
  EmbeddingConfig,
} from '@claude-support/core';

// Re-export implementations
export { QdrantMemoryStore } from './qdrant.js';
export { createEmbeddingProvider, OpenAIEmbeddingProvider, OllamaEmbeddingProvider } from './embeddings.js';

// Graph memory (FalkorDB/Graphiti)
export {
  FalkorDBGraphStore,
  GraphitiClient,
  createGraphStore,
  createGraphitiClient,
  type GraphNode,
  type GraphEdge,
  type GraphQuery,
  type GraphResult,
  type GraphStoreConfig,
  type GraphitiConfig,
} from './graph.js';

// ============================================================================
// In-Memory Store (for testing and development)
// ============================================================================

import {
  type MemoryEntry,
  type MemoryStoreOptions,
  type MemoryRetrieveOptions,
  type MemorySearchResult,
  type MemoryStats,
  type EmbeddingProvider,
  hash,
  shortHash,
  cosineSimilarity,
  parseTimeExpression,
} from '@claude-support/core';

export class InMemoryStore implements MemoryStore {
  private entries: Map<string, MemoryEntry & { embedding: number[] }> = new Map();
  private embeddingProvider: EmbeddingProvider;

  constructor(embeddingProvider: EmbeddingProvider) {
    this.embeddingProvider = embeddingProvider;
  }

  async store(content: string, options: MemoryStoreOptions = {}): Promise<string> {
    const contentHash = hash(content);
    const id = shortHash(contentHash + Date.now().toString());
    const embedding = await this.embeddingProvider.embed(content);

    const entry: MemoryEntry & { embedding: number[] } = {
      id,
      content,
      embedding,
      metadata: options.metadata || {},
      tags: options.tags || [],
      timestamp: new Date(),
      hash: contentHash,
    };

    this.entries.set(id, entry);
    return id;
  }

  async retrieve(query: string, options: MemoryRetrieveOptions = {}): Promise<MemorySearchResult> {
    const { limit = 10, threshold = 0.7, tags, timeRange, includeEmbeddings = false } = options;

    const queryEmbedding = await this.embeddingProvider.embed(query);

    let candidates = Array.from(this.entries.values());

    // Filter by tags
    if (tags && tags.length > 0) {
      candidates = candidates.filter((entry) => tags.some((tag) => entry.tags.includes(tag)));
    }

    // Filter by time range
    if (timeRange) {
      candidates = candidates.filter((entry) => {
        if (timeRange.start && entry.timestamp < timeRange.start) return false;
        if (timeRange.end && entry.timestamp > timeRange.end) return false;
        return true;
      });
    }

    // Calculate similarity scores
    const scored = candidates
      .map((entry) => ({
        entry,
        score: cosineSimilarity(queryEmbedding, entry.embedding),
      }))
      .filter((item) => item.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const entries = scored.map((item) => ({
      ...item.entry,
      embedding: includeEmbeddings ? item.entry.embedding : undefined,
    }));

    return {
      entries,
      scores: scored.map((item) => item.score),
      total: entries.length,
    };
  }

  async recall(timeExpression: string, options: MemoryRetrieveOptions = {}): Promise<MemorySearchResult> {
    const { start, end } = parseTimeExpression(timeExpression);
    const { limit = 10, tags, includeEmbeddings = false } = options;

    let candidates = Array.from(this.entries.values());

    // Filter by tags
    if (tags && tags.length > 0) {
      candidates = candidates.filter((entry) => tags.some((tag) => entry.tags.includes(tag)));
    }

    // Filter by time range
    candidates = candidates.filter((entry) => {
      if (start && entry.timestamp < start) return false;
      if (end && entry.timestamp > end) return false;
      return true;
    });

    // Sort by timestamp descending
    candidates.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    candidates = candidates.slice(0, limit);

    const entries = candidates.map((entry) => ({
      ...entry,
      embedding: includeEmbeddings ? entry.embedding : undefined,
    }));

    return {
      entries,
      scores: entries.map(() => 1.0),
      total: entries.length,
    };
  }

  async search(options: { query?: string; tags?: string[]; limit?: number }): Promise<MemorySearchResult> {
    const { query, tags, limit = 10 } = options;

    if (query) {
      return this.retrieve(query, { tags, limit });
    }

    // Tag-only or list all
    let candidates = Array.from(this.entries.values());

    if (tags && tags.length > 0) {
      candidates = candidates.filter((entry) => tags.some((tag) => entry.tags.includes(tag)));
    }

    candidates = candidates.slice(0, limit);

    return {
      entries: candidates,
      scores: candidates.map(() => 1.0),
      total: candidates.length,
    };
  }

  async delete(id: string): Promise<void> {
    this.entries.delete(id);
  }

  async deleteByTags(tags: string[]): Promise<number> {
    let deleted = 0;

    for (const [id, entry] of this.entries) {
      if (tags.some((tag) => entry.tags.includes(tag))) {
        this.entries.delete(id);
        deleted++;
      }
    }

    return deleted;
  }

  async getStats(): Promise<MemoryStats> {
    const entries = Array.from(this.entries.values());
    const tagCounts: Record<string, number> = {};

    let oldestEntry: Date | undefined;
    let newestEntry: Date | undefined;

    for (const entry of entries) {
      for (const tag of entry.tags) {
        tagCounts[tag] = (tagCounts[tag] || 0) + 1;
      }

      if (!oldestEntry || entry.timestamp < oldestEntry) {
        oldestEntry = entry.timestamp;
      }
      if (!newestEntry || entry.timestamp > newestEntry) {
        newestEntry = entry.timestamp;
      }
    }

    return {
      totalEntries: this.entries.size,
      totalSize: JSON.stringify([...this.entries.values()]).length,
      tagCounts,
      oldestEntry,
      newestEntry,
    };
  }

  clear(): void {
    this.entries.clear();
  }
}

// ============================================================================
// Factory
// ============================================================================

let defaultStore: MemoryStore | null = null;

/**
 * Create a memory store based on configuration
 */
export function createMemoryStore(config?: Partial<MemoryConfig>): MemoryStore {
  const memoryConfig = { ...getConfigSection('memory'), ...config };

  const embeddingConfig: EmbeddingConfig = {
    provider: memoryConfig.embeddings?.provider || 'openai',
    model: memoryConfig.embeddings?.model || 'text-embedding-3-small',
    dimensions: memoryConfig.embeddings?.dimensions,
  };

  const embeddingProvider = createEmbeddingProvider(embeddingConfig);

  switch (memoryConfig.backend) {
    case 'qdrant':
      logger.info('Creating Qdrant memory store');
      return new QdrantMemoryStore({
        url: memoryConfig.qdrant?.url || 'http://localhost:6333',
        apiKey: memoryConfig.qdrant?.apiKey,
        collection: memoryConfig.qdrant?.collection || 'claude-support-memory',
        embeddingProvider,
      });

    case 'memory':
      logger.info('Creating in-memory store');
      return new InMemoryStore(embeddingProvider);

    default:
      logger.warn(`Unknown backend: ${memoryConfig.backend}, falling back to in-memory`);
      return new InMemoryStore(embeddingProvider);
  }
}

/**
 * Get the default memory store (singleton)
 */
export function getMemoryStore(): MemoryStore {
  if (!defaultStore) {
    defaultStore = createMemoryStore();
  }
  return defaultStore;
}

/**
 * Reset the default memory store
 */
export function resetMemoryStore(): void {
  defaultStore = null;
}
