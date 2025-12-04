/**
 * @claude-support/context
 *
 * Just-in-time documentation and context assembly for Claude.
 * Combines patterns from docuserv, ref-tools, and context7.
 */

import { glob } from 'glob';
import matter from 'gray-matter';
import ignore from 'ignore';
import * as fs from 'fs/promises';
import * as path from 'path';
import { createLogger, estimateTokens, type ContextSource } from '@claude-support/core';

const logger = createLogger('context');

// ============================================================================
// Types
// ============================================================================

export interface ContextChunk {
  content: string;
  source: string;
  relevance: number;
  metadata?: Record<string, unknown>;
}

export interface ContextProvider {
  name: string;
  priority: number;
  search(query: string, limit?: number): Promise<ContextChunk[]>;
  read?(url: string): Promise<string | null>;
}

export interface AssembledContext {
  chunks: ContextChunk[];
  totalTokens: number;
  sources: string[];
}

export interface LocalSourceOptions {
  paths: string[];
  patterns?: string[];
  ignorePatterns?: string[];
}

export interface RefToolsOptions {
  apiKey?: string;
  baseUrl?: string;
}

export interface ClaudeContextOptions {
  maxTokens?: number;
  minRelevance?: number;
}

// ============================================================================
// Local Documentation Source
// ============================================================================

interface IndexedDoc {
  path: string;
  content: string;
  frontmatter: Record<string, unknown>;
  sections: DocSection[];
  lastModified: Date;
}

interface DocSection {
  title: string;
  content: string;
  level: number;
  anchor: string;
}

export class LocalDocumentSource implements ContextProvider {
  name = 'local';
  priority: number;
  private basePaths: string[];
  private patterns: string[];
  private ignoreFilter: ReturnType<typeof ignore>;
  private index: Map<string, IndexedDoc> = new Map();
  private lastIndexTime = 0;
  private indexTtl = 60000; // 1 minute

  constructor(options: LocalSourceOptions & { priority?: number }) {
    this.priority = options.priority ?? 1;
    this.basePaths = options.paths;
    this.patterns = options.patterns ?? ['**/CLAUDE.md', '**/README.md', '**/docs/**/*.md'];
    this.ignoreFilter = ignore();
    if (options.ignorePatterns) {
      this.ignoreFilter.add(options.ignorePatterns);
    }
    this.ignoreFilter.add(['node_modules', '.git', 'dist', 'build']);
  }

  /**
   * Build or refresh the documentation index
   */
  async buildIndex(): Promise<void> {
    const now = Date.now();
    if (now - this.lastIndexTime < this.indexTtl && this.index.size > 0) {
      return; // Index is still fresh
    }

    logger.debug('Building local documentation index...');
    this.index.clear();

    for (const basePath of this.basePaths) {
      try {
        const resolvedBase = path.resolve(basePath);

        for (const pattern of this.patterns) {
          const files = await glob(pattern, {
            cwd: resolvedBase,
            absolute: true,
            nodir: true,
            ignore: ['**/node_modules/**', '**/.git/**'],
          });

          for (const filePath of files) {
            const relativePath = path.relative(resolvedBase, filePath);
            if (this.ignoreFilter.ignores(relativePath)) continue;

            try {
              const content = await fs.readFile(filePath, 'utf-8');
              const { data: frontmatter, content: body } = matter(content);
              const sections = this.parseSections(body);
              const stat = await fs.stat(filePath);

              this.index.set(filePath, {
                path: filePath,
                content: body,
                frontmatter,
                sections,
                lastModified: stat.mtime,
              });
            } catch (err) {
              logger.warn(`Failed to index ${filePath}:`, err);
            }
          }
        }
      } catch (err) {
        logger.warn(`Failed to scan path ${basePath}:`, err);
      }
    }

    this.lastIndexTime = now;
    logger.info(`Indexed ${this.index.size} documents`);
  }

