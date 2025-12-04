/**
 * Configuration management for claude-support
 */

import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { config as dotenvConfig } from 'dotenv';
import { z } from 'zod';

// Load .env files
dotenvConfig();

// ============================================================================
// Configuration Schema
// ============================================================================

const MemoryConfigSchema = z.object({
  backend: z.enum(['qdrant', 'chromadb', 'memory']).default('qdrant'),
  qdrant: z.object({
    url: z.string().default('http://localhost:6333'),
    apiKey: z.string().optional(),
    collection: z.string().default('claude-support-memory'),
  }).optional(),
  chromadb: z.object({
    path: z.string().optional(),
    host: z.string().optional(),
    port: z.number().optional(),
  }).optional(),
  embeddings: z.object({
    provider: z.enum(['openai', 'ollama', 'local']).default('openai'),
    model: z.string().default('text-embedding-3-small'),
    dimensions: z.number().optional(),
  }).default({}),
});

const SearchConfigSchema = z.object({
  codePaths: z.array(z.string()).default([]),
  docPaths: z.array(z.string()).default(['**/CLAUDE.md', '**/README.md']),
  excludePatterns: z.array(z.string()).default(['**/node_modules/**', '**/.git/**']),
  indexOnStart: z.boolean().default(true),
});

const ContextSourceSchema = z.object({
  name: z.string(),
  priority: z.number().default(1),
  enabled: z.boolean().default(true),
  paths: z.array(z.string()).optional(),
  apiKey: z.string().optional(),
  url: z.string().optional(),
});

const ContextConfigSchema = z.object({
  sources: z.array(ContextSourceSchema).default([]),
  maxTokens: z.number().default(200000),
  similarityThreshold: z.number().default(0.75),
  deduplication: z.boolean().default(true),
  cache: z.object({
    enabled: z.boolean().default(true),
    ttl: z.number().default(3600),
    maxSize: z.number().default(500), // MB
  }).default({}),
});

const ProviderConfigSchema = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  organization: z.string().optional(),
});

const ModelEntrySchema = z.object({
  provider: z.string(),
  model: z.string(),
  weight: z.number().default(1),
});

const MultiplexerConfigSchema = z.object({
  primary: z.array(ModelEntrySchema).default([]),
  fallback: z.array(ModelEntrySchema).default([]),
  retryDelay: z.number().default(1000),
  maxRetries: z.number().default(3),
});

const LoggingConfigSchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  format: z.enum(['json', 'pretty']).default('pretty'),
  file: z.string().optional(),
});

export const ConfigSchema = z.object({
  memory: MemoryConfigSchema.default({}),
  search: SearchConfigSchema.default({}),
  context: ContextConfigSchema.default({}),
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  multiplexer: MultiplexerConfigSchema.default({}),
  logging: LoggingConfigSchema.default({}),
});

export type Config = z.infer<typeof ConfigSchema>;
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;
export type SearchConfig = z.infer<typeof SearchConfigSchema>;
export type ContextConfig = z.infer<typeof ContextConfigSchema>;
export type MultiplexerConfig = z.infer<typeof MultiplexerConfigSchema>;
export type LoggingConfig = z.infer<typeof LoggingConfigSchema>;

// ============================================================================
// Configuration Loading
// ============================================================================

const CONFIG_FILE_NAMES = [
  'claude-support.config.yaml',
  'claude-support.config.yml',
  'claude-support.config.json',
  '.claude-support.yaml',
  '.claude-support.yml',
  '.claude-support.json',
];

let cachedConfig: Config | null = null;
let configPath: string | null = null;

/**
 * Find configuration file in current directory and parent directories
 */
function findConfigFile(startDir: string = process.cwd()): string | null {
  let currentDir = startDir;

  while (currentDir !== dirname(currentDir)) {
    for (const fileName of CONFIG_FILE_NAMES) {
      const filePath = resolve(currentDir, fileName);
      if (existsSync(filePath)) {
        return filePath;
      }
    }
    currentDir = dirname(currentDir);
  }

  return null;
}

/**
 * Expand environment variables in config values
 */
function expandEnvVars(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\$\{([^}]+)\}/g, (_, varName) => {
      return process.env[varName] || '';
    });
  }

  if (Array.isArray(obj)) {
    return obj.map(expandEnvVars);
  }

  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = expandEnvVars(value);
    }
    return result;
  }

  return obj;
}

/**
 * Load configuration from file
 */
export function loadConfig(customPath?: string): Config {
  if (cachedConfig && !customPath) {
    return cachedConfig;
  }

  const filePath = customPath || findConfigFile();

  if (!filePath) {
    // Return default config if no file found
    cachedConfig = ConfigSchema.parse({});
    return cachedConfig;
  }

  configPath = filePath;

  const content = readFileSync(filePath, 'utf-8');
  let rawConfig: unknown;

  if (filePath.endsWith('.json')) {
    rawConfig = JSON.parse(content);
  } else {
    rawConfig = parseYaml(content);
  }

  // Expand environment variables
  const expandedConfig = expandEnvVars(rawConfig);

  // Validate and parse
  cachedConfig = ConfigSchema.parse(expandedConfig);
  return cachedConfig;
}

/**
 * Get current configuration (loads if not cached)
 */
export function getConfig(): Config {
  if (!cachedConfig) {
    return loadConfig();
  }
  return cachedConfig;
}

/**
 * Get a specific section of the configuration
 */
export function getConfigSection<K extends keyof Config>(section: K): Config[K] {
  const config = getConfig();
  return config[section];
}

/**
 * Save configuration to file
 */
export function saveConfig(config: Config, path?: string): void {
  const targetPath = path || configPath || resolve(process.cwd(), 'claude-support.config.yaml');

  const content = stringifyYaml(config, {
    indent: 2,
    lineWidth: 0,
  });

  writeFileSync(targetPath, content, 'utf-8');
  cachedConfig = config;
  configPath = targetPath;
}

/**
 * Reset configuration cache
 */
export function resetConfig(): void {
  cachedConfig = null;
  configPath = null;
}

/**
 * Create default configuration file
 */
export function createDefaultConfig(path?: string): void {
  const defaultConfig: Config = ConfigSchema.parse({
    memory: {
      backend: 'qdrant',
      qdrant: {
        url: 'http://localhost:6333',
        collection: 'claude-support-memory',
      },
      embeddings: {
        provider: 'openai',
        model: 'text-embedding-3-small',
      },
    },
    search: {
      codePaths: [],
      docPaths: ['**/CLAUDE.md', '**/README.md', '**/docs/**/*.md'],
    },
    context: {
      sources: [
        { name: 'local', priority: 1, paths: ['**/CLAUDE.md', '**/docs/**/*.md'] },
        { name: 'memory', priority: 2 },
      ],
      maxTokens: 200000,
    },
    providers: {
      openai: { apiKey: '${OPENAI_API_KEY}' },
      anthropic: { apiKey: '${ANTHROPIC_API_KEY}' },
      ollama: { baseUrl: 'http://localhost:11434' },
    },
    multiplexer: {
      primary: [
        { provider: 'anthropic', model: 'claude-sonnet-4-20250514', weight: 5 },
        { provider: 'openai', model: 'gpt-4.1', weight: 3 },
      ],
      fallback: [
        { provider: 'ollama', model: 'llama3', weight: 1 },
      ],
    },
    logging: {
      level: 'info',
      format: 'pretty',
    },
  });

  saveConfig(defaultConfig, path);
}
