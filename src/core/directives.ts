import type * as t from '@babel/types';

export type Level1Module = 'mangle' | 'strings' | 'deadcode';
export type Level2Module = 'poison' | 'carrier' | 'vm' | 'entangle';
export type ProtectModule = Level1Module | Level2Module;

export interface ProtectDirective {
  level: 1 | 2;
  modules: ProtectModule[];
  raw: string;
}

const LEVEL1_DEFAULT_MODULES: readonly Level1Module[] = ['mangle', 'strings', 'deadcode'];
const LEVEL2_DEFAULT_MODULES: readonly Level2Module[] = ['poison', 'carrier', 'vm', 'entangle'];

const VALID_LEVEL1_MODULES = new Set<string>(LEVEL1_DEFAULT_MODULES);
const VALID_LEVEL2_MODULES = new Set<string>(LEVEL2_DEFAULT_MODULES);

const DIRECTIVE_REGEX = /@protect(?::level([12])(?:\(([^)]*)\))?)?(?!\w)/;
const FILE_DIRECTIVE_REGEX = /@protect:file(?::level([12])(?:\(([^)]*)\))?)?(?!\w)/;

/**
 * Parse a single comment's value for an inline `@protect` directive.
 *
 * Supported forms:
 * - `@protect` -> uses `defaultLevel` and its default modules
 * - `@protect:level1` / `@protect:level1(mangle, strings)`
 * - `@protect:level2` / `@protect:level2(poison, carrier, vm, entangle)`
 */
export function parseProtectComment(
  commentValue: string,
  defaultLevel: 1 | 2 = 2
): ProtectDirective | null {
  const match = DIRECTIVE_REGEX.exec(commentValue);
  if (!match) return null;

  const levelStr = match[1];
  const modulesStr = match[2];
  const level: 1 | 2 = levelStr ? (Number(levelStr) as 1 | 2) : defaultLevel;

  if (!modulesStr || modulesStr.trim().length === 0) {
    return {
      level,
      modules: level === 1 ? [...LEVEL1_DEFAULT_MODULES] : [...LEVEL2_DEFAULT_MODULES],
      raw: match[0],
    };
  }

  const parsed = modulesStr
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .filter(Boolean);

  const validSet = level === 1 ? VALID_LEVEL1_MODULES : VALID_LEVEL2_MODULES;
  const unknown = parsed.filter((m) => !validSet.has(m));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid @protect:level${level} module(s): ${unknown.join(', ')}. Allowed: ${[...validSet].join(', ')}`
    );
  }

  // Deduplicate while preserving order
  const unique = Array.from(new Set(parsed)) as ProtectModule[];

  return {
    level,
    modules: unique,
    raw: match[0],
  };
}

/**
 * Inspect a Babel AST node's leading comments for a `@protect` directive.
 */
export function getProtectDirective(
  node: t.Node,
  defaultLevel: 1 | 2 = 2
): ProtectDirective | null {
  const comments = node.leadingComments;
  if (!comments || comments.length === 0) return null;

  for (const comment of comments) {
    const parsed = parseProtectComment(comment.value, defaultLevel);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Check whether a parsed directive enables a specific protection module.
 */
export function directiveHasModule(
  directive: ProtectDirective | null,
  mod: ProtectModule
): boolean {
  if (!directive) return false;
  return directive.modules.includes(mod);
}

/**
 * Inspect top-of-file comments for a file-wide pragma such as:
 * `/* @protect:file:level1 *\/` or `/* @protect:file:level2(poison) *\/`.
 */
export function getFileProtectDirective(
  ast: t.File,
  defaultLevel: 1 | 2 = 2
): ProtectDirective | null {
  const firstComments = ast.program.body[0]?.leadingComments ?? ast.comments ?? [];
  for (const comment of firstComments) {
    const match = FILE_DIRECTIVE_REGEX.exec(comment.value);
    if (match) {
      const synthetic = match[0].replace('@protect:file', '@protect');
      return parseProtectComment(synthetic, defaultLevel);
    }
  }
  return null;
}

/**
 * Remove only `@protect*` leading comments from an AST node, preserving unrelated comments.
 */
export function stripProtectComments(node: t.Node): void {
  if (!node.leadingComments || node.leadingComments.length === 0) return;
  const remaining = node.leadingComments.filter(
    (c) => !DIRECTIVE_REGEX.test(c.value) && !FILE_DIRECTIVE_REGEX.test(c.value)
  );
  node.leadingComments = remaining.length > 0 ? remaining : null;
}
