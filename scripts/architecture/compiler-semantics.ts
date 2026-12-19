import {
  type Declaration as DeclarationNode,
  isElementAccessExpression,
  isIdentifier,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isSetAccessorDeclaration,
  type Node,
  type SignatureDeclaration,
  type SourceFile,
  SyntaxKind,
} from "tsrs/ast";
import type {
  BatchRequestsResponse,
  CompactSymbolReference,
  IndexInfoResponse,
  SignatureResponse,
  SourceFileDescriptor,
  SymbolResponse,
  TypePredicateResponse,
  TypeResponse,
} from "tsrs/proto";
import {
  type IndexKind,
  ObjectFlags,
  type Program as CompilerProgram,
  SignatureKind,
  TypeFlags,
} from "tsrs/sync";

import type { CompilerTransport } from "./compiler-transport.ts";

/**
 * Members the tsrs client keeps internal. Raw requests need them, so every use goes through the
 * checked accessors below, and the exact tsrs version is pinned in package.json.
 */
interface RemoteNodeInternals {
  readonly index?: unknown;
}

interface RemoteSourceFileInternals {
  readonly handleFileKey?: unknown;
  readonly getOrCreateNodeAtIndex?: (index: number) => Node;
}

interface ProgramInternals {
  readonly project?: { readonly handle?: unknown };
}

function nodeRequestHandle(node: Node): string {
  const { index } = node as unknown as RemoteNodeInternals;
  const { handleFileKey } = node.getSourceFile() as unknown as RemoteSourceFileInternals;
  if (typeof index !== "number" || typeof handleFileKey !== "string") {
    throw new Error("tsrs no longer exposes the node identity that checker requests need.");
  }
  return `${index}.${handleFileKey}`;
}

export function nodeAtIndex(sourceFile: SourceFile, index: number): Node {
  const internals = sourceFile as unknown as RemoteSourceFileInternals;
  if (!internals.getOrCreateNodeAtIndex) {
    throw new Error("tsrs no longer exposes node lookup by index.");
  }
  return internals.getOrCreateNodeAtIndex(index);
}

function nodeRole(node: Node): number {
  const { parent } = node;
  if ("name" in parent && parent.name === node) return 1;
  if ("expression" in parent && parent.expression === node) return 2;
  return 0;
}

class NodeRoles {
  readonly #byKind = new Map<SyntaxKind, Node[]>();
  readonly #positions = new Map<Node, number>();

  constructor(sourceFile: SourceFile) {
    const visit = (node: Node): void => {
      let nodes = this.#byKind.get(node.kind);
      if (!nodes) {
        nodes = [];
        this.#byKind.set(node.kind, nodes);
      }
      this.#positions.set(node, nodes.push(node) - 1);
      node.forEachChild(visit);
    };
    sourceFile.forEachChild(visit);
  }

  after(node: Node, count: number, wanted: (node: Node) => boolean): readonly Node[] {
    const position = this.#positions.get(node);
    const nodes = this.#byKind.get(node.kind);
    if (position === undefined || !nodes) return [];
    const parentKind = node.parent.kind;
    const role = nodeRole(node);
    const found: Node[] = [];
    for (let index = position + 1; index < nodes.length && found.length < count; index += 1) {
      const candidate = nodes[index];
      if (
        candidate?.parent.kind === parentKind &&
        nodeRole(candidate) === role &&
        wanted(candidate)
      ) {
        found.push(candidate);
      }
    }
    return found;
  }
}

/** Names a node in any program that contains the same version of its file. */
export interface NodeReference {
  readonly fileName: string;
  readonly index: number;
}

export function nodeReference(node: Node): NodeReference {
  const { index } = node as unknown as RemoteNodeInternals;
  if (typeof index !== "number") {
    throw new Error("tsrs no longer exposes the node identity that partitions exchange.");
  }
  return { fileName: node.getSourceFile().fileName, index };
}

/** A declaration whose file is parsed only when a rule needs its syntax tree. */
export class DeclarationSite {
  readonly kind: SyntaxKind;
  readonly path: string;
  readonly #index: number;
  readonly #program: CompilerProgram;
  #node: Node | undefined;

