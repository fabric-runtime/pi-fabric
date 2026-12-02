import ts from "typescript";
import { normalizePiArguments } from "../core/pi-arguments.js";
import { wrapFabricGuestCode } from "./transpile.js";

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

type EvalResult = { ok: true; value: unknown } | { ok: false };

const evalStatic = (
  node: ts.Expression,
  constEnv: ReadonlyMap<string, unknown>,
  strings: Readonly<Record<string, string>>,
): EvalResult => {
  if (ts.isParenthesizedExpression(node)) return evalStatic(node.expression, constEnv, strings);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { ok: true, value: node.text };
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const part = evalStatic(span.expression, constEnv, strings);
      if (!part.ok || (typeof part.value !== "string" && typeof part.value !== "number" && typeof part.value !== "boolean")) {
        return { ok: false };
      }
      out += String(part.value) + span.literal.text;
    }
    return { ok: true, value: out };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalStatic(node.left, constEnv, strings);
    const right = evalStatic(node.right, constEnv, strings);
    if (left.ok && right.ok && typeof left.value === "string" && (typeof right.value === "string" || typeof right.value === "number")) {
      return { ok: true, value: left.value + String(right.value) };
    }
    return { ok: false };
  }
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "π"
  ) {
    const key = node.name.text;
    if (Object.prototype.hasOwnProperty.call(strings, key)) {
      return { ok: true, value: strings[key] };
    }
    return { ok: false };
  }
  if (ts.isIdentifier(node) && constEnv.has(node.text)) {
    return { ok: true, value: constEnv.get(node.text) };
  }
  if (ts.isNumericLiteral(node)) {
    if (node.text.endsWith("n")) return { ok: false };
    const value = Number(node.text);
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(node.operand)
  ) {
    if (node.operand.text.endsWith("n")) return { ok: false };
    const value = Number(node.operand.text);
    if (!Number.isFinite(value)) return { ok: false };
    return { ok: true, value: node.operator === ts.SyntaxKind.MinusToken ? -value : value };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };
  if (ts.isArrayLiteralExpression(node)) {
    const items: unknown[] = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return { ok: false };
      const v = evalStatic(el, constEnv, strings);
      if (!v.ok) return { ok: false };
      items.push(v.value);
    }
    return { ok: true, value: items };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const obj: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        const name = prop.name.text;
        if (!constEnv.has(name)) return { ok: false };
        obj[name] = constEnv.get(name);
        continue;
      }
      if (!ts.isPropertyAssignment(prop)) return { ok: false };
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
      if (!key) return { ok: false };
      const v = evalStatic(prop.initializer, constEnv, strings);
      if (!v.ok) return { ok: false };
      obj[key] = v.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false };
};

