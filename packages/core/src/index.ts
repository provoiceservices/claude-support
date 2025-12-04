/**
 * @claude-support/core
 *
 * Core types, utilities, and configuration for the claude-support platform.
 */

// Types
export * from './types.js';

// Configuration
export {
  loadConfig,
  getConfig,
  getConfigSection,
  saveConfig,
  resetConfig,
  createDefaultConfig,
  ConfigSchema,
  type Config,
  type MemoryConfig,
  type SearchConfig,
  type ContextConfig,
  type MultiplexerConfig,
  type LoggingConfig,
} from './config.js';

// Logger
export { logger, createLogger, Logger, type LogLevel } from './logger.js';

// Utilities
export {
  hash,
  shortHash,
  estimateTokens,
  truncateToTokens,
  parseTimeExpression,
  cosineSimilarity,
  findDuplicates,
  sleep,
  retry,
  batchProcess,
  EventEmitter,
} from './utils.js';
