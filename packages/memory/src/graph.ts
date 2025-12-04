/**
 * Graph memory adapter for FalkorDB/Graphiti integration
 *
 * Provides knowledge graph storage complementing vector memory.
 * Uses FalkorDB (Redis-compatible graph database) and optionally Graphiti MCP.
 */

import {
  type MemoryEntry,
  type MemoryStats,
  createLogger,
  hash,
  shortHash,
} from '@claude-support/core';

const logger = createLogger('memory:graph');

// ============================================================================
// Graph Types
// ============================================================================

export interface GraphNode {
  id: string;
  type: string;
  properties: Record<string, unknown>;
  timestamp: Date;
}

export interface GraphEdge {
  id: string;
  type: string;
  sourceId: string;
  targetId: string;
  properties?: Record<string, unknown>;
  timestamp: Date;
}

export interface GraphQuery {
  cypher: string;
  params?: Record<string, unknown>;
}

export interface GraphResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  raw?: unknown;
}

export interface GraphStoreConfig {
  host: string;
  port: number;
  graphName?: string;
  password?: string;
}

// ============================================================================
// FalkorDB Graph Store
// ============================================================================

export class FalkorDBGraphStore {
  private host: string;
  private port: number;
  private graphName: string;
  private password?: string;

  constructor(config: GraphStoreConfig) {
    this.host = config.host || 'localhost';
    this.port = config.port || 6379;
    this.graphName = config.graphName || 'knowledge';
    this.password = config.password;
  }

