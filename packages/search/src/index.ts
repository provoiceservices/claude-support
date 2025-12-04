/**
 * @claude-support/search
 *
 * Hybrid semantic and full-text search engine.
 * Combines vector similarity with traditional text search.
 */

import MiniSearch from 'minisearch';
import { createLogger, cosineSimilarity, type SearchResult } from '@claude-support/core';

const logger = createLogger('search');

// ============================================================================
// Types
// ============================================================================

export interface Document {
  id: string;
  content: string;
  title?: string;
  path?: string;
  type?: string;
  metadata?: Record<string, unknown>;
}

export interface IndexedDocument extends Document {
  embedding?: number[];
  indexedAt: Date;
}

export interface SearchOptions {
  limit?: number;
  minScore?: number;
  types?: string[];
  paths?: string[];
  semanticWeight?: number; // 0-1, weight for semantic vs text search
  fuzzy?: boolean | number;
}

export interface SearchHit {
  document: Document;
  score: number;
  textScore: number;
  semanticScore: number;
  highlights?: string[];
}

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}

// ============================================================================
// Hybrid Search Engine
// ============================================================================

export class HybridSearchEngine {
  private documents: Map<string, IndexedDocument> = new Map();
  private miniSearch: MiniSearch;
  private embeddingProvider?: EmbeddingProvider;
  private semanticWeight: number;

  constructor(options: {
    embeddingProvider?: EmbeddingProvider;
    semanticWeight?: number;
  } = {}) {
    this.embeddingProvider = options.embeddingProvider;
    this.semanticWeight = options.semanticWeight ?? 0.5;

    this.miniSearch = new MiniSearch({
      fields: ['content', 'title', 'path'],
      storeFields: ['id', 'title', 'path', 'type'],
      searchOptions: {
        boost: { title: 2, path: 1.5, content: 1 },
        fuzzy: 0.2,
        prefix: true,
      },
    });
  }

  /**
   * Index a single document
   */
  async index(doc: Document): Promise<void> {
    const indexed: IndexedDocument = {
      ...doc,
      indexedAt: new Date(),
    };

    // Generate embedding if provider available
    if (this.embeddingProvider) {
      try {
        indexed.embedding = await this.embeddingProvider.embed(
          `${doc.title || ''} ${doc.content}`.slice(0, 8000)
        );
      } catch (err) {
        logger.warn(`Failed to embed document ${doc.id}:`, err);
      }
    }

    // Update or add to documents map
    const existing = this.documents.get(doc.id);
    if (existing) {
      this.miniSearch.remove(existing);
    }

    this.documents.set(doc.id, indexed);
    this.miniSearch.add(doc);

    logger.debug(`Indexed document: ${doc.id}`);
  }

  /**
   * Index multiple documents in batch
   */
  async indexBatch(docs: Document[]): Promise<void> {
    logger.info(`Indexing ${docs.length} documents...`);

    // Generate embeddings in batch if provider available
    if (this.embeddingProvider && docs.length > 0) {
      try {
        const texts = docs.map(d => `${d.title || ''} ${d.content}`.slice(0, 8000));
        const embeddings = await this.embeddingProvider.embedBatch(texts);

        for (let i = 0; i < docs.length; i++) {
          const indexed: IndexedDocument = {
            ...docs[i],
            embedding: embeddings[i],
            indexedAt: new Date(),
          };

          const existing = this.documents.get(docs[i].id);
          if (existing) {
            this.miniSearch.remove(existing);
          }

          this.documents.set(docs[i].id, indexed);
        }
      } catch (err) {
        logger.error('Batch embedding failed:', err);
        // Fall back to individual indexing without embeddings
        for (const doc of docs) {
          const indexed: IndexedDocument = {
            ...doc,
            indexedAt: new Date(),
          };
          this.documents.set(doc.id, indexed);
        }
      }
    } else {
      for (const doc of docs) {
        const indexed: IndexedDocument = {
          ...doc,
          indexedAt: new Date(),
        };
        this.documents.set(doc.id, indexed);
      }
    }

    // Add all to MiniSearch
    this.miniSearch.addAll(docs);
    logger.info(`Indexed ${docs.length} documents`);
  }

