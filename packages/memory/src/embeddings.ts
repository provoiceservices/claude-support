/**
 * Embedding providers for memory system
 */

import OpenAI from 'openai';
import { type EmbeddingProvider, type EmbeddingConfig } from '@claude-support/core';
import { createLogger } from '@claude-support/core';

const logger = createLogger('memory:embeddings');

// ============================================================================
// OpenAI Embedding Provider
// ============================================================================

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  name = 'openai';
  dimensions: number;
  private client: OpenAI;
  private model: string;

  constructor(config: EmbeddingConfig) {
    this.client = new OpenAI({
      apiKey: config.apiKey || process.env.OPENAI_API_KEY,
      baseURL: config.baseUrl,
    });
    this.model = config.model || 'text-embedding-3-small';
    this.dimensions = config.dimensions || 1536;
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings.create({
      model: this.model,
      input: text,
    });
    return response.data[0].embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const response = await this.client.embeddings.create({
      model: this.model,
      input: texts,
    });
    return response.data.map((d) => d.embedding);
  }
}

// ============================================================================
// Ollama Embedding Provider
// ============================================================================

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  name = 'ollama';
  dimensions: number;
  private baseUrl: string;
  private model: string;

  constructor(config: EmbeddingConfig) {
    this.baseUrl = config.baseUrl || process.env.OLLAMA_URL || 'http://localhost:11434';
    this.model = config.model || 'nomic-embed-text';
    this.dimensions = config.dimensions || 768;
  }

  async embed(text: string): Promise<number[]> {
    const response = await fetch(`${this.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        input: text,
      }),
    });

    if (!response.ok) {
      throw new Error(`Ollama embedding failed: ${response.statusText}`);
    }

    const data = await response.json() as { embeddings: number[][] };
    return data.embeddings[0];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    // Ollama doesn't support batch natively, so we parallelize
    return Promise.all(texts.map((text) => this.embed(text)));
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createEmbeddingProvider(config: EmbeddingConfig): EmbeddingProvider {
  switch (config.provider) {
    case 'openai':
      return new OpenAIEmbeddingProvider(config);
    case 'ollama':
      return new OllamaEmbeddingProvider(config);
    default:
      logger.warn(`Unknown embedding provider: ${config.provider}, falling back to OpenAI`);
      return new OpenAIEmbeddingProvider(config);
  }
}
