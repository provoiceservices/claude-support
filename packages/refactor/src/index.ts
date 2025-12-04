/**
 * @claude-support/refactor
 *
 * Code intelligence and refactoring using tree-sitter.
 * Provides AST parsing, symbol extraction, and refactoring operations.
 */

import Parser from 'tree-sitter';
import * as path from 'path';
import * as fs from 'fs/promises';
import { createLogger } from '@claude-support/core';

const logger = createLogger('refactor');

// ============================================================================
// Types
// ============================================================================

export type SupportedLanguage = 'typescript' | 'javascript' | 'python' | 'go' | 'rust' | 'csharp';

export interface Symbol {
  name: string;
  kind: SymbolKind;
  range: Range;
  children?: Symbol[];
  signature?: string;
  documentation?: string;
}

export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'variable'
  | 'constant'
  | 'import'
  | 'export'
  | 'module'
  | 'property'
  | 'parameter';

export interface Range {
  start: Position;
  end: Position;
}

export interface Position {
  line: number;
  column: number;
}

export interface Reference {
  symbol: string;
  kind: SymbolKind;
  location: Range;
  filePath?: string;
}

export interface ParseResult {
  language: SupportedLanguage;
  symbols: Symbol[];
  imports: string[];
  exports: string[];
  errors: ParseError[];
}

export interface ParseError {
  message: string;
  range: Range;
}

export interface RefactorEdit {
  range: Range;
  newText: string;
}

// ============================================================================
// Language Registry
// ============================================================================

interface LanguageConfig {
  extensions: string[];
  parser: () => Promise<unknown>;
  queries: {
    symbols?: string;
    imports?: string;
    exports?: string;
  };
}

const languageConfigs: Record<SupportedLanguage, LanguageConfig> = {
  typescript: {
    extensions: ['.ts', '.tsx'],
    parser: async () => {
      const TypeScript = await import('tree-sitter-typescript');
      return TypeScript.default.typescript;
    },
    queries: {
      symbols: `
        (function_declaration name: (identifier) @name) @function
        (class_declaration name: (type_identifier) @name) @class
        (interface_declaration name: (type_identifier) @name) @interface
        (type_alias_declaration name: (type_identifier) @name) @type
        (method_definition name: (property_identifier) @name) @method
        (lexical_declaration (variable_declarator name: (identifier) @name)) @variable
      `,
      imports: `(import_statement) @import`,
      exports: `(export_statement) @export`,
    },
  },
  javascript: {
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    parser: async () => {
      const JavaScript = await import('tree-sitter-javascript');
      return JavaScript.default;
    },
    queries: {
      symbols: `
        (function_declaration name: (identifier) @name) @function
        (class_declaration name: (identifier) @name) @class
        (method_definition name: (property_identifier) @name) @method
        (variable_declaration (variable_declarator name: (identifier) @name)) @variable
      `,
      imports: `(import_statement) @import`,
      exports: `(export_statement) @export`,
    },
  },
  python: {
    extensions: ['.py', '.pyw'],
    parser: async () => {
      const Python = await import('tree-sitter-python');
      return Python.default;
    },
    queries: {
      symbols: `
        (function_definition name: (identifier) @name) @function
        (class_definition name: (identifier) @name) @class
      `,
      imports: `(import_statement) @import (import_from_statement) @import`,
      exports: ``, // Python doesn't have explicit exports
    },
  },
  go: {
    extensions: ['.go'],
    parser: async () => {
      const Go = await import('tree-sitter-go');
      return Go.default;
    },
    queries: {
      symbols: `
        (function_declaration name: (identifier) @name) @function
        (method_declaration name: (field_identifier) @name) @method
        (type_declaration (type_spec name: (type_identifier) @name)) @type
      `,
      imports: `(import_declaration) @import`,
      exports: ``, // Go uses capitalization for exports
    },
  },
  rust: {
    extensions: ['.rs'],
    parser: async () => {
      const Rust = await import('tree-sitter-rust');
      return Rust.default;
    },
    queries: {
      symbols: `
        (function_item name: (identifier) @name) @function
        (impl_item type: (type_identifier) @name) @impl
        (struct_item name: (type_identifier) @name) @struct
        (enum_item name: (type_identifier) @name) @enum
        (trait_item name: (type_identifier) @name) @trait
      `,
      imports: `(use_declaration) @import`,
      exports: `(visibility_modifier) @export`,
    },
  },
  csharp: {
    extensions: ['.cs'],
    parser: async () => {
      const CSharp = await import('tree-sitter-c-sharp');
      return CSharp.default;
    },
    queries: {
      symbols: `
        (method_declaration name: (identifier) @name) @method
        (class_declaration name: (identifier) @name) @class
        (interface_declaration name: (identifier) @name) @interface
        (struct_declaration name: (identifier) @name) @struct
        (property_declaration name: (identifier) @name) @property
      `,
      imports: `(using_directive) @import`,
      exports: ``, // C# uses access modifiers
    },
  },
};