  /**
   * Search with hybrid ranking
   */
  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    const {
      limit = 10,
      minScore = 0.1,
      types,
      paths,
      semanticWeight = this.semanticWeight,
      fuzzy = 0.2,
    } = options;

    // Text search with MiniSearch
    const textResults = this.miniSearch.search(query, {
      fuzzy: fuzzy === true ? 0.2 : fuzzy === false ? false : fuzzy,
      prefix: true,
    });

    // Normalize text scores
    const maxTextScore = Math.max(...textResults.map(r => r.score), 1);
    const textScores = new Map<string, number>();
    for (const result of textResults) {
      textScores.set(result.id as string, result.score / maxTextScore);
    }

    // Semantic search if embedding provider available
    const semanticScores = new Map<string, number>();
    if (this.embeddingProvider && semanticWeight > 0) {
      try {
        const queryEmbedding = await this.embeddingProvider.embed(query);

        for (const [id, doc] of this.documents) {
          if (doc.embedding) {
            const similarity = cosineSimilarity(queryEmbedding, doc.embedding);
            semanticScores.set(id, Math.max(0, similarity));
          }
        }
      } catch (err) {
        logger.warn('Semantic search failed, using text search only:', err);
      }
    }

    // Combine scores
    const combinedScores = new Map<string, { text: number; semantic: number; combined: number }>();

    // Process all documents that appear in either result set
    const allIds = new Set([...textScores.keys(), ...semanticScores.keys()]);

    for (const id of allIds) {
      const textScore = textScores.get(id) ?? 0;
      const semanticScore = semanticScores.get(id) ?? 0;

      // Weighted combination
      const combined = (textScore * (1 - semanticWeight)) + (semanticScore * semanticWeight);

      if (combined >= minScore) {
        combinedScores.set(id, { text: textScore, semantic: semanticScore, combined });
      }
    }

    // Build results
    let results: SearchHit[] = [];

    for (const [id, scores] of combinedScores) {
      const doc = this.documents.get(id);
      if (!doc) continue;

      // Filter by type if specified
      if (types && types.length > 0 && doc.type && !types.includes(doc.type)) {
        continue;
      }

      // Filter by path prefix if specified
      if (paths && paths.length > 0 && doc.path) {
        const matchesPath = paths.some(p => doc.path!.startsWith(p));
        if (!matchesPath) continue;
      }

      results.push({
        document: {
          id: doc.id,
          content: doc.content,
          title: doc.title,
          path: doc.path,
          type: doc.type,
          metadata: doc.metadata,
        },
        score: scores.combined,
        textScore: scores.text,
        semanticScore: scores.semantic,
        highlights: this.extractHighlights(doc.content, query),
      });
    }