  constructor(handle: string, program: CompilerProgram) {
    const match = /^(\d+)\.(\d+)\.#\d+\.(.+)$/su.exec(handle);
    if (!match) throw new Error(`TypeScript server sent an invalid node handle '${handle}'.`);
    this.#index = Number(match[1]);
    this.kind = Number(match[2]) as SyntaxKind;
    this.path = match[3] ?? "";
    this.#program = program;
  }

  get node(): Node {
    if (this.#node) return this.#node;
    const sourceFile = this.#program.getSourceFileByPath(
      this.path as Parameters<CompilerProgram["getSourceFileByPath"]>[0],
    );
    if (!sourceFile) throw new Error(`Declaration file '${this.path}' is not in the program.`);
    this.#node = nodeAtIndex(sourceFile, this.#index);
    return this.#node;
  }
}

export class Symbol {
  readonly name: string;
  readonly flags: number;
  readonly sites: readonly DeclarationSite[];
  readonly reference: string;
  readonly #valueSite: DeclarationSite | undefined;
  readonly #peers: Symbol[];
  readonly #position: number;
  #declarations: readonly DeclarationNode[] | undefined;

  constructor(data: SymbolResponse, reference: string, program: CompilerProgram, peers: Symbol[]) {
    this.#peers = peers;
    this.#position = peers.push(this);
    this.name = data.name;
    this.flags = data.flags;
    this.reference = reference;
    this.sites = (data.declarations ?? []).map((handle) => new DeclarationSite(handle, program));
    const valueIndex = data.valueDeclaration
      ? (data.declarations ?? []).indexOf(data.valueDeclaration)
      : -1;
    this.#valueSite =
      this.sites[valueIndex] ??
      (data.valueDeclaration ? new DeclarationSite(data.valueDeclaration, program) : undefined);
  }

  /** Symbols that arrived next in the same response. Rules tend to ask about each in turn. */
  following(count: number, related: (symbol: Symbol) => boolean): readonly Symbol[] {
    return this.#peers
      .slice(this.#position, this.#position + count * SYMBOL_SCAN_FACTOR)
      .filter(related)
      .slice(0, count);
  }

  getName(): string {
    return this.name;
  }

  isMethod(): boolean {
    return this.sites.length > 0 && this.sites.every(({ kind }) => METHOD_KINDS.has(kind));
  }

  get declarations(): readonly DeclarationNode[] | undefined {
    if (this.sites.length === 0) return undefined;
    this.#declarations ??= this.sites.map((site) => site.node as DeclarationNode);
    return this.#declarations;
  }

  get valueDeclaration(): DeclarationNode | undefined {
    return this.#valueSite?.node as DeclarationNode | undefined;
  }
}

export class Type {
  readonly id: number;
  readonly flags: TypeFlags;
  readonly objectFlags: ObjectFlags;
  readonly value: unknown;
  readonly isTuple: boolean;
  readonly symbolReference: CompactSymbolReference | undefined;
  readonly aliasSymbolReference: CompactSymbolReference | undefined;
  readonly hasAliasTypeArguments: boolean;
  readonly #checker: TypeChecker;

  constructor(data: TypeResponse, checker: TypeChecker) {
    this.id = data.id;
    this.flags = data.flags;
    this.objectFlags = data.objectFlags ?? 0;
    this.value = data.value;
    this.isTuple = data.isTupleType ?? false;
    this.symbolReference = data.symbol;
    this.aliasSymbolReference = data.aliasSymbol;
    this.hasAliasTypeArguments = (data.aliasTypeArguments?.length ?? 0) > 0;
    this.#checker = checker;
  }

  get symbol(): Symbol | undefined {
    return this.#checker.getSymbolOfType(this);
  }

  getSymbol(): Symbol | undefined {
    return this.symbol;
  }

  get aliasSymbol(): Symbol | undefined {
    return this.#checker.getAliasSymbolOfType(this);
  }

  get aliasTypeArguments(): readonly Type[] | undefined {
    return this.hasAliasTypeArguments ? this.#checker.getAliasTypeArgumentsOfType(this) : undefined;
  }

