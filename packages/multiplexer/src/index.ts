/**
 * @claude-support/multiplexer
 *
 * Multi-provider LLM routing with automatic failover and load balancing.
 * Based on claude-model-multiplexer pattern.
 */

import OpenAI from 'openai';
import { type MultiplexerStats, type ModelConfig, createLogger, sleep } from '@claude-support/core';

const logger = createLogger('multiplexer');

// ============================================================================
// Types
// ============================================================================

interface ModelEntry {
  client: OpenAI;
  weight: number;
  modelName: string;
  disabled: boolean;
  disabledUntil: number;
  stats: {
    success: number;
    rateLimited: number;
    failed: number;
    totalTokens: number;
  };
}

interface ChatCompletionOptions {
  model?: string;
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: OpenAI.Chat.Completions.ChatCompletionTool[];
  tool_choice?: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption;
  [key: string]: unknown;
}

// ============================================================================
// Multiplexer
// ============================================================================

export class Multiplexer {
  private primaryModels: ModelEntry[] = [];
  private fallbackModels: ModelEntry[] = [];
  private retryDelay: number;
  private maxRetries: number;
  private rateLimitCooldown: number;

  // OpenAI-compatible interface
  public chat: {
    completions: {
      create: (options: ChatCompletionOptions) => Promise<OpenAI.Chat.Completions.ChatCompletion>;
    };
  };

  constructor(options: { retryDelay?: number; maxRetries?: number; rateLimitCooldown?: number } = {}) {
    this.retryDelay = options.retryDelay || 1000;
    this.maxRetries = options.maxRetries || 3;
    this.rateLimitCooldown = options.rateLimitCooldown || 60000; // 1 minute

    // Setup OpenAI-compatible interface
    this.chat = {
      completions: {
        create: this.createCompletion.bind(this),
      },
    };
  }

  /**
   * Add a primary model
   */
  addModel(client: OpenAI, weight: number, modelName: string): this {
    this.primaryModels.push({
      client,
      weight,
      modelName,
      disabled: false,
      disabledUntil: 0,
      stats: { success: 0, rateLimited: 0, failed: 0, totalTokens: 0 },
    });
    logger.debug(`Added primary model: ${modelName} (weight: ${weight})`);
    return this;
  }

  /**
   * Add a fallback model (used when all primary models are rate limited)
   */
  addFallbackModel(client: OpenAI, weight: number, modelName: string): this {
    this.fallbackModels.push({
      client,
      weight,
      modelName,
      disabled: false,
      disabledUntil: 0,
      stats: { success: 0, rateLimited: 0, failed: 0, totalTokens: 0 },
    });
    logger.debug(`Added fallback model: ${modelName} (weight: ${weight})`);
    return this;
  }

  /**
   * Select a model using weighted random selection
   */
  private selectModel(models: ModelEntry[]): ModelEntry | null {
    const now = Date.now();

    // Re-enable models whose cooldown has expired
    for (const model of models) {
      if (model.disabled && now >= model.disabledUntil) {
        model.disabled = false;
        logger.debug(`Re-enabled model: ${model.modelName}`);
      }
    }

    // Filter available models
    const available = models.filter((m) => !m.disabled);
    if (available.length === 0) return null;

    // Weighted random selection
    const totalWeight = available.reduce((sum, m) => sum + m.weight, 0);
    let random = Math.random() * totalWeight;

    for (const model of available) {
      random -= model.weight;
      if (random <= 0) return model;
    }

    return available[available.length - 1];
  }

  /**
   * Disable a model temporarily (rate limited)
   */
  private disableModel(model: ModelEntry): void {
    model.disabled = true;
    model.disabledUntil = Date.now() + this.rateLimitCooldown;
    model.stats.rateLimited++;
    logger.warn(`Disabled model due to rate limit: ${model.modelName} (until ${new Date(model.disabledUntil).toISOString()})`);
  }

  /**
   * Check if error is a rate limit error (429)
   */
  private isRateLimitError(error: unknown): boolean {
    if (error instanceof OpenAI.APIError) {
      return error.status === 429;
    }
    if (error instanceof Error && 'status' in error) {
      return (error as { status: number }).status === 429;
    }
    return false;
  }

  /**
   * Create a chat completion with automatic failover
   */
  private async createCompletion(options: ChatCompletionOptions): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const { messages, stream, ...restOptions } = options;

    // Try primary models first
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const model = this.selectModel(this.primaryModels);

      if (model) {
        try {
          const response = await model.client.chat.completions.create({
            ...restOptions,
            model: model.modelName,
            messages,
            stream: false, // Handle streaming separately
          });

          model.stats.success++;
          if (response.usage) {
            model.stats.totalTokens += response.usage.total_tokens;
          }

          return response;
        } catch (error) {
          if (this.isRateLimitError(error)) {
            this.disableModel(model);
          } else {
            model.stats.failed++;
            logger.error(`Model ${model.modelName} failed:`, error);
          }
        }
      }

