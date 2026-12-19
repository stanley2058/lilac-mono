import { version as compilerVersion } from "tsrs";
import {
  type BindingElement as BindingElementNode,
  type BindingName,
  type Expression,
  type Identifier,
  isBindingElement as isBindingElementNode,
  isExpression as isExpressionNode,
  isFunctionLike as isFunctionLikeNode,
  isHeritageClause,
  isOmittedExpression as isOmittedExpressionNode,
  isShorthandPropertyAssignment as isShorthandPropertyAssignmentNode,
  isTypeReferenceNode as isTypeReferenceSyntax,
  type MethodDeclaration,
  type MethodSignatureDeclaration,
  type Node,
  type ShorthandPropertyAssignment as ShorthandPropertyAssignmentNode,
  type SignatureDeclaration,
  type SourceFile,
  SyntaxKind,
  type TypeReferenceNode,
} from "tsrs/ast";
import type { DiagnosticResponse } from "tsrs/proto";
import { API, type ParsedCommandLine, type Program as CompilerProgram } from "tsrs/sync";

import { nodeAtIndex, type NodeReference, TypeChecker } from "./compiler-semantics.ts";
import { CompilerTransport } from "./compiler-transport.ts";

export * from "tsrs/ast";
export {
  isMethodSignatureDeclaration as isMethodSignature,
  isParameterDeclaration as isParameter,
  isPropertySignatureDeclaration as isPropertySignature,
  isStringLiteralLikeNode as isStringLiteralLike,
  isTypeAssertion as isTypeAssertionExpression,
} from "tsrs/ast";
export type { StringLiteralLikeNode as StringLiteralLike } from "tsrs/ast";
export type { DiagnosticResponse as Diagnostic } from "tsrs/proto";
export {
  DiagnosticCategory,
  flattenDiagnosticMessage,
  formatDiagnosticsWithColorAndContext,
  IndexKind,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  TypeFlags,
} from "tsrs/sync";
export type { ParsedCommandLine } from "tsrs/sync";
export {
  mayNarrowSymbols,
  nodeReference,
  Signature,
  Symbol,
  Type,
  TypeChecker,
} from "./compiler-semantics.ts";
export type { DeclarationSite, NodeReference } from "./compiler-semantics.ts";

export const version = compilerVersion;

export interface BindingElement extends BindingElementNode {
  readonly name: BindingName;
}

export type MethodContract = MethodDeclaration | MethodSignatureDeclaration;

export interface ShorthandPropertyAssignment extends ShorthandPropertyAssignmentNode {
  readonly name: Identifier;
}

/** TypeScript 7 represents an array-pattern hole as a binding element without a name. */
export function isBindingElement(node: Node): node is BindingElement {
  return isBindingElementNode(node) && node.name !== undefined;
}

export function isOmittedExpression(node: Node): boolean {
  return isOmittedExpressionNode(node) || (isBindingElementNode(node) && node.name === undefined);
}

export function isShorthandPropertyAssignment(node: Node): node is ShorthandPropertyAssignment {
  return isShorthandPropertyAssignmentNode(node);
}

export function isFunctionLike(node: Node | undefined): node is SignatureDeclaration {
  return isFunctionLikeNode(node) && node.kind !== SyntaxKind.JSDocSignature;
}

/** TypeScript 7 parses the operands of an interface's `extends` clause as type references. */
function isHeritageTypeReference(node: Node): boolean {
  return isTypeReferenceSyntax(node) && node.parent !== undefined && isHeritageClause(node.parent);
}

export function isTypeReferenceNode(node: Node): node is TypeReferenceNode {
  return isTypeReferenceSyntax(node) && !isHeritageTypeReference(node);
}

export function isExpression(node: Node): node is Expression {
  return isExpressionNode(node) || isHeritageTypeReference(node);
}

/**
 * Syntax names are stored in registered identities and fingerprints, so a heritage operand keeps
 * the name it had when those were recorded.
 */
export function syntaxKindName(node: Node): string {
  return isHeritageTypeReference(node)
    ? "ExpressionWithTypeArguments"
    : (SyntaxKind[node.kind] ?? "Unknown");
}

export function isDeclarationFileName(fileName: string): boolean {
  return /\.d(?:\.[^./]+)?\.[cm]?ts$/u.test(fileName);
}

export function forEachChild<Result>(
  node: Node,
  visit: (child: Node) => Result | undefined,
): Result | undefined {
  return node.forEachChild(visit as (child: Node) => Result);
}

export class Program {
  readonly #program: CompilerProgram;
  readonly #checker: TypeChecker;
  readonly #rootFileNames: readonly string[];
  #fileNames: readonly string[] | undefined;

  constructor(program: CompilerProgram, checker: TypeChecker, rootFileNames: readonly string[]) {
    this.#rootFileNames = rootFileNames;
    this.#program = program;
    this.#checker = checker;
  }

  getTypeChecker(): TypeChecker {
    return this.#checker;
  }

  getCompilerOptions(): ReturnType<CompilerProgram["getCompilerOptions"]> {
    return this.#program.getCompilerOptions();
  }

  getRootFileNames(): readonly string[] {
    return this.#rootFileNames;
  }

  getSourceFileNames(): readonly string[] {
    this.#fileNames ??= this.#program.getSourceFileNames();
    return this.#fileNames;
  }

  getSourceFile(fileName: string): SourceFile | undefined {
    return this.#program.getSourceFile(fileName);
  }

  getSourceFiles(fileNames: readonly string[]): readonly SourceFile[] {
    return fileNames.map((fileName) => {
      const file = this.getSourceFile(fileName);
      if (!file) throw new Error(`Source file '${fileName}' is not in the program.`);
      return file;
    });
  }

  getNode({ fileName, index }: NodeReference): Node {
    const sourceFile = this.getSourceFile(fileName);
    if (!sourceFile) throw new Error(`Source file '${fileName}' is not in the program.`);
    return nodeAtIndex(sourceFile, index);
  }

  getConfigFileParsingDiagnostics(): readonly DiagnosticResponse[] {
    return this.#program.getConfigFileParsingDiagnostics();
  }

  getOptionsDiagnostics(): readonly DiagnosticResponse[] {
    return this.#program.getProgramDiagnostics();
  }

  getSyntacticDiagnostics(fileNames: readonly string[]): readonly DiagnosticResponse[] {
    return this.#program.getSyntacticDiagnostics(fileNames);
  }

  getSuggestionDiagnostics(fileNames: readonly string[]): readonly DiagnosticResponse[] {
    return this.#program.getSuggestionDiagnostics(fileNames);
  }
}

/** One TypeScript server and the programs opened in it. */
export class Compiler {
  readonly #transport: CompilerTransport;
  readonly #api: API;

  constructor(cwd: string) {
    this.#transport = new CompilerTransport(cwd);
    this.#api = new API({ transport: this.#transport });
  }

  parseConfigFile(fileName: string): ParsedCommandLine {
    return this.#api.parseConfigFile(fileName);
  }

  createProgram(rootFiles: readonly string[], options: ParsedCommandLine["options"]): Program {
    const snapshot = this.#api.createSnapshot({
      createPrograms: [{ rootFiles, compilerOptions: options }],
    });
    const [program] = snapshot.operation.createdPrograms;
    return new Program(program, new TypeChecker(this.#transport, snapshot.id, program), rootFiles);
  }

  createSourceFile(fileName: string, text: string): SourceFile {
    return this.#api.createSourceFile(fileName, text).sourceFile;
  }

  close(): void {
    this.#api.close();
  }
}