  get types(): readonly Type[] {
    return this.isUnionOrIntersection() ? this.#checker.getTypesOfType(this) : [];
  }

  isUnion(): boolean {
    return (this.flags & TypeFlags.Union) !== 0;
  }

  isIntersection(): boolean {
    return (this.flags & TypeFlags.Intersection) !== 0;
  }

  isUnionOrIntersection(): boolean {
    return (this.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0;
  }

  isStringLiteral(): this is Type & { readonly value: string } {
    return (this.flags & TypeFlags.StringLiteral) !== 0;
  }

  isNumberLiteral(): this is Type & { readonly value: number } {
    return (this.flags & TypeFlags.NumberLiteral) !== 0;
  }

  getProperty(name: string): Symbol | undefined {
    return this.#checker.getPropertyOfType(this, name);
  }

  getCallSignatures(): readonly Signature[] {
    return this.#checker.getSignaturesOfType(this, SignatureKind.Call);
  }

  getBaseTypes(): readonly Type[] {
    return this.#checker.getBaseTypes(this);
  }
}

export class Signature {
  readonly id: number;
  readonly declarationSite: DeclarationSite | undefined;
  readonly hasParameters: boolean;
  readonly hasTypeParameters: boolean;
  readonly #checker: TypeChecker;

  constructor(data: SignatureResponse, checker: TypeChecker, program: CompilerProgram) {
    this.id = data.id;
    this.declarationSite = data.declaration
      ? new DeclarationSite(data.declaration, program)
      : undefined;
    this.hasParameters = (data.parameters?.length ?? 0) > 0;
    this.hasTypeParameters = (data.typeParameters?.length ?? 0) > 0;
    this.#checker = checker;
  }

  get declaration(): SignatureDeclaration | undefined {
    return this.declarationSite?.node as SignatureDeclaration | undefined;
  }

  get parameters(): readonly Symbol[] {
    return this.hasParameters ? this.#checker.getParametersOfSignature(this) : [];
  }

  getTypeParameters(): readonly Type[] | undefined {
    return this.hasTypeParameters ? this.#checker.getTypeParametersOfSignature(this) : undefined;
  }

  getReturnType(): Type {
    return this.#checker.getReturnTypeOfSignature(this);
  }
}

export interface TypePredicate {
  readonly kind: number;
  readonly parameterIndex: number;
  readonly type: Type | undefined;
}

interface Response {
  readonly result?: unknown;
  readonly error?: string;
}

interface Request {
  readonly method: string;
  readonly params: string;
}

type Neighbours<Key> = (key: Key, wanted: (key: Key) => boolean) => readonly Key[];

/** A checker fact that is fetched at most once per key, together with the keys likely to follow. */
class Fact<Key, Value> {
  readonly #values = new Map<Key, Value>();
  readonly #request: (key: Key) => Request;
  readonly #decode: (response: unknown, key: Key) => Value;
  readonly #send: (requests: readonly Request[]) => readonly Response[];
  readonly #neighbours: Neighbours<Key>;

  constructor(
    send: (requests: readonly Request[]) => readonly Response[],
    request: (key: Key) => Request,
    decode: (response: unknown, key: Key) => Value,
    neighbours: Neighbours<Key>,
  ) {
    this.#send = send;
    this.#request = request;
    this.#decode = decode;
    this.#neighbours = neighbours;
  }

