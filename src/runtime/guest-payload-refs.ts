// Pure, zero-dependency, Worker-safe lexical extractor for static `π.<key>`
// accesses. Avoids importing `typescript` so QuickJS and fast-mode paths never
// pull the compiler into memory just to detect payload references.

export const mayReferencePayloads = (code: string): boolean => code.includes("π") || code.includes("\\u");

const IDENT_START_RE = /^[\p{ID_Start}$_]$/u;
const IDENT_CONT_RE = /^[\p{ID_Continue}$\u200c\u200d]$/u;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof",
  "in", "instanceof", "of", "new", "await", "yield", "else", "do",
]);

const REGEX_PRECEDING_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "!", "~",
  "+", "-", "*", "/", "%", "&", "|", "^", "=", "<", ">",
]);

const hexValue = (ch: string): number => {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
};

const readUnicodeEscape = (source: string, index: number): { char: string; nextIndex: number } | undefined => {
  if (source[index] !== "\\" || source[index + 1] !== "u") return undefined;
  const n = source.length;
  if (source[index + 2] === "{") {
    let i = index + 3;
    let value = 0;
    let digits = 0;
    while (i < n && source[i] !== "}") {
      const d = hexValue(source[i]!);
      if (d < 0) return undefined;
      value = (value << 4) | d;
      if (value > 0x10ffff) return undefined;
      digits++;
      i++;
    }
    if (digits === 0 || i >= n || source[i] !== "}") return undefined;
    return { char: String.fromCodePoint(value), nextIndex: i + 1 };
  }
  if (index + 6 > n) return undefined;
  let value = 0;
  for (let i = index + 2; i < index + 6; i++) {
    const d = hexValue(source[i]!);
    if (d < 0) return undefined;
    value = (value << 4) | d;
  }
  return { char: String.fromCharCode(value), nextIndex: index + 6 };
};

const readCodePoint = (source: string, index: number): { char: string; nextIndex: number } | undefined => {
  if (index >= source.length) return undefined;
  if (source[index] === "\\") return readUnicodeEscape(source, index);
  const cp = source.codePointAt(index)!;
  return { char: String.fromCodePoint(cp), nextIndex: index + (cp > 0xffff ? 2 : 1) };
};

const readIdentifier = (source: string, start: number): { name: string; nextIndex: number } | undefined => {
  const first = readCodePoint(source, start);
  if (!first || !IDENT_START_RE.test(first.char)) return undefined;
  let name = first.char;
  let i = first.nextIndex;
  while (i < source.length) {
    const next = readCodePoint(source, i);
    if (!next || !IDENT_CONT_RE.test(next.char)) break;
    name += next.char;
    i = next.nextIndex;
  }
  return { name, nextIndex: i };
};

const skipWhitespaceAndComments = (source: string, start: number): number => {
  const n = source.length;
  let i = start;
  while (i < n) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\u00a0" || ch === "\ufeff") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    break;
  }
  return i;
};

/**
 * Extract static `π.<key>` payload keys directly from JS/TS source text.
 * Excludes strings, template text, comments, and regex literals, decodes
 * Unicode identifier escapes (e.g. `\u03c0.body`), and ignores property
 * accesses like `obj.π.key`.
 */
