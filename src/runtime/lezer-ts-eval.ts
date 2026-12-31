import { parser } from "@lezer/javascript";
import type { Parser, SyntaxNode } from "@lezer/common";

export const tsLezerParser: Parser = parser.configure({ dialect: "ts" });

const COMMENT_NODES = new Set(["LineComment", "BlockComment"]);

/** Non-comment direct children of a Lezer syntax node. */
export const significantChildren = (node: SyntaxNode): SyntaxNode[] => {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (!COMMENT_NODES.has(child.name)) out.push(child);
  }
  return out;
};

/** Returns true if the node or any descendant is a Lezer parse error node. */
export const hasSyntaxError = (root: SyntaxNode): boolean => {
  let bad = false;
  const cursor = root.cursor();
  do {
    if (cursor.type.isError) {
      bad = true;
      break;
    }
  } while (cursor.next());
  return bad;
};

const hexVal = (ch: string): number => {
  const c = ch.charCodeAt(0);
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
};

/** Decode a JS string or template chunk body (without surrounding quotes). */
const decodeJsEscapeBody = (body: string, isTemplate: boolean): string | undefined => {
  let out = "";
  const n = body.length;
  for (let i = 0; i < n; i++) {
    const ch = body[i]!;
    if (isTemplate && ch === "\r") {
      if (body[i + 1] === "\n") i++;
      out += "\n";
      continue;
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= n) return undefined;
    const next = body[++i]!;
    switch (next) {
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "v": out += "\v"; break;
      case "\\": out += "\\"; break;
      case "'": out += "'"; break;
      case "\"": out += "\""; break;
      case "`": out += "`"; break;
      case "$": out += "$"; break;
      case "\n": break; // line continuation
      case "\r":
        if (body[i + 1] === "\n") i++;
        break;
      case "0": {
        const peek = body[i + 1];
        if (peek !== undefined && peek >= "0" && peek <= "9") return undefined; // legacy octal
        out += "\0";
        break;
      }
      case "x": {
        if (i + 2 >= n) return undefined;
        const h1 = hexVal(body[i + 1]!);
        const h2 = hexVal(body[i + 2]!);
        if (h1 < 0 || h2 < 0) return undefined;
        out += String.fromCharCode((h1 << 4) | h2);
        i += 2;
        break;
      }
      case "u": {
        if (body[i + 1] === "{") {
          let j = i + 2;
          let value = 0;
          let digits = 0;
          while (j < n && body[j] !== "}") {
            const d = hexVal(body[j]!);
            if (d < 0) return undefined;
            value = (value << 4) | d;
            if (value > 0x10ffff) return undefined;
            digits++;
            j++;
          }
          if (digits === 0 || j >= n || body[j] !== "}") return undefined;
          out += String.fromCodePoint(value);
          i = j;
        } else {
          if (i + 4 >= n) return undefined;
          let value = 0;
          for (let k = 1; k <= 4; k++) {
            const d = hexVal(body[i + k]!);
            if (d < 0) return undefined;
            value = (value << 4) | d;
          }
          out += String.fromCharCode(value);
          i += 4;
        }
        break;
      }
      default:
        // Reject legacy octal escapes \1..\7; other identity escapes yield the char itself.
        if (next >= "1" && next <= "7") return undefined;
        out += next;
        break;
    }
  }
  return out;
};

const decodeJsStringLiteral = (raw: string): string | undefined => {
  if (raw.length < 2) return undefined;
  const quote = raw[0];
  if ((quote !== "'" && quote !== "\"") || raw[raw.length - 1] !== quote) return undefined;
  return decodeJsEscapeBody(raw.slice(1, -1), false);
};