  get(key: Key): Value {
    const known = this.#values.get(key);
    if (known !== undefined || this.#values.has(key)) return known as Value;
    const keys = [key, ...this.#neighbours(key, (peer) => !this.#values.has(peer))];
    const responses = this.#send(keys.map(this.#request));
    const [requested] = responses;
    if (requested?.error !== undefined) {
      throw new Error(`TypeScript server rejected a request: ${requested.error}`);
    }
    keys.forEach((answered, index) => {
      const response = responses[index];
      // A neighbour was never asked for, so its failure surfaces only if a rule needs it.
      if (!response || response.error !== undefined) return;
      this.#values.set(answered, this.#decode(response.result, answered));
    });
    return this.#values.get(key) as Value;
  }
}

/** Facts keyed by a type or symbol plus a small discriminator such as a property name. */
class KeyedFacts<Discriminator, Key, Value> {
  readonly #facts = new Map<Discriminator, Fact<Key, Value>>();
  readonly #create: (discriminator: Discriminator) => Fact<Key, Value>;

  constructor(create: (discriminator: Discriminator) => Fact<Key, Value>) {
    this.#create = create;
  }

  for(discriminator: Discriminator): Fact<Key, Value> {
    let fact = this.#facts.get(discriminator);
    if (!fact) {
      fact = this.#create(discriminator);
      this.#facts.set(discriminator, fact);
    }
    return fact;
  }
}

function symbolKey(reference: CompactSymbolReference): string {
  return `${reference.file ?? ""}:${reference.id}`;
}

export class TypeChecker {
  readonly #transport: CompilerTransport;
  readonly #program: CompilerProgram;
  readonly #scope: string;
  readonly #types = new Map<number, Type>();
  readonly #signatures = new Map<number, Signature>();
  readonly #symbols = new Map<string, Symbol>();
  readonly #memberOwners = new Map<number, Type>();
  readonly #fileDescriptors = new Map<string, string>();
  readonly #nodesByRole = new WeakMap<SourceFile, NodeRoles>();
  #arrivedSymbols: Symbol[] = [];

  readonly symbolAtLocation: Fact<Node, Symbol | undefined>;
  readonly typeAtLocation: Fact<Node, Type>;
  readonly typeFromTypeNode: Fact<Node, Type>;
  readonly shorthandValueSymbol: Fact<Node, Symbol | undefined>;
  readonly resolvedSignature: Fact<Node, Signature | undefined>;
  readonly declaredSignature: Fact<Node, Signature | undefined>;
  readonly symbolOfType: Fact<Type, Symbol | undefined>;
  readonly aliasSymbolOfType: Fact<Type, Symbol | undefined>;
  readonly aliasTypeArguments: Fact<Type, readonly Type[]>;
  readonly memberTypes: Fact<Type, readonly Type[]>;
  readonly typeArguments: Fact<Type, readonly Type[]>;
  readonly baseTypes: Fact<Type, readonly Type[]>;
  readonly baseConstraint: Fact<Type, Type | undefined>;
  readonly apparentType: Fact<Type, Type>;
  readonly properties: Fact<Type, readonly Symbol[]>;
  readonly typeOfSymbol: Fact<Symbol, Type>;
  readonly aliasedSymbol: Fact<Symbol, Symbol>;
  readonly moduleExports: Fact<Symbol, readonly Symbol[]>;
  readonly returnType: Fact<Signature, Type>;
  readonly signatureParameters: Fact<Signature, readonly Symbol[]>;
  readonly signatureTypeParameters: Fact<Signature, readonly Type[]>;
  readonly typePredicate: Fact<Signature, TypePredicate | undefined>;
  readonly typeText: Fact<Type, string>;
  readonly signatures: KeyedFacts<SignatureKind, Type, readonly Signature[]>;
  readonly indexTypes: KeyedFacts<IndexKind, Type, Type | undefined>;
  readonly property: KeyedFacts<string, Type, Symbol | undefined>;
  readonly typeOfSymbolAt: KeyedFacts<Node, Symbol, Type>;

  constructor(transport: CompilerTransport, snapshot: number, program: CompilerProgram) {
    const handle = (program as unknown as ProgramInternals).project?.handle;
    if (typeof handle !== "number") {
      throw new Error("tsrs no longer exposes the project handle that checker requests need.");
    }
    this.#transport = transport;
    this.#program = program;
    this.#scope = `{"snapshot":${snapshot},"project":${handle},`;

    const at = <Value>(method: string, decode: (response: unknown) => Value) =>
      this.#fact<Node, Value>(
        method,
        (node) => `"location":"${nodeRequestHandle(node)}"`,
        decode,
        (node, wanted) => this.#followingNodes(node, wanted),
      );
    const ofType = <Value>(method: string, decode: (response: unknown) => Value) =>
      this.#fact<Type, Value>(method, (type) => `"type":${type.id}`, decode);
    const ofObject = <Key extends { readonly id: number }, Value>(
      method: string,
      decode: (response: unknown) => Value,
    ) => this.#fact<Key, Value>(method, (object) => `"objectId":${object.id}`, decode);
    const ofSignature = <Value>(method: string, decode: (response: unknown) => Value) =>
      this.#fact<Signature, Value>(method, (signature) => `"signature":${signature.id}`, decode);
    const ofSymbol = <Value>(
      method: string,
      decode: (response: unknown) => Value,
      neighbours?: Neighbours<Symbol>,
    ) =>
      this.#fact<Symbol, Value>(
        method,
        (symbol) => `"symbol":${symbol.reference}`,
        decode,
        neighbours,
      );

    const type = (response: unknown): Type => this.#type(response as TypeResponse | null);
    const optionalType = (response: unknown): Type | undefined =>
      response ? type(response) : undefined;
    const types = (response: unknown): readonly Type[] =>
      ((response as readonly TypeResponse[] | null) ?? []).map(type);
    const symbol = (response: unknown): Symbol => this.#symbol(response as SymbolResponse | null);
    const optionalSymbol = (response: unknown): Symbol | undefined =>
      response ? symbol(response) : undefined;
    const symbols = (response: unknown): readonly Symbol[] =>
      ((response as readonly SymbolResponse[] | null) ?? []).map(symbol);
    const signature = (response: unknown): Signature | undefined =>
      response ? this.#signature(response as SignatureResponse) : undefined;

    this.symbolAtLocation = at("getSymbolAtLocation", optionalSymbol);
    this.typeAtLocation = at("getTypeAtLocation", type);
    this.typeFromTypeNode = at("getTypeFromTypeNode", type);
    this.shorthandValueSymbol = at("getShorthandAssignmentValueSymbol", optionalSymbol);
    this.resolvedSignature = at("getResolvedSignature", signature);
    this.declaredSignature = at("getSignatureFromDeclaration", signature);
    this.symbolOfType = ofObject("getSymbolOfType", optionalSymbol);
    this.aliasSymbolOfType = ofObject("getAliasSymbolOfType", optionalSymbol);
    this.aliasTypeArguments = ofObject("getAliasTypeArgumentsOfType", types);
    this.memberTypes = ofObject("getTypesOfType", types);
    this.apparentType = ofObject("getApparentType", type);
    this.typeArguments = ofType("getTypeArguments", types);
    this.baseTypes = ofType("getBaseTypes", types);
    this.baseConstraint = ofType("getBaseConstraintOfType", optionalType);
    this.properties = ofType("getPropertiesOfType", symbols);
    this.typeText = ofType("typeToString", String);
    this.typeOfSymbol = ofSymbol("getNonMissingTypeOfSymbol", type, (symbol, wanted) => {
      const method = symbol.isMethod();
      return symbol.following(SYMBOLS_AHEAD, (next) => next.isMethod() === method && wanted(next));
    });
    this.aliasedSymbol = ofSymbol("getAliasedSymbol", symbol);
    this.moduleExports = ofSymbol("getExportsOfModule", symbols);
    this.returnType = ofObject("getReturnTypeOfSignature", type);
    this.signatureParameters = ofObject("getParametersOfSignature", symbols);
    this.signatureTypeParameters = ofObject("getTypeParametersOfSignature", types);
    this.typePredicate = ofSignature("getTypePredicateOfSignature", (response) => {
      if (!response) return undefined;
      const predicate = response as TypePredicateResponse;
      return {
        kind: predicate.kind,
        parameterIndex: predicate.parameterIndex,
        type: optionalType(predicate.type),
      };
    });
    this.signatures = new KeyedFacts((kind) =>
      this.#fact(
        "getSignaturesOfType",
        (owner: Type) => `"type":${owner.id},"kind":${kind}`,
        (response) =>
          ((response as readonly SignatureResponse[] | null) ?? []).map((item) =>
            this.#signature(item),
          ),
      ),
    );
    this.indexTypes = new KeyedFacts((kind) =>
      this.#fact(
        "getIndexInfoOfType",
        (owner: Type) => `"type":${owner.id},"kind":${kind}`,
        (response) => optionalType((response as IndexInfoResponse | null)?.valueType),
      ),
    );
    this.property = new KeyedFacts((name) =>
      this.#fact(
        "getPropertyOfType",
        (owner: Type) => `"type":${owner.id},"name":${JSON.stringify(name)}`,
        optionalSymbol,
      ),
    );
    this.typeOfSymbolAt = new KeyedFacts((location) =>
      this.#fact(
        "getTypeOfSymbolAtLocation",
        (owner: Symbol) =>
          `"symbol":${owner.reference},"location":"${nodeRequestHandle(location)}"`,
        type,
      ),
    );
  }

  getSymbolAtLocation(node: Node): Symbol | undefined {
    return this.symbolAtLocation.get(node);
  }

  getTypeAtLocation(node: Node): Type {
    return this.typeAtLocation.get(node);
  }

  getTypeFromTypeNode(node: Node): Type {
    return this.typeFromTypeNode.get(node);
  }

  getShorthandAssignmentValueSymbol(node: Node): Symbol | undefined {
    return this.shorthandValueSymbol.get(node);
  }

  getResolvedSignature(node: Node): Signature | undefined {
    return this.resolvedSignature.get(node);
  }

  getSignatureFromDeclaration(node: Node): Signature | undefined {
    return this.declaredSignature.get(node);
  }

  /**
   * The compiler narrows a symbol by location only when the location names that symbol, or is the
   * target of a write. Every other location yields the symbol's own type, so those share one fact.
   */
  getTypeOfSymbolAtLocation(symbol: Symbol, location: Node): Type {
    return locationMayNarrow(symbol, location)
      ? this.typeOfSymbolAt.for(location).get(symbol)
      : this.typeOfSymbol.get(symbol);
  }

  getTypeOfSymbol(symbol: Symbol): Type {
    return this.typeOfSymbol.get(symbol);
  }

  getSymbolOfType(type: Type): Symbol | undefined {
    return type.symbolReference
      ? (this.#symbols.get(symbolKey(type.symbolReference)) ?? this.symbolOfType.get(type))
      : undefined;
  }

  getAliasSymbolOfType(type: Type): Symbol | undefined {
    return type.aliasSymbolReference
      ? (this.#symbols.get(symbolKey(type.aliasSymbolReference)) ??
          this.aliasSymbolOfType.get(type))
      : undefined;
  }

  getAliasTypeArgumentsOfType(type: Type): readonly Type[] {
    return this.aliasTypeArguments.get(type);
  }

  getTypesOfType(type: Type): readonly Type[] {
    return this.memberTypes.get(type);
  }

  getTypeArguments(type: Type): readonly Type[] {
    return isTypeReference(type) ? this.typeArguments.get(type) : [];
  }

  getBaseTypes(type: Type): readonly Type[] {
    return this.baseTypes.get(type);
  }

  getBaseConstraintOfType(type: Type): Type | undefined {
    return mayHaveConstraint(type) ? this.baseConstraint.get(type) : undefined;
  }

  getApparentType(type: Type): Type {
    return hasDistinctApparentType(type) ? this.apparentType.get(this.#memberOwner(type)) : type;
  }

  getPropertiesOfType(type: Type): readonly Symbol[] {
    return this.properties.get(this.#memberOwner(type));
  }

  getPropertyOfType(type: Type, name: string): Symbol | undefined {
    return this.property.for(name).get(type);
  }

  getSignaturesOfType(type: Type, kind: SignatureKind): readonly Signature[] {
    return this.signatures.for(kind).get(this.#memberOwner(type));
  }

  getIndexTypeOfType(type: Type, kind: IndexKind): Type | undefined {
    return this.indexTypes.for(kind).get(this.#memberOwner(type));
  }

  getReturnTypeOfSignature(signature: Signature): Type {
    return this.returnType.get(signature);
  }

  getParametersOfSignature(signature: Signature): readonly Symbol[] {
    return this.signatureParameters.get(signature);
  }

  getTypeParametersOfSignature(signature: Signature): readonly Type[] {
    return this.signatureTypeParameters.get(signature);
  }

  getTypePredicateOfSignature(signature: Signature): TypePredicate | undefined {
    return this.typePredicate.get(signature);
  }

  getAliasedSymbol(symbol: Symbol): Symbol {
    return this.aliasedSymbol.get(symbol);
  }

  getExportsOfModule(symbol: Symbol): readonly Symbol[] {
    return this.moduleExports.get(symbol);
  }

  typeToString(type: Type): string {
    return this.typeText.get(type);
  }

  isTupleType(type: Type): boolean {
    return type.isTuple;
  }

  /** The first type seen with this primitive's members, so each wrapper is fetched once. */
  #memberOwner(type: Type): Type {
    const primitive = wrappedPrimitive(type);
    if (primitive === undefined) return type;
    const owner = this.#memberOwners.get(primitive);
    if (owner) return owner;
    this.#memberOwners.set(primitive, type);
    return type;
  }

  /** Nodes after this one that fill the same role in the same file. */
  #followingNodes(node: Node, wanted: (node: Node) => boolean): readonly Node[] {
    const sourceFile = node.getSourceFile();
    if (sourceFile.isDeclarationFile || node === sourceFile) return [];
    let nodesByRole = this.#nodesByRole.get(sourceFile);
    if (!nodesByRole) {
      nodesByRole = new NodeRoles(sourceFile);
      this.#nodesByRole.set(sourceFile, nodesByRole);
    }
    return nodesByRole.after(node, NODES_AHEAD, wanted);
  }

  #fact<Key, Value>(
    method: string,
    params: (key: Key) => string,
    decode: (response: unknown) => Value,
    neighbours: Neighbours<Key> = () => [],
  ): Fact<Key, Value> {
    return new Fact<Key, Value>(
      (requests) => this.#send(requests),
      (key) => ({ method, params: `${this.#scope}${params(key)}}` }),
      decode,
      neighbours,
    );
  }

  #send(requests: readonly Request[]): readonly Response[] {
    this.#arrivedSymbols = [];
    const [only] = requests;
    if (only && requests.length === 1) {
      const response = this.#transport.requestSync(only.method, only.params);
      return [{ result: response ? (JSON.parse(response) as unknown) : undefined }];
    }
    const body = requests.map(({ method, params }) => `{"method":"${method}","params":${params}}`);
    const results: Response[] = [];
    let payload = `{"requests":[${body.join(",")}]}`;
    for (;;) {
      const page = JSON.parse(
        this.#transport.requestSync("batchRequests", payload),
      ) as BatchRequestsResponse;
      for (const response of page.responses) results.push(response);
      if (!page.continuationToken) break;
      payload = JSON.stringify({ requests: [], continuationToken: page.continuationToken });
    }
    if (results.length !== requests.length) {
      throw new Error(
        `TypeScript server answered ${results.length} of ${requests.length} requests.`,
      );
    }
    return results;
  }

  #type(data: TypeResponse | null): Type {
    if (!data) throw new Error("TypeScript server returned no type for a checker request.");
    let type = this.#types.get(data.id);
    if (!type) {
      type = new Type(data, this);
      this.#types.set(data.id, type);
    }
    return type;
  }

  #signature(data: SignatureResponse): Signature {
    let signature = this.#signatures.get(data.id);
    if (!signature) {
      signature = new Signature(data, this, this.#program);
      this.#signatures.set(data.id, signature);
    }
    return signature;
  }

  #symbol(data: SymbolResponse | null): Symbol {
    if (!data) throw new Error("TypeScript server returned no symbol for a checker request.");
    const { reference } = data;
    const key = symbolKey(
      reference.file ? { id: reference.id, file: reference.file.nodeId } : { id: reference.id },
    );
    let symbol = this.#symbols.get(key);
    if (!symbol) {
      symbol = new Symbol(data, this.#symbolReference(data), this.#program, this.#arrivedSymbols);
      this.#symbols.set(key, symbol);
    }
    return symbol;
  }

  #symbolReference({ reference }: SymbolResponse): string {
    if (!reference.file) return JSON.stringify(reference);
    return `{"kind":${reference.kind},"id":${reference.id},"file":${this.#descriptor(reference.file)}}`;
  }

  #descriptor(file: SourceFileDescriptor): string {
    let serialized = this.#fileDescriptors.get(file.nodeId);
    if (serialized === undefined) {
      serialized = JSON.stringify(file);
      this.#fileDescriptors.set(file.nodeId, serialized);
    }
    return serialized;
  }
}

