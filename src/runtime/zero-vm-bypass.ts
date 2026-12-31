import type { SyntaxNode } from "@lezer/common";
import { normalizePiArguments } from "../core/pi-arguments.js";
import {
  evalStaticLezerExpr,
  extractCallArgNodes,
  extractMemberChain,
  hasSyntaxError,
  parseVariableDeclaration,
  significantChildren,
  tsLezerParser,
} from "./lezer-ts-eval.js";
import { wrapFabricGuestCode } from "./wrap-guest-code.js";

// Built-in Fabric provider namespaces that dispatch directly to ActionRegistry.invoke()
// without any guest-only wrapper logic, nested program runners (`programs.*`),
// orchestration budget wrappers (`agents.*`), or third-party provider globals
// whose catalog declarations are lazily loaded through `guestTypeSources`.
const DIRECT_PROVIDER_ROOTS: ReadonlySet<string> = new Set([
  "pi",
  "memory",
  "state",
  "mesh",
  "schema",
  "compact",
  "thinking",
  "decisions",
  "components",
  "tasks",
  "cache",
  "sessions",
  "prewalk",
  "jev",
  "extensions",
  "mcp",
]);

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

export interface ZeroVmCall {
  ref: string;
  args: Record<string, unknown>;
}

export type ZeroVmPlan =
  | { kind: "single"; call: ZeroVmCall }
  | { kind: "all"; calls: ZeroVmCall[] }
  | { kind: "all_object"; calls: ZeroVmCall[]; keys: string[]; bindingNames: string[]; propertyMap: Array<{ key: string; index: number }> };

export interface ZeroVmDetectOptions {
  /** Provided `fabric_exec` payloads (`π.<key>`). */
  strings?: Record<string, string>;
  /** Unavailable provider names (must fall through to tsc for diagnostics). */
  unavailableProviders?: ReadonlySet<string>;
  /** Extra custom provider globals exposed in this session. */
  providerGlobals?: readonly string[];
  /** Canonical fields map for overridden Pi core tools (matches quickjs-runtime.ts). */
  piToolCanonicalFields?: Readonly<Record<string, readonly string[]>>;
}

const unwrapAwait = (expr: SyntaxNode): SyntaxNode => {
  if (expr.name === "AwaitExpression") {
    const parts = significantChildren(expr);
    if (parts.length === 2 && parts[0]?.name === "await") return parts[1]!;
  }
  return expr;
};

const extractDottedRef = (
  expr: SyntaxNode,
  source: string,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
): string | undefined => {
  const segments = extractMemberChain(expr, source);
  if (!segments || segments.length < 2) return undefined;
  const root = segments[0]!;
  if (!allowedRoots.has(root) || unavailable.has(root)) return undefined;
  if (root === "mcp") {
    if (segments.length !== 3) return undefined;
    return segments.join(".");
  }
  if (segments.length !== 2) return undefined;
  const ref = `${root}.${segments[1]!}`;
  // `memory.walk` is implemented in QuickJS guest prelude, not a single provider action.
  if (ref === "memory.walk") return undefined;
  return ref;
};

const parseDirectCall = (
  expr: SyntaxNode,
  source: string,
  constEnv: ReadonlyMap<string, unknown>,
  strings: Readonly<Record<string, string>>,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
  canonicalFields?: Readonly<Record<string, readonly string[]>>,
): ZeroVmCall | undefined => {
  const inner = unwrapAwait(expr);
  if (inner.name !== "CallExpression") return undefined;
  const callParts = significantChildren(inner);
  if (callParts.length !== 2) return undefined;
  const ref = extractDottedRef(callParts[0]!, source, allowedRoots, unavailable);
  if (!ref) return undefined;

  const argNodes = extractCallArgNodes(inner);
  if (!argNodes) return undefined;

  const argValues: unknown[] = [];
  for (const arg of argNodes) {
    const ev = evalStaticLezerExpr(arg, { source, constEnv, strings });
    if (!ev.ok) return undefined;
    argValues.push(ev.value);
  }

  if (ref.startsWith("pi.")) {
    const toolName = ref.slice(3);
    let rawArgs: unknown;
    if (argValues.length === 0) {
      rawArgs = {};
    } else if (argValues.length === 1) {
      rawArgs = argValues[0];
    } else {
      const primary = PI_STRING_FIELDS[toolName];
      if (
        argValues.length === 2 &&
        typeof argValues[0] === "string" &&
        primary !== undefined &&
        argValues[1] !== null &&
        typeof argValues[1] === "object" &&
        !Array.isArray(argValues[1])
      ) {
        rawArgs = { ...(argValues[1] as Record<string, unknown>), [primary]: argValues[0] };
      } else {
        const order = PI_POSITIONAL_FIELDS[toolName];
        if (!order || argValues.length > order.length) return undefined;
        const positionalObj: Record<string, unknown> = {};
        for (let i = 0; i < argValues.length; i++) {
          if (argValues[i] !== undefined) positionalObj[order[i]!] = argValues[i];
        }
        rawArgs = positionalObj;
      }
    }
    // `settle: true` has guest-side error-to-envelope conversion in QuickJS; let QuickJS handle it.
    if (
      (toolName === "bash" || toolName === "powershell") &&
      typeof rawArgs === "object" &&
      rawArgs !== null &&
      !Array.isArray(rawArgs) &&
      (rawArgs as Record<string, unknown>).settle === true
    ) {
      return undefined;
    }
    const normalized = normalizePiArguments(
      toolName,
      rawArgs,
      canonicalFields?.[toolName] ? [...canonicalFields[toolName]!] : undefined,
    );
    if (typeof normalized !== "object" || normalized === null || Array.isArray(normalized)) {
      return undefined;
    }
    return { ref, args: normalized as Record<string, unknown> };
  }

  if (argValues.length === 0) return { ref, args: {} };
  if (
    argValues.length === 1 &&
    typeof argValues[0] === "object" &&
    argValues[0] !== null &&
    !Array.isArray(argValues[0])
  ) {
    return { ref, args: argValues[0] as Record<string, unknown> };
  }
  return undefined;
};