  /**
   * Execute a Cypher query using FalkorDB's GRAPH.QUERY command
   */
  private async execute(query: string, params?: Record<string, unknown>): Promise<unknown> {
    // Build Redis command via HTTP or native redis client
    // For simplicity, using HTTP proxy pattern
    const url = `http://${this.host}:${this.port}`;

    // Note: In production, use a proper Redis client like ioredis
    // This is a simplified HTTP interface for the graph
    const response = await fetch(`${url}/graph/${this.graphName}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.password ? { Authorization: `Bearer ${this.password}` } : {}),
      },
      body: JSON.stringify({ query, params }),
    });

    if (!response.ok) {
      throw new Error(`FalkorDB query failed: ${response.statusText}`);
    }

    return response.json();
  }

  /**
   * Create a memory node in the graph
   */
  async createMemoryNode(entry: MemoryEntry): Promise<string> {
    const nodeId = entry.id || shortHash(hash(entry.content));

    const query = `
      CREATE (m:Memory {
        id: $id,
        content: $content,
        tags: $tags,
        timestamp: $timestamp,
        hash: $hash
      })
      RETURN m.id as id
    `;

    await this.execute(query, {
      id: nodeId,
      content: entry.content,
      tags: JSON.stringify(entry.tags),
      timestamp: entry.timestamp.toISOString(),
      hash: entry.hash || hash(entry.content),
    });

    logger.debug(`Created memory node: ${nodeId}`);
    return nodeId;
  }

  /**
   * Create a relationship between two nodes
   */
  async createRelationship(
    sourceId: string,
    targetId: string,
    type: string,
    properties?: Record<string, unknown>
  ): Promise<void> {
    const query = `
      MATCH (s {id: $sourceId}), (t {id: $targetId})
      CREATE (s)-[r:${type} {created: $timestamp}]->(t)
      RETURN r
    `;

    await this.execute(query, {
      sourceId,
      targetId,
      timestamp: new Date().toISOString(),
      ...properties,
    });

    logger.debug(`Created relationship: ${sourceId} -[${type}]-> ${targetId}`);
  }

  /**
   * Find related memories via graph traversal
   */
  async findRelated(nodeId: string, depth: number = 2): Promise<GraphResult> {
    const query = `
      MATCH path = (m:Memory {id: $nodeId})-[*1..${depth}]-(related)
      RETURN nodes(path) as nodes, relationships(path) as edges
      LIMIT 50
    `;

    const result = (await this.execute(query, { nodeId })) as unknown;

    // Transform FalkorDB result to our format
    return this.transformResult(result);
  }

  /**
   * Search memories by content similarity in graph
   */
  async searchByContent(content: string, limit: number = 10): Promise<GraphNode[]> {
    // FalkorDB doesn't have native full-text search, use CONTAINS
    const query = `
      MATCH (m:Memory)
      WHERE m.content CONTAINS $searchTerm
      RETURN m
      ORDER BY m.timestamp DESC
      LIMIT $limit
    `;

    const result = (await this.execute(query, {
      searchTerm: content.toLowerCase().slice(0, 100),
      limit,
    })) as unknown;

    return this.extractNodes(result);
  }

  /**
   * Get memory graph statistics
   */
  async getStats(): Promise<{ nodeCount: number; edgeCount: number; nodeTypes: Record<string, number> }> {
    const nodeCountQuery = 'MATCH (n) RETURN COUNT(n) as count';
    const edgeCountQuery = 'MATCH ()-[r]->() RETURN COUNT(r) as count';
    const nodeTypesQuery = 'MATCH (n) RETURN labels(n) as type, COUNT(*) as count';

    const [nodeResult, edgeResult, typeResult] = await Promise.all([
      this.execute(nodeCountQuery) as Promise<{ count: number }>,
      this.execute(edgeCountQuery) as Promise<{ count: number }>,
      this.execute(nodeTypesQuery) as Promise<Array<{ type: string[]; count: number }>>,
    ]);

    const nodeTypes: Record<string, number> = {};
    if (Array.isArray(typeResult)) {
      for (const item of typeResult) {
        const typeName = item.type?.[0] || 'Unknown';
        nodeTypes[typeName] = item.count;
      }
    }

    return {
      nodeCount: (nodeResult as { count: number }).count || 0,
      edgeCount: (edgeResult as { count: number }).count || 0,
      nodeTypes,
    };
  }

  /**
   * Delete a memory node
   */
  async deleteNode(nodeId: string): Promise<void> {
    const query = 'MATCH (m:Memory {id: $nodeId}) DETACH DELETE m';
    await this.execute(query, { nodeId });
    logger.debug(`Deleted node: ${nodeId}`);
  }

  /**
   * Transform FalkorDB result to standard format
   */
  private transformResult(result: unknown): GraphResult {
    // FalkorDB returns results in a specific format
    // This is a simplified transformer
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];

    if (!result || typeof result !== 'object') {
      return { nodes, edges, raw: result };
    }

    return { nodes, edges, raw: result };
  }

  /**
   * Extract nodes from query result
   */
  private extractNodes(result: unknown): GraphNode[] {
    if (!result || !Array.isArray(result)) {
      return [];
    }

    return result.map((item: Record<string, unknown>) => ({
      id: item.id as string,
      type: 'Memory',
      properties: item,
      timestamp: new Date(item.timestamp as string),
    }));
  }
}

// ============================================================================
// Graphiti MCP Client
// ============================================================================

export interface GraphitiConfig {
  url: string;
  apiKey?: string;
}

/**
 * Client for Graphiti MCP Server
 * Provides higher-level knowledge graph operations
 */
export class GraphitiClient {
  private url: string;
  private apiKey?: string;

  constructor(config: GraphitiConfig) {
    this.url = config.url || 'http://localhost:8000';
    this.apiKey = config.apiKey;
  }

  /**
   * Add knowledge to Graphiti
   */
  async addKnowledge(content: string, metadata?: Record<string, unknown>): Promise<string> {
    const response = await fetch(`${this.url}/knowledge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ content, metadata }),
    });

    if (!response.ok) {
      throw new Error(`Graphiti add knowledge failed: ${response.statusText}`);
    }

    const result = (await response.json()) as { id: string };
    return result.id;
  }

  /**
   * Query knowledge from Graphiti
   */
  async queryKnowledge(query: string, limit: number = 10): Promise<unknown[]> {
    const response = await fetch(`${this.url}/knowledge/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ query, limit }),
    });

    if (!response.ok) {
      throw new Error(`Graphiti query failed: ${response.statusText}`);
    }

    const result = (await response.json()) as { results: unknown[] };
    return result.results;
  }

  /**
   * Get temporal context (recent knowledge updates)
   */
  async getTemporalContext(since: Date, limit: number = 50): Promise<unknown[]> {
    const response = await fetch(`${this.url}/knowledge/temporal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ since: since.toISOString(), limit }),
    });

    if (!response.ok) {
      throw new Error(`Graphiti temporal query failed: ${response.statusText}`);
    }

    const result = (await response.json()) as { results: unknown[] };
    return result.results;
  }

  /**
   * Health check
   */
  async isHealthy(): Promise<boolean> {
    try {
      const response = await fetch(`${this.url}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createGraphStore(config: GraphStoreConfig): FalkorDBGraphStore {
  return new FalkorDBGraphStore(config);
}

export function createGraphitiClient(config: GraphitiConfig): GraphitiClient {
  return new GraphitiClient(config);
}