    // Sort by score and limit
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  /**
   * Find documents similar to a given embedding
   */
  async similarTo(embedding: number[], options: SearchOptions = {}): Promise<SearchHit[]> {
    const { limit = 10, minScore = 0.5, types, paths } = options;

    const results: SearchHit[] = [];

    for (const [id, doc] of this.documents) {
      if (!doc.embedding) continue;

      // Filter by type if specified
      if (types && types.length > 0 && doc.type && !types.includes(doc.type)) {
        continue;
      }

      // Filter by path prefix if specified
      if (paths && paths.length > 0 && doc.path) {
        const matchesPath = paths.some(p => doc.path!.startsWith(p));
        if (!matchesPath) continue;
      }

      const similarity = cosineSimilarity(embedding, doc.embedding);
      if (similarity >= minScore) {
        results.push({
          document: {
            id: doc.id,
            content: doc.content,
            title: doc.title,
            path: doc.path,
            type: doc.type,
            metadata: doc.metadata,
          },
          score: similarity,
          textScore: 0,
          semanticScore: similarity,
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  /**
   * Get a document by ID
   */
  get(id: string): Document | undefined {
    const doc = this.documents.get(id);
    if (!doc) return undefined;

    return {
      id: doc.id,
      content: doc.content,
      title: doc.title,
      path: doc.path,
      type: doc.type,
      metadata: doc.metadata,
    };
  }

  /**
   * Remove a document from the index
   */
  remove(id: string): boolean {
    const doc = this.documents.get(id);
    if (!doc) return false;

    this.miniSearch.remove(doc);
    this.documents.delete(id);
    return true;
  }

  /**
   * Clear all documents
   */
  clear(): void {
    this.documents.clear();
    this.miniSearch.removeAll();
    logger.info('Search index cleared');
  }

  /**
   * Get index statistics
   */
  getStats(): { documentCount: number; hasEmbeddings: number } {
    let hasEmbeddings = 0;
    for (const doc of this.documents.values()) {
      if (doc.embedding) hasEmbeddings++;
    }

    return {
      documentCount: this.documents.size,
      hasEmbeddings,
    };
  }

  /**
   * Extract highlighted snippets from content
   */
  private extractHighlights(content: string, query: string): string[] {
    const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
    const highlights: string[] = [];
    const sentences = content.split(/[.!?]+/).filter(s => s.trim());

    for (const sentence of sentences) {
      const lower = sentence.toLowerCase();
      if (terms.some(term => lower.includes(term))) {
        highlights.push(sentence.trim());
        if (highlights.length >= 3) break;
      }
    }

    return highlights;
  }
}

// ============================================================================
// Code Search Engine
// ============================================================================

export interface CodeDocument extends Document {
  language?: string;
  symbols?: string[];
  imports?: string[];
  exports?: string[];
}

export class CodeSearchEngine extends HybridSearchEngine {
  private codeIndex: MiniSearch;

  constructor(options: { embeddingProvider?: EmbeddingProvider } = {}) {
    super(options);

    this.codeIndex = new MiniSearch({
      fields: ['symbols', 'imports', 'exports', 'content'],
      storeFields: ['id', 'path', 'language'],
      searchOptions: {
        boost: { symbols: 3, exports: 2, imports: 1.5, content: 1 },
        fuzzy: 0.1,
        prefix: true,
      },
    });
  }

  /**
   * Index code with extracted symbols
   */
  async indexCode(doc: CodeDocument): Promise<void> {
    // Index in parent engine for content search
    await super.index(doc);

    // Index in code-specific engine for symbol search
    this.codeIndex.add({
      id: doc.id,
      path: doc.path,
      language: doc.language,
      symbols: doc.symbols?.join(' ') ?? '',
      imports: doc.imports?.join(' ') ?? '',
      exports: doc.exports?.join(' ') ?? '',
      content: doc.content,
    });
  }

  /**
   * Search for symbols (functions, classes, etc.)
   */
  searchSymbols(query: string, options: { limit?: number; languages?: string[] } = {}): SearchHit[] {
    const { limit = 10, languages } = options;

    const results = this.codeIndex.search(query, {
      prefix: true,
      fuzzy: 0.1,
    });

    const hits: SearchHit[] = [];

    for (const result of results) {
      const doc = this.get(result.id as string) as CodeDocument | undefined;
      if (!doc) continue;

      if (languages && languages.length > 0 && doc.language && !languages.includes(doc.language)) {
        continue;
      }

      hits.push({
        document: doc,
        score: result.score,
        textScore: result.score,
        semanticScore: 0,
      });
    }

    return hits.slice(0, limit);
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a hybrid search engine
 */
export function createSearchEngine(options: {
  embeddingProvider?: EmbeddingProvider;
  semanticWeight?: number;
} = {}): HybridSearchEngine {
  return new HybridSearchEngine(options);
}

/**
 * Create a code-aware search engine
 */
export function createCodeSearchEngine(options: {
  embeddingProvider?: EmbeddingProvider;
} = {}): CodeSearchEngine {
  return new CodeSearchEngine(options);
}

// Re-export types
export type { SearchResult };