// ============================================================================
// Code Analyzer
// ============================================================================

export class CodeAnalyzer {
  private parsers: Map<SupportedLanguage, Parser> = new Map();
  private initialized: Set<SupportedLanguage> = new Set();

  /**
   * Initialize parser for a language
   */
  private async initLanguage(language: SupportedLanguage): Promise<Parser> {
    if (this.parsers.has(language)) {
      return this.parsers.get(language)!;
    }

    const config = languageConfigs[language];
    if (!config) {
      throw new Error(`Unsupported language: ${language}`);
    }

    const parser = new Parser();
    const langModule = await config.parser();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    parser.setLanguage(langModule as any);

    this.parsers.set(language, parser);
    this.initialized.add(language);
    logger.debug(`Initialized parser for: ${language}`);

    return parser;
  }

  /**
   * Detect language from file extension
   */
  detectLanguage(filePath: string): SupportedLanguage | null {
    const ext = path.extname(filePath).toLowerCase();

    for (const [lang, config] of Object.entries(languageConfigs)) {
      if (config.extensions.includes(ext)) {
        return lang as SupportedLanguage;
      }
    }

    return null;
  }

  /**
   * Parse source code and extract symbols
   */
  async parse(source: string, language: SupportedLanguage): Promise<ParseResult> {
    const parser = await this.initLanguage(language);
    const tree = parser.parse(source);

    const symbols = this.extractSymbols(tree.rootNode, language);
    const imports = this.extractImports(tree.rootNode, source);
    const exports = this.extractExports(tree.rootNode, source);
    const errors = this.extractErrors(tree.rootNode);

    return { language, symbols, imports, exports, errors };
  }

  /**
   * Parse a file
   */
  async parseFile(filePath: string): Promise<ParseResult> {
    const language = this.detectLanguage(filePath);
    if (!language) {
      throw new Error(`Cannot detect language for: ${filePath}`);
    }

    const source = await fs.readFile(filePath, 'utf-8');
    return this.parse(source, language);
  }

  /**
   * Extract symbols from AST
   */
  private extractSymbols(node: Parser.SyntaxNode, language: SupportedLanguage): Symbol[] {
    const symbols: Symbol[] = [];

    const visit = (n: Parser.SyntaxNode) => {
      const symbol = this.nodeToSymbol(n, language);
      if (symbol) {
        // Check for children (e.g., methods in a class)
        const childSymbols: Symbol[] = [];
        for (const child of n.children) {
          const childSymbol = this.nodeToSymbol(child, language);
          if (childSymbol) {
            childSymbols.push(childSymbol);
          }
        }
        if (childSymbols.length > 0) {
          symbol.children = childSymbols;
        }
        symbols.push(symbol);
      } else {
        // Recurse into children
        for (const child of n.children) {
          visit(child);
        }
      }
    };

    visit(node);
    return symbols;
  }

  /**
   * Convert AST node to Symbol
   */
  private nodeToSymbol(node: Parser.SyntaxNode, language: SupportedLanguage): Symbol | null {
    const kind = this.getSymbolKind(node.type, language);
    if (!kind) return null;

    // Find the name node
    const nameNode = node.childForFieldName('name') ||
      node.children.find(c => c.type === 'identifier' || c.type === 'type_identifier' || c.type === 'property_identifier');

    if (!nameNode) return null;

    return {
      name: nameNode.text,
      kind,
      range: {
        start: { line: node.startPosition.row, column: node.startPosition.column },
        end: { line: node.endPosition.row, column: node.endPosition.column },
      },
      signature: this.extractSignature(node),
    };
  }

