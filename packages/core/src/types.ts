/**
 * Core types for claude-support platform
 */

// ============================================================================
// Memory Types
// ============================================================================

export interface MemoryEntry {
  id: string;
  content: string;
  embedding?: number[];
  metadata: Record<string, unknown>;
  tags: string[];
  timestamp: Date;
  hash?: string;
}

export interface MemoryStoreOptions {
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface MemoryRetrieveOptions {
  limit?: number;
  threshold?: number;
  tags?: string[];
  timeRange?: {
    start?: Date;
    end?: Date;
  };
  includeEmbeddings?: boolean;
}

export interface MemorySearchResult {
  entries: MemoryEntry[];
  scores: number[];
  total: number;
}

export interface MemorySearchOptions {
  query?: string;
  tags?: string[];
  limit?: number;
  offset?: number;
}

export interface MemoryStore {
  store(content: string, options?: MemoryStoreOptions): Promise<string>;
  retrieve(query: string, options?: MemoryRetrieveOptions): Promise<MemorySearchResult>;
  recall(timeExpression: string, options?: MemoryRetrieveOptions): Promise<MemorySearchResult>;
  search(options: MemorySearchOptions): Promise<MemorySearchResult>;
  delete(id: string): Promise<void>;
  deleteByTags(tags: string[]): Promise<number>;
  getStats(): Promise<MemoryStats>;
}

export interface MemoryStats {
  totalEntries: number;
  totalSize: number;
  tagCounts: Record<string, number>;
  oldestEntry?: Date;
  newestEntry?: Date;
}

// ============================================================================
// Search Types
// ============================================================================

export interface SearchDocument {
  id: string;
  content: string;
  title?: string;
  path?: string;
  type?: 'code' | 'markdown' | 'text' | 'api';
  language?: string;
  metadata?: Record<string, unknown>;
}

export interface SearchOptions {
  limit?: number;
  threshold?: number;
  types?: SearchDocument['type'][];
  languages?: string[];
  paths?: string[];
  includeContent?: boolean;
}

export interface SearchResult {
  document: SearchDocument;
  score: number;
  highlights?: string[];
}

export interface SearchEngine {
  index(doc: SearchDocument): Promise<void>;
  indexBatch(docs: SearchDocument[]): Promise<void>;
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
  similarTo(embedding: number[], options?: SearchOptions): Promise<SearchResult[]>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

// ============================================================================
// LLM / Multiplexer Types
// ============================================================================

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LLMRequest {
  messages: LLMMessage[];
  model?: string;
  provider?: string;
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: ToolDefinition[];
}

export interface LLMResponse {
  id: string;
  model: string;
  provider: string;
  message: LLMMessage;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface LLMStreamChunk {
  id: string;
  model: string;
  delta: Partial<LLMMessage>;
  finish_reason?: string;
}

export interface ModelConfig {
  provider: string;
  model: string;
  weight: number;
  apiKey?: string;
  baseUrl?: string;
}

export interface MultiplexerStats {
  [modelName: string]: {
    success: number;
    rateLimited: number;
    failed: number;
    totalTokens: number;
  };
}

// ============================================================================
// Context Types
// ============================================================================

export interface ContextChunk {
  id: string;
  content: string;
  source: string;
  path?: string;
  url?: string;
  section?: string;
  lineNumbers?: { start: number; end: number };
  relevance: number;
  tokens?: number;
}

export interface ContextSource {
  name: string;
  priority: number;
  search(query: string, limit?: number): Promise<ContextChunk[]>;
  read?(url: string): Promise<string>;
}

export interface AssembledContext {
  chunks: ContextChunk[];
  totalTokens: number;
  sources: string[];
  query: string;
}

export interface ContextAssemblyOptions {
  maxTokens?: number;
  sources?: string[];
  minRelevance?: number;
  deduplication?: boolean;
}

// ============================================================================
// Assistant Types
// ============================================================================

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Tool {
  definition: ToolDefinition;
  execute(input: Record<string, unknown>): Promise<unknown>;
}

export interface AssistantConfig {
  name: string;
  description?: string;
  systemPrompt: string;
  tools?: Tool[];
  model?: ModelConfig;
  memory?: MemoryStore;
  maxTurns?: number;
}

export interface AssistantEvent {
  type: 'message' | 'tool_call' | 'tool_result' | 'error' | 'done';
  data: unknown;
  timestamp: Date;
}

export interface Assistant {
  config: AssistantConfig;
  run(input: string): AsyncIterable<AssistantEvent>;
  spawn(childConfig: AssistantConfig): Promise<Assistant>;
  getHistory(): LLMMessage[];
}

// ============================================================================
// MCP Types
// ============================================================================

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface MCPResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface MCPServerConfig {
  name: string;
  version: string;
  description?: string;
  tools?: MCPTool[];
  resources?: MCPResource[];
  transport: 'stdio' | 'http';
  port?: number;
}

// ============================================================================
// Refactor Types
// ============================================================================

export interface CodeLocation {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

export interface CodeSymbol {
  name: string;
  kind: 'function' | 'class' | 'method' | 'variable' | 'interface' | 'type' | 'import';
  location: CodeLocation;
  documentation?: string;
  signature?: string;
}

export interface RefactorAction {
  type: 'rename' | 'extract' | 'inline' | 'move' | 'delete';
  target: CodeLocation;
  newName?: string;
  destination?: string;
}

export interface RefactorResult {
  success: boolean;
  changes: FileChange[];
  errors?: string[];
}

export interface FileChange {
  path: string;
  content: string;
  diff?: string;
}

// ============================================================================
// Embedding Types
// ============================================================================

export interface EmbeddingProvider {
  name: string;
  dimensions: number;
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}

export interface EmbeddingConfig {
  provider: 'openai' | 'ollama' | 'local';
  model: string;
  apiKey?: string;
  baseUrl?: string;
  dimensions?: number;
}