export function collectGuestPayloadKeysFromCode(source: string): string[] {
  if (!mayReferencePayloads(source)) return [];
  const keys = new Set<string>();
  const n = source.length;
  let i = 0;
  let prevTokenKind: "start" | "dot" | "ident" | "other" = "start";
  let canStartRegex = true;
  // Track brace depth inside template `${...}` expressions so closing `}` resumes template text.
  const templateBraceDepths: number[] = [];

  const scanTemplateChunk = (start: number): number => {
    let j = start;
    while (j < n) {
      const ch = source[j]!;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "`") {
        prevTokenKind = "other";
        canStartRegex = false;
        return j + 1;
      }
      if (ch === "$" && source[j + 1] === "{") {
        templateBraceDepths.push(0);
        prevTokenKind = "start";
        canStartRegex = true;
        return j + 2;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const afterWs = skipWhitespaceAndComments(source, i);
    if (afterWs !== i) {
      i = afterWs;
      if (i >= n) break;
    }

    const ch = source[i]!;

    // Single or double quoted string literal
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") i += 2;
        else i++;
      }
      if (i < n) i++;
      prevTokenKind = "other";
      canStartRegex = false;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      i = scanTemplateChunk(i + 1);
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/" && canStartRegex) {
      i++;
      let inClass = false;
      while (i < n) {
        const rc = source[i]!;
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < n && /[a-zA-Z]/.test(source[i]!)) i++;
          break;
        } else if (rc === "\n" || rc === "\r") {
          break;
        }
        i++;
      }
      prevTokenKind = "other";
      canStartRegex = false;
      continue;
    }

    // Braces inside template `${...}` expressions
    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]! += 1;
      i++;
      prevTokenKind = "other";
      canStartRegex = true;
      continue;
    }
    if (ch === "}" && templateBraceDepths.length > 0) {
      const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
      if (depth === 0) {
        templateBraceDepths.pop();
        i = scanTemplateChunk(i + 1);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      i++;
      prevTokenKind = "other";
      canStartRegex = true;
      continue;
    }

    // Identifier (including Unicode escapes)
    const ident = readIdentifier(source, i);
    if (ident) {
      if (ident.name === "π" && prevTokenKind !== "dot") {
        const afterIdent = skipWhitespaceAndComments(source, ident.nextIndex);
        let propStart = -1;
        if (source[afterIdent] === "." && source[afterIdent + 1] !== ".") {
          propStart = skipWhitespaceAndComments(source, afterIdent + 1);
        } else if (source[afterIdent] === "?" && source[afterIdent + 1] === "." && !/[0-9]/.test(source[afterIdent + 2] ?? "")) {
          propStart = skipWhitespaceAndComments(source, afterIdent + 2);
        }
        if (propStart >= 0) {
          const prop = readIdentifier(source, propStart);
          if (prop) {
            keys.add(prop.name);
            i = prop.nextIndex;
            prevTokenKind = "ident";
            canStartRegex = false;
            continue;
          }
        }
      }
      i = ident.nextIndex;
      prevTokenKind = "ident";
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(ident.name);
      continue;
    }

    // Numeric literal (avoid misinterpreting decimal dots as property access)
    if (ch >= "0" && ch <= "9") {
      i++;
      while (i < n && /[\w.]/.test(source[i]!)) i++;
      prevTokenKind = "other";
      canStartRegex = false;
      continue;
    }

    // Property access dot / optional chaining
    if (ch === "." && source[i + 1] !== ".") {
      i++;
      prevTokenKind = "dot";
      canStartRegex = false;
      continue;
    }
    if (ch === "?" && source[i + 1] === "." && !/[0-9]/.test(source[i + 2] ?? "")) {
      i += 2;
      prevTokenKind = "dot";
      canStartRegex = false;
      continue;
    }

    // Punctuation / operators
    if (ch === "+" && source[i + 1] === "+") {
      i += 2;
      prevTokenKind = "other";
      canStartRegex = false;
      continue;
    }
    if (ch === "-" && source[i + 1] === "-") {
      i += 2;
      prevTokenKind = "other";
      canStartRegex = false;
      continue;
    }
    i++;
    prevTokenKind = "other";
    canStartRegex = REGEX_PRECEDING_PUNCT.has(ch);
  }

  return [...keys];
}

/** Backwards-compatible wrapper accepting either source text or a `{ getText(): string }` AST node. */
export function collectGuestPayloadKeys(source: string | { getText(): string }): string[] {
  return collectGuestPayloadKeysFromCode(typeof source === "string" ? source : source.getText());
}