const decodeJsNumberLiteral = (raw: string): number | undefined => {
  if (!raw || raw.endsWith("n")) return undefined;
  const cleaned = raw.replaceAll("_", "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
};

export type StaticEvalResult = { ok: true; value: unknown } | { ok: false };
const EVAL_FAIL: StaticEvalResult = { ok: false };

export interface StaticEvalOptions {
  source: string;
  constEnv: ReadonlyMap<string, unknown>;
  shadowed?: ReadonlySet<string>;
  strings?: Readonly<Record<string, string>>;
  allowNumberAddition?: boolean;
  allowTypeAssertions?: boolean;
  maxDepth?: number;
}

export const evalStaticLezerExpr = (
  node: SyntaxNode,
  opts: StaticEvalOptions,
  depth = 0,
): StaticEvalResult => {
  if (depth > (opts.maxDepth ?? 48) || node.type.isError) return EVAL_FAIL;
  const src = opts.source;
  const parts = significantChildren(node);

  switch (node.name) {
    case "ParenthesizedExpression": {
      if (parts.length !== 3 || parts[0]?.name !== "(" || parts[2]?.name !== ")") return EVAL_FAIL;
      return evalStaticLezerExpr(parts[1]!, opts, depth + 1);
    }

    case "PostfixExpression": {
      if (
        opts.allowTypeAssertions &&
        parts.length === 2 &&
        parts[1]?.name === "LogicOp" &&
        src.slice(parts[1].from, parts[1].to) === "!"
      ) {
        return evalStaticLezerExpr(parts[0]!, opts, depth + 1);
      }
      return EVAL_FAIL;
    }

    case "String": {
      const decoded = decodeJsStringLiteral(src.slice(node.from, node.to));
      return decoded === undefined ? EVAL_FAIL : { ok: true, value: decoded };
    }

    case "TemplateString": {
      const raw = src.slice(node.from, node.to);
      if (raw.length < 2 || raw[0] !== "`" || raw[raw.length - 1] !== "`") return EVAL_FAIL;
      let out = "";
      let cursor = node.from + 1;
      for (const child of parts) {
        if (child.name !== "Interpolation") continue;
        const chunk = decodeJsEscapeBody(src.slice(cursor, child.from), true);
        if (chunk === undefined) return EVAL_FAIL;
        out += chunk;
        const interpParts = significantChildren(child);
        if (
          interpParts.length !== 3 ||
          interpParts[0]?.name !== "InterpolationStart" ||
          interpParts[2]?.name !== "InterpolationEnd"
        ) {
          return EVAL_FAIL;
        }
        const evaluated = evalStaticLezerExpr(interpParts[1]!, opts, depth + 1);
        if (
          !evaluated.ok ||
          (typeof evaluated.value !== "string" &&
            typeof evaluated.value !== "number" &&
            typeof evaluated.value !== "boolean")
        ) {
          return EVAL_FAIL;
        }
        out += String(evaluated.value);
        cursor = child.to;
      }
      const tail = decodeJsEscapeBody(src.slice(cursor, node.to - 1), true);
      if (tail === undefined) return EVAL_FAIL;
      return { ok: true, value: out + tail };
    }

    case "BinaryExpression": {
      if (parts.length !== 3) return EVAL_FAIL;
      const op = parts[1]!;
      if (opts.allowTypeAssertions && (op.name === "as" || op.name === "satisfies")) {
        return evalStaticLezerExpr(parts[0]!, opts, depth + 1);
      }
      if (op.name === "ArithOp" && src.slice(op.from, op.to) === "+") {
        const left = evalStaticLezerExpr(parts[0]!, opts, depth + 1);
        const right = evalStaticLezerExpr(parts[2]!, opts, depth + 1);
        if (!left.ok || !right.ok) return EVAL_FAIL;
        if (typeof left.value === "string" && (typeof right.value === "string" || typeof right.value === "number")) {
          return { ok: true, value: left.value + String(right.value) };
        }
        if (opts.allowNumberAddition) {
          if (typeof right.value === "string" && typeof left.value === "number") {
            return { ok: true, value: String(left.value) + right.value };
          }
          if (typeof left.value === "number" && typeof right.value === "number" && Number.isFinite(left.value + right.value)) {
            return { ok: true, value: left.value + right.value };
          }
        }
      }
      return EVAL_FAIL;
    }

    case "MemberExpression": {
      if (
        opts.strings &&
        parts.length === 3 &&
        parts[0]?.name === "VariableName" &&
        parts[1]?.name === "." &&
        parts[2]?.name === "PropertyName" &&
        src.slice(parts[0].from, parts[0].to) === "π"
      ) {
        const key = src.slice(parts[2].from, parts[2].to);
        if (Object.prototype.hasOwnProperty.call(opts.strings, key)) {
          return { ok: true, value: opts.strings[key] };
        }
      }
      return EVAL_FAIL;
    }

    case "VariableName": {
      const name = src.slice(node.from, node.to);
      if (opts.shadowed?.has(name)) return EVAL_FAIL;
      if (opts.constEnv.has(name)) return { ok: true, value: opts.constEnv.get(name) };
      return EVAL_FAIL;
    }

    case "Number": {
      const value = decodeJsNumberLiteral(src.slice(node.from, node.to));
      return value === undefined ? EVAL_FAIL : { ok: true, value };
    }

    case "UnaryExpression": {
      if (parts.length !== 2 || parts[0]?.name !== "ArithOp" || parts[1]?.name !== "Number") {
        return EVAL_FAIL;
      }
      const op = src.slice(parts[0].from, parts[0].to);
      if (op !== "-" && op !== "+") return EVAL_FAIL;
      const value = decodeJsNumberLiteral(src.slice(parts[1].from, parts[1].to));
      if (value === undefined) return EVAL_FAIL;
      return { ok: true, value: op === "-" ? -value : value };
    }

    case "BooleanLiteral": {
      const raw = src.slice(node.from, node.to);
      if (raw === "true") return { ok: true, value: true };
      if (raw === "false") return { ok: true, value: false };
      return EVAL_FAIL;
    }

    case "null":
      return { ok: true, value: null };

    case "ArrayExpression": {
      if (parts.length < 2 || parts[0]?.name !== "[" || parts[parts.length - 1]?.name !== "]") {
        return EVAL_FAIL;
      }
      const items: unknown[] = [];
      let expectExpr = true;
      for (let i = 1; i < parts.length - 1; i++) {
        const el = parts[i]!;
        if (el.name === ",") {
          // Leading or consecutive comma = omitted hole, reject.
          if (expectExpr) return EVAL_FAIL;
          expectExpr = true;
          continue;
        }
        if (!expectExpr || el.name === "Spread") return EVAL_FAIL;
        const evaluated = evalStaticLezerExpr(el, opts, depth + 1);
        if (!evaluated.ok) return EVAL_FAIL;
        items.push(evaluated.value);
        expectExpr = false;
      }
      return { ok: true, value: items };
    }

    case "ObjectExpression": {
      if (parts.length < 2 || parts[0]?.name !== "{" || parts[parts.length - 1]?.name !== "}") {
        return EVAL_FAIL;
      }
      const obj: Record<string, unknown> = {};
      for (let i = 1; i < parts.length - 1; i++) {
        const prop = parts[i]!;
        if (prop.name === ",") continue;
        if (prop.name !== "Property") return EVAL_FAIL;
        const pParts = significantChildren(prop);
        // Shorthand property: `{ foo }` -> single PropertyDefinition
        if (pParts.length === 1 && pParts[0]?.name === "PropertyDefinition") {
          const name = src.slice(pParts[0].from, pParts[0].to);
          if (opts.shadowed?.has(name) || !opts.constEnv.has(name)) return EVAL_FAIL;
          obj[name] = opts.constEnv.get(name);
          continue;
        }
        // Standard `key: value`
        if (pParts.length === 3 && pParts[1]?.name === ":") {
          const keyNode = pParts[0]!;
          let key: string | undefined;
          if (keyNode.name === "PropertyDefinition") {
            key = src.slice(keyNode.from, keyNode.to);
          } else if (keyNode.name === "String") {
            key = decodeJsStringLiteral(src.slice(keyNode.from, keyNode.to));
          }
          if (key === undefined) return EVAL_FAIL;
          const evaluated = evalStaticLezerExpr(pParts[2]!, opts, depth + 1);
          if (!evaluated.ok) return EVAL_FAIL;
          obj[key] = evaluated.value;
          continue;
        }
        return EVAL_FAIL;
      }
      return { ok: true, value: obj };
    }

    default:
      return EVAL_FAIL;
  }
};

/** Extract dot-separated access chain (e.g. `mcp.exa.search` -> `["mcp", "exa", "search"]`). */
export const extractMemberChain = (node: SyntaxNode, source: string): string[] | undefined => {
  const segments: string[] = [];
  let cur: SyntaxNode = node;
  while (cur.name === "MemberExpression") {
    const parts = significantChildren(cur);
    if (parts.length !== 3 || parts[1]?.name !== "." || parts[2]?.name !== "PropertyName") {
      return undefined;
    }
    segments.unshift(source.slice(parts[2].from, parts[2].to));
    cur = parts[0]!;
  }
  if (cur.name !== "VariableName") return undefined;
  segments.unshift(source.slice(cur.from, cur.to));
  return segments;
};

/** Extract the argument expression nodes of a CallExpression's ArgList. Returns undefined on spread/error/unclosed. */
export const extractCallArgNodes = (callNode: SyntaxNode): SyntaxNode[] | undefined => {
  const parts = significantChildren(callNode);
  const argList = parts[parts.length - 1];
  if (!argList || argList.name !== "ArgList") return undefined;
  const argParts = significantChildren(argList);
  if (argParts.length < 2 || argParts[0]?.name !== "(" || argParts[argParts.length - 1]?.name !== ")") {
    return undefined;
  }
  const args: SyntaxNode[] = [];
  let expectExpr = true;
  for (let i = 1; i < argParts.length - 1; i++) {
    const item = argParts[i]!;
    if (item.name === ",") {
      if (expectExpr) return undefined;
      expectExpr = true;
      continue;
    }
    if (!expectExpr || item.name === "Spread" || item.type.isError) return undefined;
    args.push(item);
    expectExpr = false;
  }
  return args;
};

export interface ParsedVariableDeclarator {
  target: SyntaxNode;
  initializer?: SyntaxNode;
}

/** Parse a `VariableDeclaration` into its keyword (`const` | `let` | `var`) and declarators. */
export const parseVariableDeclaration = (
  stmt: SyntaxNode,
  source: string,
): { keyword: string; declarators: ParsedVariableDeclarator[] } | undefined => {
  if (stmt.name !== "VariableDeclaration") return undefined;
  const parts = significantChildren(stmt);
  if (parts.length < 2) return undefined;
  const keyword = source.slice(parts[0]!.from, parts[0]!.to);
  if (keyword !== "const" && keyword !== "let" && keyword !== "var") return undefined;

  const declarators: ParsedVariableDeclarator[] = [];
  let i = 1;
  while (i < parts.length) {
    const target = parts[i]!;
    if (target.name === ";") break;
    if (target.name === ",") {
      i++;
      continue;
    }
    i++;
    // Skip optional `: Type` or `!` definite assignment assertion
    while (i < parts.length && (parts[i]!.name === "TypeAnnotation" || parts[i]!.name === "LogicOp")) {
      i++;
    }
    let initializer: SyntaxNode | undefined;
    if (i < parts.length && parts[i]!.name === "Equals") {
      i++;
      if (i < parts.length && parts[i]!.name !== "," && parts[i]!.name !== ";") {
        initializer = parts[i]!;
        i++;
      }
    }
    declarators.push({ target, ...(initializer ? { initializer } : {}) });
    if (i < parts.length && parts[i]!.name === ",") i++;
  }
  return { keyword, declarators };
};

/** Collect all runtime `VariableDefinition` names inside a binding pattern or ParamList (skipping type annotations). */
export const collectBindingNames = (node: SyntaxNode, source: string, into: Set<string>): void => {
  if (node.name === "TypeAnnotation" || node.name === "TypeParamList" || node.name === "ObjectType") {
    return;
  }
  if (node.name === "VariableDefinition") {
    into.add(source.slice(node.from, node.to));
    return;
  }
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (COMMENT_NODES.has(child.name)) continue;
    // Don't descend into default-value initializers (e.g. `const { a = foo } = x`).
    if (child.name === "Equals") break;
    collectBindingNames(child, source, into);
  }
};