const parsePromiseAll = (
  expr: SyntaxNode,
  source: string,
  constEnv: ReadonlyMap<string, unknown>,
  strings: Readonly<Record<string, string>>,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
  canonicalFields?: Readonly<Record<string, readonly string[]>>,
): ZeroVmCall[] | undefined => {
  const awaited = unwrapAwait(expr);
  if (awaited.name !== "CallExpression") return undefined;
  const callParts = significantChildren(awaited);
  if (callParts.length !== 2) return undefined;
  const calleeChain = extractMemberChain(callParts[0]!, source);
  if (!calleeChain || calleeChain.length !== 2 || calleeChain[0] !== "Promise" || calleeChain[1] !== "all") {
    return undefined;
  }
  const args = extractCallArgNodes(awaited);
  if (!args || args.length !== 1 || args[0]?.name !== "ArrayExpression") return undefined;

  const arrayParts = significantChildren(args[0]);
  if (arrayParts.length < 2 || arrayParts[0]?.name !== "[" || arrayParts[arrayParts.length - 1]?.name !== "]") {
    return undefined;
  }
  const calls: ZeroVmCall[] = [];
  let expectExpr = true;
  for (let i = 1; i < arrayParts.length - 1; i++) {
    const el = arrayParts[i]!;
    if (el.name === ",") {
      if (expectExpr) return undefined;
      expectExpr = true;
      continue;
    }
    if (!expectExpr || el.name === "Spread") return undefined;
    const call = parseDirectCall(el, source, constEnv, strings, allowedRoots, unavailable, canonicalFields);
    if (!call) return undefined;
    calls.push(call);
    expectExpr = false;
  }
  return calls.length > 0 ? calls : undefined;
};

const returnExpressionOf = (stmt: SyntaxNode): SyntaxNode | undefined => {
  if (stmt.name !== "ReturnStatement") return undefined;
  const parts = significantChildren(stmt);
  if (parts.length < 2 || parts[0]?.name !== "return") return undefined;
  const expr = parts[1]!;
  return expr.name === ";" ? undefined : expr;
};

/**
 * Detect whether a `fabric_exec` TypeScript program is a pure forwarding wrapper
 * (single direct provider call, flat `Promise.all([...])`, or `const [a, b] =
 * await Promise.all([...]); return { a, b };`) that can bypass `tsc` and QuickJS
 * completely while preserving the exact `ActionRegistry.invoke()` pipeline.
 */
