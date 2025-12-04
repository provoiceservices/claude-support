/**
 * Logger for claude-support with MCP-compatible output
 */

import { getConfigSection } from './config.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  context?: string;
  data?: unknown;
}

class Logger {
  private context?: string;
  private minLevel: LogLevel;
  private format: 'json' | 'pretty';

  constructor(context?: string) {
    this.context = context;
    const config = getConfigSection('logging');
    this.minLevel = config.level;
    this.format = config.format;
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVELS[level] >= LOG_LEVELS[this.minLevel];
  }

  private formatEntry(entry: LogEntry): string {
    if (this.format === 'json') {
      return JSON.stringify(entry);
    }

    // Pretty format
    const time = entry.timestamp.split('T')[1]?.replace('Z', '') || entry.timestamp;
    const levelStr = entry.level.toUpperCase().padEnd(5);
    const contextStr = entry.context ? `[${entry.context}] ` : '';
    let output = `${time} ${levelStr} ${contextStr}${entry.message}`;

    if (entry.data !== undefined) {
      if (typeof entry.data === 'object') {
        output += '\n' + JSON.stringify(entry.data, null, 2);
      } else {
        output += ` ${entry.data}`;
      }
    }

    return output;
  }

  private log(level: LogLevel, message: string, data?: unknown): void {
    if (!this.shouldLog(level)) return;

    const entry: LogEntry = {
      level,
      message,
      timestamp: new Date().toISOString(),
      context: this.context,
      data,
    };

    const output = this.formatEntry(entry);

    // Use stderr for logging (MCP uses stdout for protocol)
    if (level === 'error') {
      console.error(output);
    } else {
      console.error(output);
    }
  }

  debug(message: string, data?: unknown): void {
    this.log('debug', message, data);
  }

  info(message: string, data?: unknown): void {
    this.log('info', message, data);
  }

  warn(message: string, data?: unknown): void {
    this.log('warn', message, data);
  }

  error(message: string, data?: unknown): void {
    this.log('error', message, data);
  }

  child(context: string): Logger {
    const childContext = this.context ? `${this.context}:${context}` : context;
    return new Logger(childContext);
  }

  setLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  setFormat(format: 'json' | 'pretty'): void {
    this.format = format;
  }
}

// Default logger instance
export const logger = new Logger();

/**
 * Create a logger with context
 */
export function createLogger(context: string): Logger {
  return new Logger(context);
}

export { Logger };
