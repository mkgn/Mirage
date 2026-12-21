import { parse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';

// Handle Babel CJS/ESM interop cleanly in Bun and Node
const traverse = (traverseModule as any).default ?? traverseModule;
const generate = (generateModule as any).default ?? generateModule;

export class TsStripUnsupportedError extends Error {
  readonly nodeType: string;
  readonly line?: number;
  readonly column?: number;

  constructor(nodeType: string, loc?: t.SourceLocation | null) {
    const pos = loc ? ` at ${loc.start.line}:${loc.start.column}` : '';
    super(
      `Unsupported runtime-emitting TypeScript construct "${nodeType}"${pos}. ` +
        `Replace enums, namespaces, and parameter properties with standard ES syntax before protection.`
    );
    this.name = 'TsStripUnsupportedError';
    this.nodeType = nodeType;
    this.line = loc?.start.line;
    this.column = loc?.start.column;
  }
}

/**
 * Strip TypeScript type-only syntax from a Babel AST in-place.
 * Throws `TsStripUnsupportedError` on runtime-emitting TS constructs (`enum`, `namespace`, parameter properties).
 */
export function stripTypeScriptAst(ast: t.File): t.File {
  traverse(ast, {
    // Reject runtime-emitting TS constructs cleanly instead of emitting broken JS
    TSEnumDeclaration(path: NodePath<t.TSEnumDeclaration>) {
      throw new TsStripUnsupportedError('TSEnumDeclaration', path.node.loc);
    },
    TSModuleDeclaration(path: NodePath<t.TSModuleDeclaration>) {
      throw new TsStripUnsupportedError('TSModuleDeclaration', path.node.loc);
    },
    TSParameterProperty(path: NodePath<t.TSParameterProperty>) {
      throw new TsStripUnsupportedError('TSParameterProperty', path.node.loc);
    },

    // Remove type-only declarations
    TSTypeAliasDeclaration(path: NodePath<t.TSTypeAliasDeclaration>) {
      path.remove();
    },
    TSInterfaceDeclaration(path: NodePath<t.TSInterfaceDeclaration>) {
      path.remove();
    },
    TSDeclareFunction(path: NodePath<t.TSDeclareFunction>) {
      path.remove();
    },

    // Handle `import type ...` and inline `import { type Foo, bar } from ...`
    ImportDeclaration(path: NodePath<t.ImportDeclaration>) {
      if (path.node.importKind === 'type') {
        path.remove();
        return;
      }
      if (path.node.specifiers.length > 0) {
        const valueSpecifiers = path.node.specifiers.filter(
          (s) => !(t.isImportSpecifier(s) && s.importKind === 'type')
        );
        if (valueSpecifiers.length === 0) {
          path.remove();
          return;
        }
        path.node.specifiers = valueSpecifiers;
      }
    },

    // Handle `export type ...` and inline `export { type Foo, bar }`
    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      if (path.node.exportKind === 'type') {
        path.remove();
        return;
      }
      if (path.node.specifiers.length > 0 && !path.node.declaration) {
        const valueSpecifiers = path.node.specifiers.filter(
          (s) => !(t.isExportSpecifier(s) && s.exportKind === 'type')
        );
        if (valueSpecifiers.length === 0) {
          path.remove();
          return;
        }
        path.node.specifiers = valueSpecifiers;
      }
    },
    ExportAllDeclaration(path: NodePath<t.ExportAllDeclaration>) {
      if (path.node.exportKind === 'type') {
        path.remove();
      }
    },

    // Unwrap type-assertion / satisfies / non-null expressions
    TSAsExpression: {
      exit(path: NodePath<t.TSAsExpression>) {
        path.replaceWith(path.node.expression);
      },
    },
    TSSatisfiesExpression: {
      exit(path: NodePath<t.TSSatisfiesExpression>) {
        path.replaceWith(path.node.expression);
      },
    },
    TSNonNullExpression: {
      exit(path: NodePath<t.TSNonNullExpression>) {
        path.replaceWith(path.node.expression);
      },
    },
    TSTypeAssertion: {
      exit(path: NodePath<t.TSTypeAssertion>) {
        path.replaceWith(path.node.expression);
      },
    },
    TSInstantiationExpression: {
      exit(path: NodePath<t.TSInstantiationExpression>) {
        path.replaceWith(path.node.expression);
      },
    },

    // Strip annotations & generics on identifiers, patterns, functions, calls, classes
    Identifier(path: NodePath<t.Identifier>) {
      if (path.node.typeAnnotation) path.node.typeAnnotation = null;
      if (path.node.optional) path.node.optional = false;
    },
    RestElement(path: NodePath<t.RestElement>) {
      if (path.node.typeAnnotation) path.node.typeAnnotation = null;
    },
    ObjectPattern(path: NodePath<t.ObjectPattern>) {
      if (path.node.typeAnnotation) path.node.typeAnnotation = null;
    },
    ArrayPattern(path: NodePath<t.ArrayPattern>) {
      if (path.node.typeAnnotation) path.node.typeAnnotation = null;
    },
    Function(path: NodePath<t.Function>) {
      const node = path.node as t.Function & {
        returnType?: t.TypeAnnotation | t.TSTypeAnnotation | t.Noop | null;
        typeParameters?: t.TypeParameterDeclaration | t.TSTypeParameterDeclaration | t.Noop | null;
      };
      if (node.returnType) node.returnType = null;
      if (node.typeParameters) node.typeParameters = null;
      // Strip TS `this: Type` fake first parameter
      if (
        node.params.length > 0 &&
        t.isIdentifier(node.params[0]) &&
        node.params[0].name === 'this'
      ) {
        node.params.shift();
      }
    },
    CallExpression(path: NodePath<t.CallExpression>) {
      if (path.node.typeParameters) path.node.typeParameters = null;
    },
    NewExpression(path: NodePath<t.NewExpression>) {
      if (path.node.typeParameters) path.node.typeParameters = null;
    },
    ClassDeclaration(path: NodePath<t.ClassDeclaration>) {
      if (path.node.typeParameters) path.node.typeParameters = null;
      if (path.node.superTypeParameters) path.node.superTypeParameters = null;
      if (path.node.implements) path.node.implements = null;
      if (path.node.abstract) path.node.abstract = false;
    },
    ClassExpression(path: NodePath<t.ClassExpression>) {
      if (path.node.typeParameters) path.node.typeParameters = null;
      if (path.node.superTypeParameters) path.node.superTypeParameters = null;
      if (path.node.implements) path.node.implements = null;
    },
    ClassProperty(path: NodePath<t.ClassProperty>) {
      if (path.node.typeAnnotation) path.node.typeAnnotation = null;
      if (path.node.accessibility) path.node.accessibility = null;
      if (path.node.readonly) path.node.readonly = false;
      if (path.node.optional) path.node.optional = false;
      if (path.node.definite) path.node.definite = false;
      if (path.node.override) path.node.override = false;
      if (path.node.declare) path.remove();
    },
    ClassMethod(path: NodePath<t.ClassMethod>) {
      if (path.node.accessibility) path.node.accessibility = null;
      if (path.node.override) path.node.override = false;
    },
  });

  return ast;
}

/**
 * Convenience wrapper: parse TypeScript source, strip type annotations, and emit clean ESNext JS.
 */
export function stripTypeScript(source: string): string {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: ['typescript'],
  });
  stripTypeScriptAst(ast);
  const output = generate(ast, { comments: true, concise: false });
  return output.code;
}
