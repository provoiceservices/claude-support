/**
 * Qdrant adapter for memory storage
 */

import { QdrantClient } from '@qdrant/js-client-rest';
import {
  type MemoryStore,
  type MemoryEntry,
  type MemoryStoreOptions,
  type MemoryRetrieveOptions,
  type MemorySearchResult,
  type MemoryStats,
  type EmbeddingProvider,
  hash,
  shortHash,
  createLogger,
  parseTimeExpression,
} from '@claude-support/core';

const logger = createLogger('memory:qdrant');

interface QdrantMemoryConfig {
  url: string;
  apiKey?: string;
  collection: string;
  embeddingProvider: EmbeddingProvider;
}

interface QdrantPayload {
  content: string;
  metadata: Record<string, unknown>;
  tags: string[];
  timestamp: string;
  hash: string;
  [key: string]: unknown;
}

export class QdrantMemoryStore implements MemoryStore {
  private client: QdrantClient;
  private collection: string;
  private embeddingProvider: EmbeddingProvider;
  private initialized = false;

  constructor(config: QdrantMemoryConfig) {
    this.client = new QdrantClient({
      url: config.url,
      apiKey: config.apiKey,
    });
    this.collection = config.collection;
    this.embeddingProvider = config.embeddingProvider;
  }

  private async ensureCollection(): Promise<void> {
    if (this.initialized) return;

    try {
      const collections = await this.client.getCollections();
      const exists = collections.collections.some((c) => c.name === this.collection);

      if (!exists) {
        logger.info(`Creating collection: ${this.collection}`);
        await this.client.createCollection(this.collection, {
          vectors: {
            size: this.embeddingProvider.dimensions,
            distance: 'Cosine',
          },
        });

        // Create payload indexes for efficient filtering
        await this.client.createPayloadIndex(this.collection, {
          field_name: 'tags',
          field_schema: 'keyword',
        });
        await this.client.createPayloadIndex(this.collection, {
          field_name: 'timestamp',
          field_schema: 'datetime',
        });
        await this.client.createPayloadIndex(this.collection, {
          field_name: 'hash',
          field_schema: 'keyword',
        });
      }

      this.initialized = true;
    } catch (error) {
      logger.error('Failed to initialize Qdrant collection', error);
      throw error;
    }
  }

  async store(content: string, options: MemoryStoreOptions = {}): Promise<string> {
    await this.ensureCollection();

    const contentHash = hash(content);
    const id = shortHash(contentHash + Date.now().toString());

    // Generate embedding
    const embedding = await this.embeddingProvider.embed(content);

    const payload: QdrantPayload = {
      content,
      metadata: options.metadata || {},
      tags: options.tags || [],
      timestamp: new Date().toISOString(),
      hash: contentHash,
    };

    await this.client.upsert(this.collection, {
      wait: true,
      points: [
        {
          id,
          vector: embedding,
          payload,
        },
      ],
    });

    logger.debug(`Stored memory: ${id}`);
    return id;
  }

  async retrieve(query: string, options: MemoryRetrieveOptions = {}): Promise<MemorySearchResult> {
    await this.ensureCollection();

    const { limit = 10, threshold = 0.7, tags, timeRange, includeEmbeddings = false } = options;

    // Generate query embedding
    const queryEmbedding = await this.embeddingProvider.embed(query);

    // Build filter
    const filter: Record<string, unknown> = { must: [] };
    const mustClauses = filter.must as unknown[];

    if (tags && tags.length > 0) {
      mustClauses.push({
        key: 'tags',
        match: { any: tags },
      });
    }

    if (timeRange) {
      if (timeRange.start) {
        mustClauses.push({
          key: 'timestamp',
          range: { gte: timeRange.start.toISOString() },
        });
      }
      if (timeRange.end) {
        mustClauses.push({
          key: 'timestamp',
          range: { lte: timeRange.end.toISOString() },
        });
      }
    }

    const searchResult = await this.client.search(this.collection, {
      vector: queryEmbedding,
      limit,
      score_threshold: threshold,
      filter: mustClauses.length > 0 ? filter : undefined,
      with_payload: true,
      with_vector: includeEmbeddings,
    });

    const entries: MemoryEntry[] = searchResult.map((result) => {
      const payload = result.payload as QdrantPayload;
      return {
        id: result.id as string,
        content: payload.content,
        embedding: includeEmbeddings ? (result.vector as number[]) : undefined,
        metadata: payload.metadata,
        tags: payload.tags,
        timestamp: new Date(payload.timestamp),
        hash: payload.hash,
      };
    });

    const scores = searchResult.map((r) => r.score);

    return {
      entries,
      scores,
      total: entries.length,
    };
  }