const extractDottedRef = (
  expr: ts.Expression,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
): string | undefined => {
  const segments: string[] = [];
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur)) {
    segments.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return undefined;
  segments.unshift(cur.text);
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
  expr: ts.Expression,
  constEnv: ReadonlyMap<string, unknown>,
  strings: Readonly<Record<string, string>>,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
  canonicalFields?: Readonly<Record<string, readonly string[]>>,
): ZeroVmCall | undefined => {
  const inner = ts.isAwaitExpression(expr) ? expr.expression : expr;
  if (!ts.isCallExpression(inner)) return undefined;
  const ref = extractDottedRef(inner.expression, allowedRoots, unavailable);
  if (!ref) return undefined;

  const argValues: unknown[] = [];
  for (const arg of inner.arguments) {
    if (ts.isSpreadElement(arg)) return undefined;
    const ev = evalStatic(arg, constEnv, strings);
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
  expr: ts.Expression,
  constEnv: ReadonlyMap<string, unknown>,
  strings: Readonly<Record<string, string>>,
  allowedRoots: ReadonlySet<string>,
  unavailable: ReadonlySet<string>,
  canonicalFields?: Readonly<Record<string, readonly string[]>>,
): ZeroVmCall[] | undefined => {
  const awaited = ts.isAwaitExpression(expr) ? expr.expression : expr;
  if (
    !ts.isCallExpression(awaited) ||
    !ts.isPropertyAccessExpression(awaited.expression) ||
    !ts.isIdentifier(awaited.expression.expression) ||
    awaited.expression.expression.text !== "Promise" ||
    awaited.expression.name.text !== "all" ||
    awaited.arguments.length !== 1
  ) {
    return undefined;
  }
  const firstArg = awaited.arguments[0];
  if (!firstArg || !ts.isArrayLiteralExpression(firstArg)) {
    return undefined;
  }
  const calls: ZeroVmCall[] = [];
  for (const el of firstArg.elements) {
    if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return undefined;
    const call = parseDirectCall(el, constEnv, strings, allowedRoots, unavailable, canonicalFields);
    if (!call) return undefined;
    calls.push(call);
  }
  return calls.length > 0 ? calls : undefined;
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
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(
      "zero-vm.ts",
      wrapFabricGuestCode(code),
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TS,
    );
  } catch {
    return undefined;
  }
  // Bail cleanly on any syntax error so full tsc produces exact diagnostics.
  if ((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) {
    return undefined;
  }
  const fn = sf.statements[0];
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) return undefined;
  const stmts = fn.body.statements;
  if (stmts.length === 0) return undefined;

  const unavailable = options.unavailableProviders ?? new Set<string>();
  const strings = options.strings ?? {};
  // Exclude custom third-party providerGlobals so their lazy catalog declarations
  // still load via `guestTypeSources()` and dispatch through `fabric.$call`.
  const allowedRoots = DIRECT_PROVIDER_ROOTS;

  const constEnv = new Map<string, unknown>();
  let idx = 0;
  while (idx < stmts.length - 1) {
    const s = stmts[idx]!;
    if (!ts.isVariableStatement(s) || (s.declarationList.flags & ts.NodeFlags.Const) === 0) break;
    let allStatic = true;
    for (const d of s.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) {
        allStatic = false;
        break;
      }
      // Shadowing a provider root disqualifies Zero-VM bypass.
      if (allowedRoots.has(d.name.text)) return undefined;
      const ev = evalStatic(d.initializer, constEnv, strings);
      if (!ev.ok) {
        allStatic = false;
        break;
      }
      constEnv.set(d.name.text, ev.value);
    }
    if (!allStatic) break;
    idx++;
  }

  // Pattern A: `return await ns.fn(...)` or `return await Promise.all([...])`
  if (idx === stmts.length - 1) {
    const last = stmts[idx]!;
    if (!ts.isReturnStatement(last) || !last.expression) return undefined;
    const single = parseDirectCall(
      last.expression,
      constEnv,
      strings,
      allowedRoots,
      unavailable,
      options.piToolCanonicalFields,
    );
    if (single) return { kind: "single", call: single };
    const all = parsePromiseAll(
      last.expression,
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
    const declStmt = stmts[idx]!;
    const retStmt = stmts[idx + 1]!;
    if (
      !ts.isVariableStatement(declStmt) ||
      (declStmt.declarationList.flags & ts.NodeFlags.Const) === 0 ||
      declStmt.declarationList.declarations.length !== 1 ||
      !ts.isReturnStatement(retStmt) ||
      !retStmt.expression ||
      !ts.isObjectLiteralExpression(retStmt.expression)
    ) {
      return undefined;
    }
    const decl = declStmt.declarationList.declarations[0]!;
    if (!ts.isArrayBindingPattern(decl.name) || !decl.initializer) return undefined;
    const bindingNames: string[] = [];
    for (const el of decl.name.elements) {
      if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || el.dotDotDotToken || el.initializer) {
        return undefined;
      }
      bindingNames.push(el.name.text);
    }
    const calls = parsePromiseAll(
      decl.initializer,
      constEnv,
      strings,
      allowedRoots,
      unavailable,
      options.piToolCanonicalFields,
    );
    if (!calls || calls.length !== bindingNames.length) return undefined;
    const indexByName = new Map(bindingNames.map((name, i) => [name, i]));
    const propertyMap: Array<{ key: string; index: number }> = [];
    for (const prop of retStmt.expression.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        const index = indexByName.get(prop.name.text);
        if (index === undefined) return undefined;
        propertyMap.push({ key: prop.name.text, index });
      } else if (
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        ts.isIdentifier(prop.initializer)
      ) {
        const index = indexByName.get(prop.initializer.text);
        if (index === undefined) return undefined;
        propertyMap.push({ key: prop.name.text, index });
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
