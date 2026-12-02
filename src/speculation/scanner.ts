import ts from "typescript";
import { stableJsonHash } from "../core/stable-hash.js";
import { speculativeNativeRef } from "../core/native-tool-names.js";
import type { FabricSpeculationCandidate } from "./types.js";

// Root namespaces the model can call from a fabric program. Calls are emitted
// as candidates regardless of action so the tap can apply its eligibility
// policy in one place; args must still be statically resolvable.
const ROOTS = new Set(["pi", "memory", "state", "schema", "compact", "thinking", "decisions", "programs", "components", "mesh", "mcp", "tools", "nativeTools"]);

// Matches quickjs-runtime.ts's __piStringFields and __piPositionalFields so
// speculative argument keys match what the guest bridge actually dispatches.
const PI_STRING_FIELDS: Readonly<Record<string, string>> = {
  bash: "command",
  powershell: "command",
  read: "path",
  ls: "path",
  grep: "pattern",
  find: "pattern",
};

const PI_POSITIONAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  grep: ["pattern", "path", "limit"],
  find: ["pattern", "path", "limit"],
  write: ["path", "content"],
  edit: ["path", "oldText", "newText"],
};

type LiteralResult = { ok: true; value: unknown } | { ok: false };

const literalOk = (value: unknown): LiteralResult => ({ ok: true, value });
const LITERAL_FAIL_RESULT: LiteralResult = { ok: false };

// Accept only values that survive a JSON round trip unchanged in structure so
// the speculation key (stableJsonHash over prepared args) cannot drift from
// what the real invocation produces.
const isJsonShape = (value: unknown): boolean => {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every(isJsonShape);
      const record = value as Record<string, unknown>;
      return Object.values(record).every(isJsonShape);
    }
    default:
      return false;
  }
};

const evalLiteral = (
  node: ts.Expression,
  constEnv: ReadonlyMap<string, unknown>,
  shadowed: ReadonlySet<string>,
): LiteralResult => {
  if (ts.isParenthesizedExpression(node)) return evalLiteral(node.expression, constEnv, shadowed);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    return evalLiteral(node.expression, constEnv, shadowed);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return literalOk(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = evalLiteral(span.expression, constEnv, shadowed);
      if (!part.ok || (typeof part.value !== "string" && typeof part.value !== "number" && typeof part.value !== "boolean")) {
        return LITERAL_FAIL_RESULT;
      }
      out += String(part.value) + span.literal.text;
    }
    return literalOk(out);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalLiteral(node.left, constEnv, shadowed);
    const right = evalLiteral(node.right, constEnv, shadowed);
    if (left.ok && right.ok) {
      if (typeof left.value === "string" && (typeof right.value === "string" || typeof right.value === "number")) {
        return literalOk(left.value + String(right.value));
      }
      if (typeof right.value === "string" && typeof left.value === "number") {
        return literalOk(String(left.value) + right.value);
      }
      if (typeof left.value === "number" && typeof right.value === "number" && Number.isFinite(left.value + right.value)) {
        return literalOk(left.value + right.value);
      }
    }
    return LITERAL_FAIL_RESULT;
  }
  if (ts.isIdentifier(node)) {
    if (!shadowed.has(node.text) && constEnv.has(node.text)) {
      return literalOk(constEnv.get(node.text));
    }
    return LITERAL_FAIL_RESULT;
  }
  if (ts.isNumericLiteral(node)) {
    if (node.text.endsWith("n")) return LITERAL_FAIL_RESULT; // bigint
    const value = Number(node.text);
    return Number.isFinite(value) ? literalOk(value) : LITERAL_FAIL_RESULT;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(node.operand)
  ) {
    if (node.operand.text.endsWith("n")) return LITERAL_FAIL_RESULT;
    const value = Number(node.operand.text);
    if (!Number.isFinite(value)) return LITERAL_FAIL_RESULT;
    return literalOk(node.operator === ts.SyntaxKind.MinusToken ? -value : value);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return literalOk(true);
  if (node.kind === ts.SyntaxKind.FalseKeyword) return literalOk(false);
  if (node.kind === ts.SyntaxKind.NullKeyword) return literalOk(null);
  if (ts.isArrayLiteralExpression(node)) {
    const items: unknown[] = [];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) return LITERAL_FAIL_RESULT;
      const item = evalLiteral(element, constEnv, shadowed);
      if (!item.ok) return item;
      items.push(item.value);
    }
    return literalOk(items);
  }
  if (ts.isObjectLiteralExpression(node)) {
    const record: Record<string, unknown> = {};
    for (const property of node.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        const name = property.name.text;
        if (shadowed.has(name) || !constEnv.has(name)) return LITERAL_FAIL_RESULT;
        record[name] = constEnv.get(name);
        continue;
      }
      if (!ts.isPropertyAssignment(property)) return LITERAL_FAIL_RESULT;
      const name = property.name;
      if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) return LITERAL_FAIL_RESULT;
      const value = evalLiteral(property.initializer, constEnv, shadowed);
      if (!value.ok) return value;
      record[name.text] = value.value;
    }
    return literalOk(record);
  }
  return LITERAL_FAIL_RESULT;
};