export const detectZeroVmPlan = (
  code: string,
  options: ZeroVmDetectOptions = {},
): ZeroVmPlan | undefined => {
  // Fast reject for obviously non-forwarding programs (loops, functions, conditionals, console/print).
  if (code.length > 16_384) return undefined;
  if (/\b(?:for|while|switch|try|catch|class|function|throw|new|print|console)\b/.test(code)) {
    return undefined;
  }
  const wrapped = wrapFabricGuestCode(code);
  const tree = tsLezerParser.parse(wrapped);
  // Bail cleanly on any syntax error so full checker produces exact diagnostics.
  if (hasSyntaxError(tree.topNode)) return undefined;

  const topStmts = significantChildren(tree.topNode);
  if (topStmts.length !== 1 || topStmts[0]?.name !== "FunctionDeclaration") return undefined;
  const fnBlock = significantChildren(topStmts[0]).find((child) => child.name === "Block");
  if (!fnBlock) return undefined;
  const blockChildren = significantChildren(fnBlock);
  if (blockChildren.length < 2 || blockChildren[0]?.name !== "{" || blockChildren[blockChildren.length - 1]?.name !== "}") {
    return undefined;
  }
  const stmts = blockChildren.slice(1, -1).filter((stmt) => stmt.name !== "EmptyStatement");
  if (stmts.length === 0) return undefined;

  const unavailable = options.unavailableProviders ?? new Set<string>();
  const strings = options.strings ?? {};
  // Exclude custom third-party providerGlobals so their lazy catalog declarations
  // still load via `guestTypeSources()` and dispatch through `fabric.$call`.
  const allowedRoots = DIRECT_PROVIDER_ROOTS;

  const constEnv = new Map<string, unknown>();
  let idx = 0;
  while (idx < stmts.length - 1) {
    const parsed = parseVariableDeclaration(stmts[idx]!, wrapped);
    if (!parsed || parsed.keyword !== "const" || parsed.declarators.length === 0) break;
    let allStatic = true;
    for (const decl of parsed.declarators) {
      if (decl.target.name !== "VariableDefinition" || !decl.initializer) {
        allStatic = false;
        break;
      }
      const name = wrapped.slice(decl.target.from, decl.target.to);
      // Shadowing a provider root disqualifies Zero-VM bypass.
      if (allowedRoots.has(name)) return undefined;
      const ev = evalStaticLezerExpr(decl.initializer, { source: wrapped, constEnv, strings });
      if (!ev.ok) {
        allStatic = false;
        break;
      }
      constEnv.set(name, ev.value);
    }
    if (!allStatic) break;
    idx++;
  }

  // Pattern A: `return await ns.fn(...)` or `return await Promise.all([...])`
  if (idx === stmts.length - 1) {
    const retExpr = returnExpressionOf(stmts[idx]!);
    if (!retExpr) return undefined;
    const single = parseDirectCall(
      retExpr,
      wrapped,
      constEnv,
      strings,
      allowedRoots,
      unavailable,
      options.piToolCanonicalFields,
    );
    if (single) return { kind: "single", call: single };
    const all = parsePromiseAll(
      retExpr,
      wrapped,
      constEnv,
      strings,
      allowedRoots,
      unavailable,
      options.piToolCanonicalFields,
    );
    if (all) return { kind: "all", calls: all };
    return undefined;
  }

  // Pattern B: `const [a, b] = await Promise.all([...]); return { a, b };`
  if (idx === stmts.length - 2) {
    const declParsed = parseVariableDeclaration(stmts[idx]!, wrapped);
    const retExpr = returnExpressionOf(stmts[idx + 1]!);
    if (
      !declParsed ||
      declParsed.keyword !== "const" ||
      declParsed.declarators.length !== 1 ||
      !retExpr ||
      retExpr.name !== "ObjectExpression"
    ) {
      return undefined;
    }
    const decl = declParsed.declarators[0]!;
    if (decl.target.name !== "ArrayPattern" || !decl.initializer) return undefined;
    const patParts = significantChildren(decl.target);
    if (patParts.length < 2 || patParts[0]?.name !== "[" || patParts[patParts.length - 1]?.name !== "]") {
      return undefined;
    }
    const bindingNames: string[] = [];
    let expectIdent = true;
    for (let i = 1; i < patParts.length - 1; i++) {
      const el = patParts[i]!;
      if (el.name === ",") {
        if (expectIdent) return undefined;
        expectIdent = true;
        continue;
      }
      if (!expectIdent || el.name !== "VariableDefinition") return undefined;
      bindingNames.push(wrapped.slice(el.from, el.to));
      expectIdent = false;
    }
    const calls = parsePromiseAll(
      decl.initializer,
      wrapped,
      constEnv,
      strings,
      allowedRoots,
      unavailable,
      options.piToolCanonicalFields,
    );
    if (!calls || calls.length !== bindingNames.length) return undefined;
    const indexByName = new Map(bindingNames.map((name, i) => [name, i]));
    const objParts = significantChildren(retExpr);
    if (objParts.length < 2 || objParts[0]?.name !== "{" || objParts[objParts.length - 1]?.name !== "}") {
      return undefined;
    }
    const propertyMap: Array<{ key: string; index: number }> = [];
    for (let i = 1; i < objParts.length - 1; i++) {
      const prop = objParts[i]!;
      if (prop.name === ",") continue;
      if (prop.name !== "Property") return undefined;
      const pParts = significantChildren(prop);
      if (pParts.length === 1 && pParts[0]?.name === "PropertyDefinition") {
        const key = wrapped.slice(pParts[0].from, pParts[0].to);
        const index = indexByName.get(key);
        if (index === undefined) return undefined;
        propertyMap.push({ key, index });
      } else if (
        pParts.length === 3 &&
        pParts[1]?.name === ":" &&
        pParts[2]?.name === "VariableName"
      ) {
        const keyNode = pParts[0]!;
        let key: string | undefined;
        if (keyNode.name === "PropertyDefinition") {
          key = wrapped.slice(keyNode.from, keyNode.to);
        } else if (keyNode.name === "String") {
          const rawKey = wrapped.slice(keyNode.from, keyNode.to);
          const ev = evalStaticLezerExpr(keyNode, { source: wrapped, constEnv, strings });
          if (ev.ok && typeof ev.value === "string") key = ev.value;
          else void rawKey;
        }
        if (key === undefined) return undefined;
        const valName = wrapped.slice(pParts[2].from, pParts[2].to);
        const index = indexByName.get(valName);
        if (index === undefined) return undefined;
        propertyMap.push({ key, index });
      } else {
        return undefined;
      }
    }
    return {
      kind: "all_object",
      calls,
      keys: propertyMap.map((entry) => entry.key),
      bindingNames,
      propertyMap,
    };
  }

  return undefined;
};