      // Check if all primary models are disabled
      const allPrimaryDisabled = this.primaryModels.every((m) => m.disabled);
      if (allPrimaryDisabled) {
        logger.warn('All primary models disabled, trying fallbacks');
        break;
      }

      await sleep(this.retryDelay);
    }

    // Try fallback models
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const model = this.selectModel(this.fallbackModels);

      if (model) {
        try {
          const response = await model.client.chat.completions.create({
            ...restOptions,
            model: model.modelName,
            messages,
            stream: false,
          });

          model.stats.success++;
          if (response.usage) {
            model.stats.totalTokens += response.usage.total_tokens;
          }

          return response;
        } catch (error) {
          if (this.isRateLimitError(error)) {
            this.disableModel(model);
          } else {
            model.stats.failed++;
            logger.error(`Fallback model ${model.modelName} failed:`, error);
          }
        }
      }

      await sleep(this.retryDelay);
    }

    throw new Error('All models exhausted - no available providers');
  }

  /**
   * Create a streaming chat completion
   */
  async *createCompletionStream(
    options: ChatCompletionOptions
  ): AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> {
    const { messages, ...restOptions } = options;

    // Try primary models first
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const model = this.selectModel(this.primaryModels);

      if (model) {
        try {
          const stream = await model.client.chat.completions.create({
            ...restOptions,
            model: model.modelName,
            messages,
            stream: true,
          });

          for await (const chunk of stream) {
            yield chunk;
          }

          model.stats.success++;
          return;
        } catch (error) {
          if (this.isRateLimitError(error)) {
            this.disableModel(model);
          } else {
            model.stats.failed++;
          }
        }
      }

      const allPrimaryDisabled = this.primaryModels.every((m) => m.disabled);
      if (allPrimaryDisabled) break;

      await sleep(this.retryDelay);
    }

    // Try fallback models
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const model = this.selectModel(this.fallbackModels);

      if (model) {
        try {
          const stream = await model.client.chat.completions.create({
            ...restOptions,
            model: model.modelName,
            messages,
            stream: true,
          });

          for await (const chunk of stream) {
            yield chunk;
          }

          model.stats.success++;
          return;
        } catch (error) {
          if (this.isRateLimitError(error)) {
            this.disableModel(model);
          } else {
            model.stats.failed++;
          }
        }
      }

      await sleep(this.retryDelay);
    }

    throw new Error('All models exhausted - no available providers');
  }

  /**
   * Get usage statistics for all models
   */
  getStats(): MultiplexerStats {
    const stats: MultiplexerStats = {};

    for (const model of [...this.primaryModels, ...this.fallbackModels]) {
      stats[model.modelName] = { ...model.stats };
    }

    return stats;
  }

  /**
   * Reset all models and stats
   */
  reset(): void {
    for (const model of [...this.primaryModels, ...this.fallbackModels]) {
      model.disabled = false;
      model.disabledUntil = 0;
      model.stats = { success: 0, rateLimited: 0, failed: 0, totalTokens: 0 };
    }
    logger.info('Multiplexer reset');
  }

  /**
   * Clear all models
   */
  clear(): void {
    this.primaryModels = [];
    this.fallbackModels = [];
    logger.info('Multiplexer cleared');
  }

  /**
   * Get count of available primary models
   */
  getAvailablePrimaryCount(): number {
    return this.primaryModels.filter((m) => !m.disabled).length;
  }

  /**
   * Get count of available fallback models
   */
  getAvailableFallbackCount(): number {
    return this.fallbackModels.filter((m) => !m.disabled).length;
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a multiplexer from configuration
 */
export function createMultiplexer(config: {
  primary: ModelConfig[];
  fallback?: ModelConfig[];
  retryDelay?: number;
  maxRetries?: number;
}): Multiplexer {
  const multiplexer = new Multiplexer({
    retryDelay: config.retryDelay,
    maxRetries: config.maxRetries,
  });

  for (const model of config.primary) {
    const client = new OpenAI({
      apiKey: model.apiKey || process.env[`${model.provider.toUpperCase()}_API_KEY`],
      baseURL: model.baseUrl || getProviderBaseUrl(model.provider),
    });
    multiplexer.addModel(client, model.weight, model.model);
  }

  if (config.fallback) {
    for (const model of config.fallback) {
      const client = new OpenAI({
        apiKey: model.apiKey || process.env[`${model.provider.toUpperCase()}_API_KEY`],
        baseURL: model.baseUrl || getProviderBaseUrl(model.provider),
      });
      multiplexer.addFallbackModel(client, model.weight, model.model);
    }
  }

  return multiplexer;
}

/**
 * Get the base URL for a provider
 */
function getProviderBaseUrl(provider: string): string | undefined {
  const urls: Record<string, string> = {
    openai: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com/v1/',
    google: 'https://generativelanguage.googleapis.com/v1beta/',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/',
    ollama: process.env.OLLAMA_URL || 'http://localhost:11434/v1',
    fireworks: 'https://api.fireworks.ai/inference/v1',
    groq: 'https://api.groq.com/openai/v1',
  };

  return urls[provider.toLowerCase()];
}

export type { MultiplexerStats, ModelConfig };