const collectBoundNames = (name: ts.BindingName, into: Set<string>): void => {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) collectBoundNames(element.name, into);
  }
};

/** Property-access chain as segments, e.g. mcp.exa.search -> ["mcp","exa","search"]. */
const accessChain = (node: ts.Expression): string[] | undefined => {
  const segments: string[] = [];
  let current: ts.Expression = node;
  while (ts.isPropertyAccessExpression(current)) {
    segments.unshift(current.name.text);
    current = current.expression;
  }
  if (!ts.isIdentifier(current)) return undefined;
  segments.unshift(current.text);
  return segments;
};

const refFromChain = (segments: string[], tainted: Set<string>, nativeRef: (name: string, root: string) => string | undefined): string | undefined => {
  const root = segments[0]!;
  if (!ROOTS.has(root) || tainted.has(root)) return undefined;
  if (segments.length === 2 && (root === "tools" || root === "nativeTools")) return nativeRef(segments[1]!, root);
  if (segments.length === 2) return `${segments[0]}.${segments[1]}`;
  if (segments.length === 3 && root === "mcp") return segments.join(".");
  return undefined;
};

/**
 * Scans a growing partial TypeScript program for completed calls on the spec
 * namespaces whose arguments are statically resolvable (literals, documented
 * `pi.*` positional shorthands, and top-level static `const` bindings /
 * template expressions). Reparses the full prefix only when newly appended
 * text contains a ")" — the earliest point a call expression can complete.
 */
export class LiteralCallScanner {
  constructor(readonly nativeRef: (name: string, root: string) => string | undefined = name => speculativeNativeRef(name)) {}
  #scannedLength = 0;
  readonly #tainted = new Set<string>();
  readonly #emitted = new Set<string>();

  push(code: string): FabricSpeculationCandidate[] {
    const appended = code.slice(this.#scannedLength);
    const forceScan = code.length < this.#scannedLength;
    if (!forceScan && !appended.includes(")")) return [];
    this.#scannedLength = code.length;

    const source = ts.createSourceFile(
      "speculation.ts",
      code,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );

    // Collect top-level static `const` literals (Case-2 folding) and taint any
    // namespace root shadowed anywhere in the program. A name declared more
    // than once or mutated/shadowed in a nested scope is conservatively dropped
    // from `constEnv`.
    const constEnv = new Map<string, unknown>();
    const shadowedConsts = new Set<string>();
    for (const statement of source.statements) {
      this.#collectStatementBindings(statement, this.#tainted);
    }
    this.#collectTopLevelConsts(source, constEnv, shadowedConsts);

    const candidates: FabricSpeculationCandidate[] = [];
    const visit = (node: ts.Node, localShadows: ReadonlySet<string>): void => {
      let nextShadows = localShadows;
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        const added = new Set(localShadows);
        for (const param of node.parameters) collectBoundNames(param.name, added);
        nextShadows = added;
      } else if (ts.isBlock(node) && node.parent !== source) {
        let added: Set<string> | undefined;
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            added ??= new Set(localShadows);
            for (const decl of stmt.declarationList.declarations) collectBoundNames(decl.name, added);
          }
        }
        if (added) nextShadows = added;
      }
      if (ts.isCallExpression(node)) {
        const segments = accessChain(node.expression);
        if (segments) {
          const ref = refFromChain(segments, this.#tainted, this.nativeRef);
          if (ref) {
            const nativeToolResult = segments[0] === "tools" || segments[0] === "nativeTools";
            const args = this.#literalArgs(ref, nativeToolResult, node, constEnv, nextShadows);
            if (args !== undefined) {
              const key = `${ref}\n${nativeToolResult}\n${stableJsonHash(args)}`;
              if (!this.#emitted.has(key)) {
                this.#emitted.add(key);
                candidates.push({ ref, args, ...(nativeToolResult ? { nativeToolResult: true } : {}) });
              }
            }
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, nextShadows));
    };
    visit(source, shadowedConsts);
    return candidates;
  }

