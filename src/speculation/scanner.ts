import { TreeFragment, type SyntaxNode } from "@lezer/common";
import { stableJsonHash } from "../core/stable-hash.js";
import { speculativeNativeRef } from "../core/native-tool-names.js";
import {
  collectBindingNames,
  evalStaticLezerExpr,
  extractCallArgNodes,
  extractMemberChain,
  hasSyntaxError,
  parseVariableDeclaration,
  significantChildren,
  tsLezerParser,
} from "../runtime/lezer-ts-eval.js";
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

const refFromChain = (
  segments: string[],
  tainted: Set<string>,
  nativeRef: (name: string, root: string) => string | undefined,
): string | undefined => {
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
 * template expressions). Uses Lezer's error-tolerant incremental TypeScript
 * parser so streaming never imports the full `typescript` compiler.
 */
export class LiteralCallScanner {
  constructor(readonly nativeRef: (name: string, root: string) => string | undefined = (name) => speculativeNativeRef(name)) {}
  #code = "";
  #fragments: readonly TreeFragment[] = [];
  readonly #tainted = new Set<string>();
  readonly #emitted = new Set<string>();

  push(code: string): FabricSpeculationCandidate[] {
    if (code === this.#code) return [];
    const grewFromPrefix = code.startsWith(this.#code);
    const appended = grewFromPrefix ? code.slice(this.#code.length) : code;
    if (grewFromPrefix && !appended.includes(")")) return [];

    if (!grewFromPrefix) {
      this.#fragments = [];
      this.#code = "";
      this.#tainted.clear();
    }

    const fragments = TreeFragment.applyChanges(this.#fragments, [
      { fromA: this.#code.length, toA: this.#code.length, fromB: this.#code.length, toB: code.length },
    ]);
    const tree = tsLezerParser.parse(code, fragments);
    this.#fragments = TreeFragment.addTree(tree, [], true);
    this.#code = code;

    const root = tree.topNode;

    // Collect all declared bindings (to taint shadowed namespace roots) and
    // top-level static `const` literals (Case-2 folding).
    const constEnv = new Map<string, unknown>();
    const shadowedConsts = new Set<string>();
    this.#collectBindingsAndNativeAliases(root, code, this.#tainted);
    this.#collectTopLevelConsts(root, code, constEnv, shadowedConsts);

    const candidates: FabricSpeculationCandidate[] = [];
    const visit = (node: SyntaxNode, localShadows: ReadonlySet<string>): void => {
      let nextShadows = localShadows;
      if (
        node.name === "FunctionDeclaration" ||
        node.name === "FunctionExpression" ||
        node.name === "ArrowFunction" ||
        node.name === "MethodDeclaration"
      ) {
        const paramList = significantChildren(node).find((child) => child.name === "ParamList");
        if (paramList) {
          const added = new Set(localShadows);
          collectBindingNames(paramList, code, added);
          nextShadows = added;
        }
      } else if (node.name === "Block" && node.parent && node.parent.name !== "Script") {
        let added: Set<string> | undefined;
        for (const stmt of significantChildren(node)) {
          if (stmt.name === "VariableDeclaration") {
            const parsed = parseVariableDeclaration(stmt, code);
            if (parsed) {
              added ??= new Set(localShadows);
              for (const decl of parsed.declarators) collectBindingNames(decl.target, code, added);
            }
          }
        }
        if (added) nextShadows = added;
      }

      if (node.name === "CallExpression" && !hasSyntaxError(node)) {
        const callParts = significantChildren(node);
        if (callParts.length >= 2) {
          const segments = extractMemberChain(callParts[0]!, code);
          if (segments) {
            const ref = refFromChain(segments, this.#tainted, this.nativeRef);
            if (ref) {
              const nativeToolResult = segments[0] === "tools" || segments[0] === "nativeTools";
              const args = this.#literalArgs(ref, nativeToolResult, node, code, constEnv, nextShadows);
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
      }

      for (let child = node.firstChild; child; child = child.nextSibling) {
        visit(child, nextShadows);
      }
    };
    visit(root, shadowedConsts);
    return candidates;
  }

  #collectTopLevelConsts(
    root: SyntaxNode,
    code: string,
    constEnv: Map<string, unknown>,
    shadowedConsts: Set<string>,
  ): void {
    const seen = new Set<string>();
    for (const stmt of significantChildren(root)) {
      if (stmt.name !== "VariableDeclaration") continue;
      const parsed = parseVariableDeclaration(stmt, code);
      if (!parsed) continue;
      const isConst = parsed.keyword === "const";
      for (const decl of parsed.declarators) {
        if (decl.target.name !== "VariableDefinition") {
          collectBindingNames(decl.target, code, shadowedConsts);
          continue;
        }
        const name = code.slice(decl.target.from, decl.target.to);
        if (seen.has(name) || !isConst || !decl.initializer) {
          shadowedConsts.add(name);
          constEnv.delete(name);
          continue;
        }
        seen.add(name);
        const evaluated = evalStaticLezerExpr(decl.initializer, {
          source: code,
          constEnv,
          shadowed: shadowedConsts,
          allowNumberAddition: true,
          allowTypeAssertions: true,
        });
        if (
          evaluated.ok &&
          isJsonShape(evaluated.value) &&
          (typeof evaluated.value !== "object" || evaluated.value === null)
        ) {
          constEnv.set(name, evaluated.value);
        } else {
          shadowedConsts.add(name);
        }
      }
    }

    // Check for any assignment/mutation anywhere in the file.
    const checkMutation = (node: SyntaxNode): void => {
      if (node.name === "AssignmentExpression") {
        const parts = significantChildren(node);
        if (parts[0]?.name === "VariableName") {
          const name = code.slice(parts[0].from, parts[0].to);
          shadowedConsts.add(name);
          constEnv.delete(name);
        }
      } else if (node.name === "PostfixExpression" || node.name === "UnaryExpression") {
        const parts = significantChildren(node);
        const target = parts.find((p) => p.name === "VariableName");
        const op = parts.find((p) => p.name === "ArithOp");
        if (target && op) {
          const opText = code.slice(op.from, op.to);
          if (opText === "++" || opText === "--") {
            const name = code.slice(target.from, target.to);
            shadowedConsts.add(name);
            constEnv.delete(name);
          }
        }
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        checkMutation(child);
      }
    };
    checkMutation(root);
  }

  // Zero-arg calls mean `{}`; a single object literal is the documented
  // fabric calling convention. For `pi.*` (non-native facade) calls, also
  // normalize the documented string-primary, `(primary, options)`, and
  // positional shorthands identically to quickjs-runtime.ts.
  #literalArgs(
    ref: string,
    nativeToolResult: boolean,
    callNode: SyntaxNode,
    code: string,
    constEnv: ReadonlyMap<string, unknown>,
    shadowed: ReadonlySet<string>,
  ): Record<string, unknown> | undefined {
    const argNodes = extractCallArgNodes(callNode);
    if (!argNodes) return undefined;
    if (argNodes.length === 0) return {};

    const values: unknown[] = [];
    for (const arg of argNodes) {
      const evaluated = evalStaticLezerExpr(arg, {
        source: code,
        constEnv,
        shadowed,
        allowNumberAddition: true,
        allowTypeAssertions: true,
      });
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

  #collectBindingsAndNativeAliases(node: SyntaxNode, code: string, into: Set<string>): void {
    const visit = (current: SyntaxNode): void => {
      if (current.name === "TypeAnnotation" || current.name === "TypeParamList" || current.name === "ObjectType") {
        return;
      }
      if (current.name === "VariableDeclaration") {
        const parsed = parseVariableDeclaration(current, code);
        if (parsed) {
          for (const decl of parsed.declarators) collectBindingNames(decl.target, code, into);
        }
      } else if (
        current.name === "FunctionDeclaration" ||
        current.name === "ClassDeclaration"
      ) {
        const nameNode = significantChildren(current).find((child) => child.name === "VariableDefinition");
        if (nameNode) into.add(code.slice(nameNode.from, nameNode.to));
      } else if (
        current.name === "FunctionExpression" ||
        current.name === "ArrowFunction" ||
        current.name === "MethodDeclaration"
      ) {
        const paramList = significantChildren(current).find((child) => child.name === "ParamList");
        if (paramList) collectBindingNames(paramList, code, into);
      } else if (current.name === "ImportDeclaration") {
        collectBindingNames(current, code, into);
      }

      // Also collect FunctionDeclaration parameters (which live in its ParamList).
      if (current.name === "FunctionDeclaration") {
        const paramList = significantChildren(current).find((child) => child.name === "ParamList");
        if (paramList) collectBindingNames(paramList, code, into);
      }

      // Aliases/mutations of the native facade can change what a dotted call means.
      if (current.name === "VariableName") {
        const name = code.slice(current.from, current.to);
        if (name === "tools" || name === "nativeTools") {
          let access: SyntaxNode = current;
          while (
            access.parent?.name === "MemberExpression" &&
            access.parent.firstChild?.from === access.from
          ) {
            access = access.parent;
          }
          if (!(access.parent?.name === "CallExpression" && access.parent.firstChild?.from === access.from)) {
            into.add(name);
          }
        }
      }

      for (let child = current.firstChild; child; child = child.nextSibling) {
        visit(child);
      }
    };
    visit(node);
  }
}