  /**
   * Map node type to symbol kind
   */
  private getSymbolKind(nodeType: string, _language: SupportedLanguage): SymbolKind | null {
    // Unified mappings for all languages (duplicates resolved to single entry)
    const mappings: Record<string, SymbolKind> = {
      // Functions
      function_declaration: 'function',
      function_definition: 'function',
      function_item: 'function',
      arrow_function: 'function',

      // Methods
      method_definition: 'method',
      method_declaration: 'method',

      // Classes
      class_declaration: 'class',
      class_definition: 'class',
      impl_item: 'class',

      // Interfaces/Traits
      interface_declaration: 'interface',
      trait_item: 'interface',

      // Types/Structs
      type_alias_declaration: 'type',
      type_declaration: 'type',
      struct_item: 'type',
      struct_declaration: 'type',
      enum_item: 'type',

      // Variables
      variable_declaration: 'variable',
      lexical_declaration: 'variable',

      // Properties
      property_declaration: 'property',

      // Imports
      import_statement: 'import',
      import_from_statement: 'import',
      import_declaration: 'import',
      use_declaration: 'import',
      using_directive: 'import',

      // Exports
      export_statement: 'export',
    };

    return mappings[nodeType] || null;
  }

  /**
   * Extract function/method signature
   */
  private extractSignature(node: Parser.SyntaxNode): string | undefined {
    // Get first line or up to opening brace
    const text = node.text;
    const braceIndex = text.indexOf('{');
    const newlineIndex = text.indexOf('\n');

    const endIndex = braceIndex >= 0 ? braceIndex :
                     newlineIndex >= 0 ? newlineIndex :
                     Math.min(text.length, 100);

    return text.slice(0, endIndex).trim();
  }

  /**
   * Extract imports
   */
  private extractImports(node: Parser.SyntaxNode, source: string): string[] {
    const imports: string[] = [];

    const visit = (n: Parser.SyntaxNode) => {
      if (n.type.includes('import') || n.type === 'using_directive' || n.type === 'use_declaration') {
        imports.push(source.slice(n.startIndex, n.endIndex));
      }
      for (const child of n.children) {
        visit(child);
      }
    };

    visit(node);
    return imports;
  }

  /**
   * Extract exports
   */
  private extractExports(node: Parser.SyntaxNode, source: string): string[] {
    const exports: string[] = [];

    const visit = (n: Parser.SyntaxNode) => {
      if (n.type.includes('export')) {
        // Extract the exported name
        const nameNode = n.childForFieldName('declaration') || n.childForFieldName('name');
        if (nameNode) {
          const text = source.slice(nameNode.startIndex, nameNode.endIndex);
          const match = text.match(/(?:function|class|interface|type|const|let|var)\s+(\w+)/);
          if (match) {
            exports.push(match[1]);
          }
        }
      }
      for (const child of n.children) {
        visit(child);
      }
    };

    visit(node);
    return exports;
  }

  /**
   * Extract parse errors
   */
  private extractErrors(node: Parser.SyntaxNode): ParseError[] {
    const errors: ParseError[] = [];

    const visit = (n: Parser.SyntaxNode) => {
      if (n.hasError) {
        errors.push({
          message: `Syntax error at ${n.type}`,
          range: {
            start: { line: n.startPosition.row, column: n.startPosition.column },
            end: { line: n.endPosition.row, column: n.endPosition.column },
          },
        });
      }
      for (const child of n.children) {
        visit(child);
      }
    };

    visit(node);
    return errors;
  }

  /**
   * Find all references to a symbol
   */
  async findReferences(source: string, language: SupportedLanguage, symbolName: string): Promise<Reference[]> {
    const parser = await this.initLanguage(language);
    const tree = parser.parse(source);
    const references: Reference[] = [];

    const visit = (node: Parser.SyntaxNode) => {
      if (node.type === 'identifier' && node.text === symbolName) {
        references.push({
          symbol: symbolName,
          kind: this.inferKindFromContext(node),
          location: {
            start: { line: node.startPosition.row, column: node.startPosition.column },
            end: { line: node.endPosition.row, column: node.endPosition.column },
          },
        });
      }
      for (const child of node.children) {
        visit(child);
      }
    };

    visit(tree.rootNode);
    return references;
  }

  /**
   * Infer symbol kind from usage context
   */
  private inferKindFromContext(node: Parser.SyntaxNode): SymbolKind {
    const parent = node.parent;
    if (!parent) return 'variable';

    if (parent.type === 'call_expression') return 'function';
    if (parent.type === 'new_expression') return 'class';
    if (parent.type === 'member_expression') return 'property';
    if (parent.type === 'type_annotation') return 'type';

    return 'variable';
  }

