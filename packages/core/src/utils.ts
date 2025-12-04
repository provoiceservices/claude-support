/**
 * Utility functions for claude-support
 */

import { createHash } from 'node:crypto';

// ============================================================================
// Hashing
// ============================================================================

/**
 * Create a SHA256 hash of content
 */
export function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Create a short hash (first 12 characters)
 */
export function shortHash(content: string): string {
  return hash(content).slice(0, 12);
}

// ============================================================================
// Token Estimation
// ============================================================================

/**
 * Rough token count estimation (approximately 4 characters per token)
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Truncate text to fit within token limit
 */
export function truncateToTokens(text: string, maxTokens: number): string {
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 3) + '...';
}

// ============================================================================
// Time Utilities
// ============================================================================

/**
 * Parse natural language time expressions
 * Supports: "yesterday", "last week", "2 hours ago", "last month"
 */
export function parseTimeExpression(expression: string): { start: Date; end: Date } {
  const now = new Date();
  const end = new Date(now);
  let start = new Date(now);

  const normalized = expression.toLowerCase().trim();

  // Yesterday
  if (normalized === 'yesterday') {
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    end.setDate(end.getDate() - 1);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }

  // Today
  if (normalized === 'today') {
    start.setHours(0, 0, 0, 0);
    return { start, end };
  }

  // Last X (week, month, year)
  const lastMatch = normalized.match(/^last\s+(week|month|year|day|hour)$/);
  if (lastMatch) {
    switch (lastMatch[1]) {
      case 'hour':
        start.setHours(start.getHours() - 1);
        break;
      case 'day':
        start.setDate(start.getDate() - 1);
        break;
      case 'week':
        start.setDate(start.getDate() - 7);
        break;
      case 'month':
        start.setMonth(start.getMonth() - 1);
        break;
      case 'year':
        start.setFullYear(start.getFullYear() - 1);
        break;
    }
    return { start, end };
  }

  // X (hours/days/weeks/months) ago
  const agoMatch = normalized.match(/^(\d+)\s+(hour|day|week|month|year)s?\s+ago$/);
  if (agoMatch) {
    const count = parseInt(agoMatch[1], 10);
    switch (agoMatch[2]) {
      case 'hour':
        start.setHours(start.getHours() - count);
        break;
      case 'day':
        start.setDate(start.getDate() - count);
        break;
      case 'week':
        start.setDate(start.getDate() - count * 7);
        break;
      case 'month':
        start.setMonth(start.getMonth() - count);
        break;
      case 'year':
        start.setFullYear(start.getFullYear() - count);
        break;
    }
    return { start, end };
  }

  // Default to last 24 hours
  start.setDate(start.getDate() - 1);
  return { start, end };
}

// ============================================================================
// Deduplication
// ============================================================================

/**
 * Calculate cosine similarity between two vectors
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) return 0;

  return dotProduct / denominator;
}

/**
 * Find duplicates in entries based on content hash or embedding similarity
 */
export function findDuplicates<T extends { hash?: string; embedding?: number[] }>(
  entries: T[],
  similarityThreshold: number = 0.95
): Map<number, number[]> {
  const duplicateMap = new Map<number, number[]>();
  const processed = new Set<number>();

  for (let i = 0; i < entries.length; i++) {
    if (processed.has(i)) continue;

    const duplicates: number[] = [];

    for (let j = i + 1; j < entries.length; j++) {
      if (processed.has(j)) continue;

      // Check by hash first (exact match)
      if (entries[i].hash && entries[j].hash && entries[i].hash === entries[j].hash) {
        duplicates.push(j);
        processed.add(j);
        continue;
      }

      // Check by embedding similarity
      if (entries[i].embedding && entries[j].embedding) {
        const similarity = cosineSimilarity(entries[i].embedding!, entries[j].embedding!);
        if (similarity >= similarityThreshold) {
          duplicates.push(j);
          processed.add(j);
        }
      }
    }

    if (duplicates.length > 0) {
      duplicateMap.set(i, duplicates);
    }
  }

  return duplicateMap;
}

// ============================================================================
// Async Utilities
// ============================================================================

/**
 * Sleep for specified milliseconds
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a function with exponential backoff
 */
export async function retry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    initialDelay?: number;
    maxDelay?: number;
    onRetry?: (error: Error, attempt: number) => void;
  } = {}
): Promise<T> {
  const { maxRetries = 3, initialDelay = 1000, maxDelay = 10000, onRetry } = options;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error as Error;

      if (attempt === maxRetries) {
        throw lastError;
      }

      const delay = Math.min(initialDelay * Math.pow(2, attempt), maxDelay);
      onRetry?.(lastError, attempt + 1);
      await sleep(delay);
    }
  }

  throw lastError;
}

/**
 * Process items in batches with concurrency control
 */
export async function batchProcess<T, R>(
  items: T[],
  processor: (item: T) => Promise<R>,
  options: { batchSize?: number; concurrency?: number } = {}
): Promise<R[]> {
  const { batchSize = 100, concurrency = 5 } = options;
  const results: R[] = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const chunks: T[][] = [];

    for (let j = 0; j < batch.length; j += concurrency) {
      chunks.push(batch.slice(j, j + concurrency));
    }

    for (const chunk of chunks) {
      const chunkResults = await Promise.all(chunk.map(processor));
      results.push(...chunkResults);
    }
  }

  return results;
}

// ============================================================================
// Event Emitter
// ============================================================================

type EventCallback<T = unknown> = (data: T) => void;

export class EventEmitter<Events extends Record<string, unknown>> {
  private listeners = new Map<keyof Events, Set<EventCallback>>();

  on<K extends keyof Events>(event: K, callback: EventCallback<Events[K]>): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback as EventCallback);

    return () => this.off(event, callback);
  }

  off<K extends keyof Events>(event: K, callback: EventCallback<Events[K]>): void {
    this.listeners.get(event)?.delete(callback as EventCallback);
  }

  emit<K extends keyof Events>(event: K, data: Events[K]): void {
    this.listeners.get(event)?.forEach((callback) => callback(data));
  }

  once<K extends keyof Events>(event: K, callback: EventCallback<Events[K]>): () => void {
    const wrapper: EventCallback<Events[K]> = (data) => {
      this.off(event, wrapper);
      callback(data);
    };
    return this.on(event, wrapper);
  }
}