/** Primitive types whose members all come from one shared wrapper interface, such as `String`. */
const WRAPPED_PRIMITIVES = [
  TypeFlags.String | TypeFlags.StringLiteral,
  TypeFlags.Number | TypeFlags.NumberLiteral,
  TypeFlags.BigInt | TypeFlags.BigIntLiteral,
  TypeFlags.BooleanLiteral,
] as const;

function wrappedPrimitive(type: Type): number | undefined {
  if (type.isUnionOrIntersection()) return undefined;
  return WRAPPED_PRIMITIVES.find((flags) => (type.flags & flags) !== 0);
}

const CONSTRAINED_TYPES = TypeFlags.Instantiable | TypeFlags.UnionOrIntersection | TypeFlags.Index;

function mayHaveConstraint(type: Type): boolean {
  return (type.flags & CONSTRAINED_TYPES) !== 0 || type.isTuple;
}

function isTypeReference(type: Type): boolean {
  return (type.objectFlags & ObjectFlags.Reference) !== 0;
}

function hasDistinctApparentType(type: Type): boolean {
  return (type.flags & TypeFlags.Object) === 0 || (type.objectFlags & ObjectFlags.Mapped) !== 0;
}

const METHOD_KINDS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.MethodDeclaration,
  SyntaxKind.MethodSignature,
  SyntaxKind.FunctionDeclaration,
]);