  #collectTopLevelConsts(
    source: ts.SourceFile,
    constEnv: Map<string, unknown>,
    shadowedConsts: Set<string>,
  ): void {
    const seen = new Set<string>();
    const empty = new Set<string>();
    for (const stmt of source.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) {
          collectBoundNames(decl.name, shadowedConsts);
          continue;
        }
        const name = decl.name.text;
        if (seen.has(name) || !isConst || !decl.initializer) {
          shadowedConsts.add(name);
          constEnv.delete(name);
          continue;
        }
        seen.add(name);
        const evaluated = evalLiteral(decl.initializer, constEnv, shadowedConsts);
        if (evaluated.ok && isJsonShape(evaluated.value) && (typeof evaluated.value !== "object" || evaluated.value === null)) {
          constEnv.set(name, evaluated.value);
        } else {
          shadowedConsts.add(name);
        }
      }
    }
    // Check for any non-const mutation or re-assignment anywhere in the file.
    const checkMutation = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        if (ts.isIdentifier(node.left)) {
          shadowedConsts.add(node.left.text);
          constEnv.delete(node.left.text);
        }
      }
      ts.forEachChild(node, checkMutation);
    };
    checkMutation(source);
    void empty;
  }

  // Zero-arg calls mean `{}`; a single object literal is the documented
  // fabric calling convention. For `pi.*` (non-native facade) calls, also
  // normalize the documented string-primary, `(primary, options)`, and
  // positional shorthands identically to quickjs-runtime.ts.
  #literalArgs(
    ref: string,
    nativeToolResult: boolean,
    node: ts.CallExpression,
    constEnv: ReadonlyMap<string, unknown>,
    shadowed: ReadonlySet<string>,
  ): Record<string, unknown> | undefined {
    if (node.arguments.length === 0) return {};
    const values: unknown[] = [];
    for (const arg of node.arguments) {
      if (ts.isSpreadElement(arg)) return undefined;
      const evaluated = evalLiteral(arg, constEnv, shadowed);
      if (!evaluated.ok || !isJsonShape(evaluated.value)) return undefined;
      values.push(evaluated.value);
    }

    if (values.length === 1) {
      const only = values[0];
      if (typeof only === "object" && only !== null && !Array.isArray(only)) {
        return only as Record<string, unknown>;
      }
      if (!nativeToolResult && ref.startsWith("pi.") && typeof only === "string") {
        const primaryField = PI_STRING_FIELDS[ref.slice(3)];
        if (primaryField) return { [primaryField]: only };
      }
      return undefined;
    }

    if (!nativeToolResult && ref.startsWith("pi.")) {
      const toolName = ref.slice(3);
      const primaryField = PI_STRING_FIELDS[toolName];
      const first = values[0];
      const second = values[1];
      if (
        values.length === 2 &&
        typeof first === "string" &&
        primaryField !== undefined &&
        second !== null &&
        typeof second === "object" &&
        !Array.isArray(second)
      ) {
        return { ...(second as Record<string, unknown>), [primaryField]: first };
      }
      const order = PI_POSITIONAL_FIELDS[toolName];
      if (order && values.length <= order.length) {
        const out: Record<string, unknown> = {};
        for (let i = 0; i < values.length; i++) {
          if (values[i] !== undefined) out[order[i]!] = values[i];
        }
        return out;
      }
    }
    return undefined;
  }

  #collectStatementBindings(node: ts.Node, into: Set<string>): void {
    const visit = (current: ts.Node): void => {
      if (ts.isVariableDeclaration(current)) collectBoundNames(current.name, into);
      else if (
        (ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)) &&
        current.name
      ) {
        into.add(current.name.text);
      } else if (
        ts.isFunctionExpression(current) ||
        ts.isArrowFunction(current) ||
        ts.isMethodDeclaration(current)
      ) {
        for (const parameter of current.parameters) collectBoundNames(parameter.name, into);
      } else if (ts.isImportDeclaration(current) && current.importClause) {
        const clause = current.importClause;
        if (clause.name) into.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            into.add(clause.namedBindings.name.text);
          } else {
            for (const element of clause.namedBindings.elements) into.add(element.name.text);
          }
        }
      }
      // Aliases/mutations of the native facade can change what a dotted call means.
      if (ts.isIdentifier(current) && ["tools", "nativeTools"].includes(current.text)) {
        let access: ts.Node = current;
        while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access) access = access.parent;
        if (!(ts.isCallExpression(access.parent) && access.parent.expression === access)) into.add(current.text);
      }
      ts.forEachChild(current, visit);
    };
    visit(node);
  }
}