  /**
   * Get list of supported languages
   */
  getSupportedLanguages(): SupportedLanguage[] {
    return Object.keys(languageConfigs) as SupportedLanguage[];
  }
}

// ============================================================================
// Refactoring Operations
// ============================================================================

export class Refactor {
  private analyzer: CodeAnalyzer;

  constructor(analyzer?: CodeAnalyzer) {
    this.analyzer = analyzer ?? new CodeAnalyzer();
  }

  /**
   * Rename a symbol across a file
   */
  async renameSymbol(
    source: string,
    language: SupportedLanguage,
    oldName: string,
    newName: string
  ): Promise<{ source: string; edits: RefactorEdit[] }> {
    const references = await this.analyzer.findReferences(source, language, oldName);

    // Sort references by position (reverse order for safe replacement)
    references.sort((a, b) => {
      if (a.location.start.line !== b.location.start.line) {
        return b.location.start.line - a.location.start.line;
      }
      return b.location.start.column - a.location.start.column;
    });

    const edits: RefactorEdit[] = [];
    let result = source;
    const lines = result.split('\n');

    for (const ref of references) {
      const line = lines[ref.location.start.line];
      const before = line.slice(0, ref.location.start.column);
      const after = line.slice(ref.location.end.column);

      lines[ref.location.start.line] = before + newName + after;
      edits.push({
        range: ref.location,
        newText: newName,
      });
    }

    return { source: lines.join('\n'), edits };
  }

  /**
   * Extract a function from selected code
   */
  extractFunction(
    source: string,
    range: Range,
    functionName: string,
    language: SupportedLanguage
  ): { source: string; edits: RefactorEdit[] } {
    const lines = source.split('\n');

    // Extract the selected lines
    const selectedLines = lines.slice(range.start.line, range.end.line + 1);
    const selectedCode = selectedLines.join('\n');

    // Detect indentation
    const indent = selectedLines[0].match(/^(\s*)/)?.[1] || '';

    // Create function based on language
    let funcDef: string;
    let funcCall: string;

    switch (language) {
      case 'typescript':
      case 'javascript':
        funcDef = `${indent}function ${functionName}() {\n${selectedLines.map(l => '  ' + l).join('\n')}\n${indent}}`;
        funcCall = `${indent}${functionName}();`;
        break;
      case 'python':
        funcDef = `${indent}def ${functionName}():\n${selectedLines.map(l => '    ' + l.trim()).join('\n')}`;
        funcCall = `${indent}${functionName}()`;
        break;
      case 'go':
        funcDef = `${indent}func ${functionName}() {\n${selectedLines.map(l => '\t' + l).join('\n')}\n${indent}}`;
        funcCall = `${indent}${functionName}()`;
        break;
      case 'rust':
        funcDef = `${indent}fn ${functionName}() {\n${selectedLines.map(l => '    ' + l).join('\n')}\n${indent}}`;
        funcCall = `${indent}${functionName}();`;
        break;
      case 'csharp':
        funcDef = `${indent}private void ${functionName}()\n${indent}{\n${selectedLines.map(l => '    ' + l).join('\n')}\n${indent}}`;
        funcCall = `${indent}${functionName}();`;
        break;
      default:
        throw new Error(`Extract function not supported for: ${language}`);
    }

    // Replace selected code with function call
    const newLines = [
      ...lines.slice(0, range.start.line),
      funcCall,
      ...lines.slice(range.end.line + 1),
    ];

    // Insert function definition before the extracted location
    const insertLine = Math.max(0, range.start.line - 1);
    newLines.splice(insertLine, 0, funcDef, '');

    const edits: RefactorEdit[] = [
      { range, newText: funcCall },
      {
        range: { start: { line: insertLine, column: 0 }, end: { line: insertLine, column: 0 } },
        newText: funcDef + '\n\n',
      },
    ];

    return { source: newLines.join('\n'), edits };
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a code analyzer
 */
export function createAnalyzer(): CodeAnalyzer {
  return new CodeAnalyzer();
}

/**
 * Create a refactoring helper
 */
export function createRefactor(analyzer?: CodeAnalyzer): Refactor {
  return new Refactor(analyzer);
}