/** How many further answers one miss fetches. Larger numbers cost more in unused answers. */
const NODES_AHEAD = 64;
const SYMBOLS_AHEAD = 8;
const SYMBOL_SCAN_FACTOR = 4;

function mayBeWritten(access: Node): boolean {
  const { parent } = access;
  if (!parent) return false;
  switch (parent.kind) {
    case SyntaxKind.ParenthesizedExpression:
    case SyntaxKind.PropertyAccessExpression:
      return mayBeWritten(parent);
    case SyntaxKind.PostfixUnaryExpression:
    case SyntaxKind.PrefixUnaryExpression:
    case SyntaxKind.BinaryExpression:
    case SyntaxKind.PropertyAssignment:
    case SyntaxKind.ShorthandPropertyAssignment:
    case SyntaxKind.ArrayLiteralExpression:
    case SyntaxKind.ForInStatement:
    case SyntaxKind.ForOfStatement:
      return true;
    default:
      return false;
  }
}

/** Whether the compiler can give some symbol another type at this location than it declares. */
export function mayNarrowSymbols(location: Node): boolean {
  const { parent } = location;
  if (isIdentifier(location) || isPrivateIdentifier(location)) return true;
  if (!parent) return false;
  if (isSetAccessorDeclaration(parent) && parent.name === location) return true;
  return (
    ((isPropertyAccessExpression(parent) && parent.name === location) ||
      (isElementAccessExpression(parent) && parent.argumentExpression === location)) &&
    mayBeWritten(parent)
  );
}

function locationMayNarrow(symbol: Symbol, location: Node): boolean {
  const { parent } = location;
  if (parent && isSetAccessorDeclaration(parent) && parent.name === location) return true;
  if (
    parent &&
    ((isPropertyAccessExpression(parent) && parent.name === location) ||
      (isElementAccessExpression(parent) && parent.argumentExpression === location)) &&
    mayBeWritten(parent)
  ) {
    return true;
  }
  if (!isIdentifier(location) && !isPrivateIdentifier(location)) return false;
  // Default exports and mangled private names do not share their identifier's text.
  return symbol.name === location.text || /^(?:default$|__|export=)/u.test(symbol.name);
}