  async recall(timeExpression: string, options: MemoryRetrieveOptions = {}): Promise<MemorySearchResult> {
    const { start, end } = parseTimeExpression(timeExpression);
    return this.retrieve('', {
      ...options,
      timeRange: { start, end },
    });
  }

  async delete(id: string): Promise<void> {
    await this.ensureCollection();
    await this.client.delete(this.collection, {
      wait: true,
      points: [id],
    });
    logger.debug(`Deleted memory: ${id}`);
  }

  async deleteByTags(tags: string[]): Promise<number> {
    await this.ensureCollection();

    const result = await this.client.delete(this.collection, {
      wait: true,
      filter: {
        must: [
          {
            key: 'tags',
            match: { any: tags },
          },
        ],
      },
    });

    const deletedCount = typeof result === 'object' && 'status' in result ? 1 : 0;
    logger.debug(`Deleted ${deletedCount} memories with tags: ${tags.join(', ')}`);
    return deletedCount;
  }

  async search(options: { query?: string; tags?: string[]; limit?: number; offset?: number }): Promise<MemorySearchResult> {
    const { query, tags, limit = 10 } = options;

    if (query) {
      return this.retrieve(query, { tags, limit });
    }

    // Tag-only search without semantic matching
    await this.ensureCollection();

    const filter = tags && tags.length > 0
      ? { must: [{ key: 'tags', match: { any: tags } }] }
      : undefined;

    const scrollResult = await this.client.scroll(this.collection, {
      limit,
      filter,
      with_payload: true,
    });

    const entries: MemoryEntry[] = scrollResult.points.map((point) => {
      const payload = point.payload as QdrantPayload;
      return {
        id: point.id as string,
        content: payload.content,
        metadata: payload.metadata,
        tags: payload.tags,
        timestamp: new Date(payload.timestamp),
        hash: payload.hash,
      };
    });

    return {
      entries,
      scores: entries.map(() => 1.0),
      total: entries.length,
    };
  }

  async getStats(): Promise<MemoryStats> {
    await this.ensureCollection();

    const collectionInfo = await this.client.getCollection(this.collection);

    // Get tag distribution (scroll through points)
    const tagCounts: Record<string, number> = {};
    let oldestEntry: Date | undefined;
    let newestEntry: Date | undefined;

    let offset: string | number | undefined = undefined;
    const scrollBatchSize = 100;

    while (true) {
      const scrollResult = await this.client.scroll(this.collection, {
        limit: scrollBatchSize,
        offset,
        with_payload: true,
      });

      for (const point of scrollResult.points) {
        const payload = point.payload as QdrantPayload;

        // Count tags
        for (const tag of payload.tags) {
          tagCounts[tag] = (tagCounts[tag] || 0) + 1;
        }

        // Track timestamps
        const timestamp = new Date(payload.timestamp);
        if (!oldestEntry || timestamp < oldestEntry) {
          oldestEntry = timestamp;
        }
        if (!newestEntry || timestamp > newestEntry) {
          newestEntry = timestamp;
        }
      }

      if (!scrollResult.next_page_offset) break;
      offset = scrollResult.next_page_offset as string | number;
    }

    return {
      totalEntries: collectionInfo.points_count || 0,
      totalSize: 0, // Qdrant doesn't expose storage size directly
      tagCounts,
      oldestEntry,
      newestEntry,
    };
  }

  async cleanup(): Promise<void> {
    // Close connection if needed
    logger.debug('Cleanup completed');
  }
}