  /**
   * Parse markdown into sections
   */
  private parseSections(content: string): DocSection[] {
    const sections: DocSection[] = [];
    const lines = content.split('\n');
    let currentSection: DocSection | null = null;
    let contentBuffer: string[] = [];

    for (const line of lines) {
      const match = line.match(/^(#{1,6})\s+(.+)$/);

      if (match) {
        // Save previous section
        if (currentSection) {
          currentSection.content = contentBuffer.join('\n').trim();
          sections.push(currentSection);
        }

        const level = match[1].length;
        const title = match[2];
        const anchor = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');

        currentSection = { title, content: '', level, anchor };
        contentBuffer = [];
      } else {
        contentBuffer.push(line);
      }
    }

    // Save last section
    if (currentSection) {
      currentSection.content = contentBuffer.join('\n').trim();
      sections.push(currentSection);
    }

    return sections;
  }

  /**
   * Search indexed documents for relevant content
   */
  async search(query: string, limit = 10): Promise<ContextChunk[]> {
    await this.buildIndex();

    const queryTerms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
    const results: ContextChunk[] = [];

    for (const [filePath, doc] of this.index) {
      // Score document relevance
      const fileName = path.basename(filePath).toLowerCase();
      let docScore = 0;

      // Boost CLAUDE.md files
      if (fileName === 'claude.md') docScore += 5;

      // Check frontmatter for keywords
      const frontmatterStr = JSON.stringify(doc.frontmatter).toLowerCase();
      for (const term of queryTerms) {
        if (frontmatterStr.includes(term)) docScore += 2;
      }

      // Search sections
      for (const section of doc.sections) {
        let sectionScore = docScore;
        const sectionText = (section.title + ' ' + section.content).toLowerCase();

        for (const term of queryTerms) {
          if (section.title.toLowerCase().includes(term)) {
            sectionScore += 3;
          }
          const occurrences = (sectionText.match(new RegExp(term, 'g')) || []).length;
          sectionScore += occurrences * 0.5;
        }

        if (sectionScore > 0) {
          results.push({
            content: `## ${section.title}\n\n${section.content}`,
            source: `${filePath}#${section.anchor}`,
            relevance: Math.min(sectionScore / 10, 1),
            metadata: {
              file: filePath,
              section: section.title,
              level: section.level,
            },
          });
        }
      }

      // Also include full doc if highly relevant
      const fullContent = doc.content.toLowerCase();
      let fullScore = docScore;
      for (const term of queryTerms) {
        const occurrences = (fullContent.match(new RegExp(term, 'g')) || []).length;
        fullScore += occurrences * 0.2;
      }

      if (fullScore > 5) {
        results.push({
          content: doc.content,
          source: filePath,
          relevance: Math.min(fullScore / 15, 1),
          metadata: { file: filePath, frontmatter: doc.frontmatter },
        });
      }
    }

    // Sort by relevance and limit
    return results
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit);
  }

  /**
   * Read a specific file
   */
  async read(filePath: string): Promise<string | null> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const { content: body } = matter(content);
      return body;
    } catch {
      return null;
    }
  }
}

// ============================================================================
// Ref.tools API Source
// ============================================================================

export class RefToolsSource implements ContextProvider {
  name = 'ref-tools';
  priority: number;
  private apiKey?: string;
  private baseUrl: string;

  constructor(options: RefToolsOptions & { priority?: number } = {}) {
    this.priority = options.priority ?? 2;
    this.apiKey = options.apiKey ?? process.env.REF_API_KEY;
    this.baseUrl = options.baseUrl ?? 'https://ref.tools/api';
  }

  /**
   * Search external documentation via ref.tools
   */
  async search(query: string, limit = 5): Promise<ContextChunk[]> {
    if (!this.apiKey) {
      logger.debug('No ref.tools API key configured, skipping');
      return [];
    }

    try {
      const response = await fetch(`${this.baseUrl}/search`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ query, limit }),
      });

      if (!response.ok) {
        logger.warn(`ref.tools API error: ${response.status}`);
        return [];
      }

      const data = await response.json() as { results?: Array<{ content: string; url: string; score: number; title?: string }> };

      return (data.results || []).map((result) => ({
        content: result.content,
        source: result.url,
        relevance: result.score ?? 0.5,
        metadata: { title: result.title },
      }));
    } catch (err) {
      logger.error('ref.tools search failed:', err);
      return [];
    }
  }

  /**
   * Read documentation from a URL via ref.tools
   */
  async read(url: string): Promise<string | null> {
    if (!this.apiKey) return null;

    try {
      const response = await fetch(`${this.baseUrl}/read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ url }),
      });

      if (!response.ok) return null;

      const data = await response.json() as { content?: string };
      return data.content ?? null;
    } catch {
      return null;
    }
  }
}

// ============================================================================
// Memory Source (integrates with @claude-support/memory)
// ============================================================================

export interface MemorySourceOptions {
  priority?: number;
  retrieve: (query: string, options?: { limit?: number }) => Promise<Array<{
    id: string;
    content: string;
    metadata?: Record<string, unknown>;
    score?: number;
  }>>;
}

export class MemorySource implements ContextProvider {
  name = 'memory';
  priority: number;
  private retrieve: MemorySourceOptions['retrieve'];

  constructor(options: MemorySourceOptions) {
    this.priority = options.priority ?? 3;
    this.retrieve = options.retrieve;
  }

  async search(query: string, limit = 10): Promise<ContextChunk[]> {
    try {
      const entries = await this.retrieve(query, { limit });

      return entries.map((entry) => ({
        content: entry.content,
        source: `memory:${entry.id}`,
        relevance: entry.score ?? 0.5,
        metadata: entry.metadata,
      }));
    } catch (err) {
      logger.error('Memory search failed:', err);
      return [];
    }
  }
}

// ============================================================================
// Claude Context Manager
// ============================================================================

export class ClaudeContext {
  private sources: ContextProvider[] = [];
  private maxTokens: number;
  private minRelevance: number;

  constructor(options: ClaudeContextOptions = {}) {
    this.maxTokens = options.maxTokens ?? 200000;
    this.minRelevance = options.minRelevance ?? 0.1;
  }

  /**
   * Add a context source
   */
  addSource(source: ContextProvider): this {
    this.sources.push(source);
    // Sort by priority (lower = higher priority)
    this.sources.sort((a, b) => a.priority - b.priority);
    logger.debug(`Added context source: ${source.name} (priority: ${source.priority})`);
    return this;
  }

  /**
   * Remove a context source by name
   */
  removeSource(name: string): boolean {
    const index = this.sources.findIndex(s => s.name === name);
    if (index >= 0) {
      this.sources.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Search all sources and return ranked results
   */
  async search(query: string, limit = 20): Promise<ContextChunk[]> {
    const allChunks: ContextChunk[] = [];

    // Search all sources in parallel
    const results = await Promise.allSettled(
      this.sources.map(source => source.search(query, limit))
    );

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'fulfilled') {
        // Boost relevance based on source priority
        const priorityBoost = 1 - (this.sources[i].priority * 0.1);
        for (const chunk of result.value) {
          allChunks.push({
            ...chunk,
            relevance: Math.min(chunk.relevance + priorityBoost, 1),
          });
        }
      } else {
        logger.warn(`Source ${this.sources[i].name} failed:`, result.reason);
      }
    }

    // Deduplicate by content similarity (simple approach)
    const seen = new Set<string>();
    const deduped = allChunks.filter(chunk => {
      const key = chunk.content.slice(0, 200).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Sort by relevance and filter by minimum threshold
    return deduped
      .filter(chunk => chunk.relevance >= this.minRelevance)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit);
  }

  /**
   * Read content from a specific source/URL
   */
  async read(sourceUrl: string): Promise<string | null> {
    // Parse source prefix (e.g., "local:/path/to/file" or "ref-tools:url")
    const [prefix, ...rest] = sourceUrl.split(':');
    const path = rest.join(':');

    // Find matching source
    const source = this.sources.find(s => s.name === prefix);
    if (source?.read) {
      return source.read(path);
    }

    // Try all sources with read capability
    for (const src of this.sources) {
      if (src.read) {
        const content = await src.read(sourceUrl);
        if (content) return content;
      }
    }

    return null;
  }

  /**
   * Assemble optimal context for a query within token limits
   */
  async assemble(query: string, tokenLimit?: number): Promise<AssembledContext> {
    const limit = tokenLimit ?? this.maxTokens;
    const chunks = await this.search(query, 50); // Get more than needed

    const assembled: ContextChunk[] = [];
    const sources = new Set<string>();
    let totalTokens = 0;

    for (const chunk of chunks) {
      const chunkTokens = estimateTokens(chunk.content);

      if (totalTokens + chunkTokens > limit) {
        // Try to fit a truncated version
        const remaining = limit - totalTokens;
        if (remaining > 100) {
          const truncated = this.truncateToTokens(chunk.content, remaining);
          assembled.push({ ...chunk, content: truncated });
          totalTokens += estimateTokens(truncated);
          sources.add(chunk.source);
        }
        break;
      }

      assembled.push(chunk);
      totalTokens += chunkTokens;
      sources.add(chunk.source);
    }

    logger.info(`Assembled context: ${assembled.length} chunks, ${totalTokens} tokens from ${sources.size} sources`);

    return {
      chunks: assembled,
      totalTokens,
      sources: Array.from(sources),
    };
  }

  /**
   * Get optimal context as a single string
   */
  async getOptimal(query: string, tokenLimit?: number): Promise<string> {
    const assembled = await this.assemble(query, tokenLimit);

    const parts: string[] = [];
    for (const chunk of assembled.chunks) {
      parts.push(`<!-- Source: ${chunk.source} (relevance: ${chunk.relevance.toFixed(2)}) -->`);
      parts.push(chunk.content);
      parts.push('');
    }

    return parts.join('\n');
  }

  /**
   * Truncate content to approximate token limit
   */
  private truncateToTokens(content: string, maxTokens: number): string {
    // Rough estimate: 1 token ≈ 4 characters
    const maxChars = maxTokens * 4;
    if (content.length <= maxChars) return content;

    // Try to truncate at a sentence boundary
    const truncated = content.slice(0, maxChars);
    const lastPeriod = truncated.lastIndexOf('.');
    const lastNewline = truncated.lastIndexOf('\n');

    const breakPoint = Math.max(lastPeriod, lastNewline);
    if (breakPoint > maxChars * 0.5) {
      return truncated.slice(0, breakPoint + 1) + '\n[...truncated]';
    }

    return truncated + '...[truncated]';
  }

  /**
   * Get list of configured sources
   */
  getSources(): Array<{ name: string; priority: number }> {
    return this.sources.map(s => ({ name: s.name, priority: s.priority }));
  }
}

// ============================================================================
// Factory Function
// ============================================================================

export interface CreateContextOptions {
  local?: LocalSourceOptions & { priority?: number };
  refTools?: RefToolsOptions & { priority?: number };
  memory?: MemorySourceOptions;
  maxTokens?: number;
  minRelevance?: number;
}

/**
 * Create a configured ClaudeContext instance
 */
export function createClaudeContext(options: CreateContextOptions = {}): ClaudeContext {
  const context = new ClaudeContext({
    maxTokens: options.maxTokens,
    minRelevance: options.minRelevance,
  });

  if (options.local) {
    context.addSource(new LocalDocumentSource(options.local));
  }

  if (options.refTools) {
    context.addSource(new RefToolsSource(options.refTools));
  }

  if (options.memory) {
    context.addSource(new MemorySource(options.memory));
  }

  return context;
}

// Export types
export type { ContextSource };
