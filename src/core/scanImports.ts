/**
 * A small, allocation-light scanner that finds module references in JS/TS/JSX
 * (and the <script> parts of Vue/Svelte/Astro files) without a full parser.
 *
 * It skips comments, strings, template literals and regex literals, then
 * recognises:
 *   import x, { a, type B } from 'pkg'     import * as ns from 'pkg'
 *   import 'pkg'                            import type { T } from 'pkg'
 *   export * from 'pkg'                     export { a as b } from 'pkg'
 *   import('pkg')                           require('pkg')
 *
 * Recovery rule: a quote that is not closed before the end of the line is not
 * a string (JS strings cannot span raw newlines). This keeps JSX text such as
 * "Don't" from derailing the scan.
 */

/** Characters one line may spend on slashes that turn out not to start a regex. */
const REGEX_FAIL_BUDGET = 8192;

export type ImportKind = 'static' | 'reexport' | 'side-effect' | 'dynamic' | 'require';

export interface ImportRef {
  /** The module specifier exactly as written. */
  specifier: string;
  kind: ImportKind;
  /** Named bindings taken from the module (original export names). */
  names: string[];
  /** True when the default export is used. */
  usesDefault: boolean;
  /** True when the whole module is taken (namespace, star re-export, require, dynamic). */
  usesAll: boolean;
  /** True when the statement only brings in types and costs nothing at runtime. */
  typeOnly: boolean;
  /** Offset of the first character of the statement. */
  start: number;
  /** Offset just after the closing quote of the specifier. */
  end: number;
}

const enum Ch {
  Tab = 9, LF = 10, CR = 13, Space = 32, Bang = 33, DQuote = 34, Dollar = 36, Percent = 37,
  Amp = 38, SQuote = 39, LParen = 40, RParen = 41, Star = 42, Plus = 43, Comma = 44, Minus = 45,
  Dot = 46, Slash = 47, Colon = 58, Semi = 59, Lt = 60, Eq = 61, Gt = 62, Question = 63,
  LBracket = 91, Backslash = 92, RBracket = 93, Caret = 94, Backtick = 96, LBrace = 123,
  Pipe = 124, RBrace = 125, Tilde = 126,
}

function isIdentStart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === Ch.Dollar || c > 127;
}
function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}
function isSpace(c: number): boolean {
  return c === Ch.Space || c === Ch.Tab || c === Ch.LF || c === Ch.CR || c === 0xa0 || c === 0xfeff;
}

/** Characters after which a `/` starts a regex literal rather than a division. */
const REGEX_PRECEDERS = new Set<number>([
  Ch.LParen, Ch.Comma, Ch.Eq, Ch.Colon, Ch.LBracket, Ch.Bang, Ch.Amp, Ch.Pipe, Ch.Question,
  Ch.LBrace, Ch.RBrace, Ch.Semi, Ch.Plus, Ch.Minus, Ch.Star, Ch.Percent, Ch.Lt, Ch.Gt,
  Ch.Tilde, Ch.Caret,
]);
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

export function scanImports(src: string): ImportRef[] {
  const out: ImportRef[] = [];
  const n = src.length;
  let i = 0;
  /** Last significant (non-space, non-comment) char code, or 0 at start. */
  let prev = 0;
  /** Last identifier/keyword read, used for regex detection after keywords. */
  let prevWord = '';
  /** Stack of brace depths at which a template literal `${` was opened. */
  const templateStack: number[] = [];
  let braceDepth = 0;

  // ---------- low-level helpers (operate on a cursor `p`) ----------

  /** Skip whitespace and comments from p, return new position. */
  const skipTrivia = (p: number): number => {
    while (p < n) {
      const c = src.charCodeAt(p);
      if (isSpace(c)) { p++; continue; }
      if (c === Ch.Slash) {
        const d = src.charCodeAt(p + 1);
        if (d === Ch.Slash) { p = lineEnd(p); continue; }
        if (d === Ch.Star) {
          const close = src.indexOf('*/', p + 2);
          p = close < 0 ? n : close + 2;
          continue;
        }
      }
      break;
    }
    return p;
  };
  const lineEnd = (p: number): number => {
    while (p < n) {
      const c = src.charCodeAt(p);
      if (c === Ch.LF || c === Ch.CR) break;
      p++;
    }
    return p;
  };
  /** If a plain string literal starts at p, return [value, endAfterQuote], else null. */
  const readString = (p: number): [string, number] | null => {
    const q = src.charCodeAt(p);
    if (q !== Ch.SQuote && q !== Ch.DQuote) return null;
    let j = p + 1;
    let value = '';
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === q) return [value, j + 1];
      if (c === Ch.LF || c === Ch.CR) return null;
      if (c === Ch.Backslash) { value += src[j + 1] ?? ''; j += 2; continue; }
      value += src[j];
      j++;
    }
    return null;
  };
  const readIdent = (p: number): [string, number] | null => {
    if (p >= n || !isIdentStart(src.charCodeAt(p))) return null;
    let j = p + 1;
    while (j < n && isIdentPart(src.charCodeAt(j))) j++;
    return [src.slice(p, j), j];
  };
  /** Skip a string literal starting at p (quote char). Returns end, or p+1 if unterminated on the line. */
  const skipString = (p: number): number => {
    const q = src.charCodeAt(p);
    let j = p + 1;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === q) return j + 1;
      if (c === Ch.Backslash) { j += 2; continue; }
      if (c === Ch.LF || c === Ch.CR) return p + 1; // recovery: not a string
      j++;
    }
    return p + 1;
  };
  // A '/' that is not a regex after all costs a scan to the end of its line.
  // Text made of such slashes would cost that for every character, so failed
  // scans share a budget per line: past it, '/' on that line is not tried again.
  let failEnd = -1;
  let failCost = 0;
  const failed = (p: number, end: number): number => {
    failCost = end === failEnd ? failCost + (end - p) : end - p;
    failEnd = end;
    return p + 1;
  };
  /** Skip a regex literal starting at p ('/'). */
  const skipRegex = (p: number): number => {
    if (p < failEnd && failCost > REGEX_FAIL_BUDGET) return p + 1;
    let j = p + 1;
    let inClass = false;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === Ch.Backslash) { j += 2; continue; }
      if (c === Ch.LF || c === Ch.CR) return failed(p, j); // not a regex after all
      if (inClass) { if (c === Ch.RBracket) inClass = false; }
      else if (c === Ch.LBracket) inClass = true;
      else if (c === Ch.Slash) { j++; while (j < n && isIdentPart(src.charCodeAt(j))) j++; return j; }
      j++;
    }
    return failed(p, n);
  };
  /** Scan template literal body from p (just after '`' or '}' closing an expression). */
  const skipTemplateBody = (p: number): number => {
    let j = p;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === Ch.Backslash) { j += 2; continue; }
      if (c === Ch.Backtick) return j + 1;
      if (c === Ch.Dollar && src.charCodeAt(j + 1) === Ch.LBrace) {
        templateStack.push(braceDepth);
        braceDepth++;
        return j + 2;
      }
      j++;
    }
    return n;
  };

  // ---------- statement parsers ----------

  /** Parse `{ a, b as c, type T, "x-y" as z }` at p. Returns names, typeOnly-all flag, end. */
  const parseBraces = (p: number): { names: string[]; allTypes: boolean; end: number } | null => {
    let j = p + 1;
    const names: string[] = [];
    let entries = 0;
    let typeEntries = 0;
    for (;;) {
      j = skipTrivia(j);
      const c = src.charCodeAt(j);
      if (c === Ch.RBrace) return { names, allTypes: entries > 0 && typeEntries === entries, end: j + 1 };
      if (c === Ch.Comma) { j++; continue; }
      let name: string;
      let isType = false;
      const str = readString(j);
      if (str) { name = str[0]; j = str[1]; }
      else {
        const id = readIdent(j);
        if (!id) return null;
        name = id[0]; j = id[1];
        if (name === 'type') {
          // `type X` is an inline type modifier; `type`, `type,` and `type as y` bind a name "type".
          const k = skipTrivia(j);
          const next = src.charCodeAt(k);
          const nextId = readIdent(k);
          if (next !== Ch.Comma && next !== Ch.RBrace && nextId?.[0] !== 'as') {
            const id2 = nextId ?? readString(k);
            if (!id2) return null;
            name = id2[0]; j = id2[1]; isType = true;
          }
        }
      }
      // optional `as alias`
      const k = skipTrivia(j);
      const asKw = readIdent(k);
      if (asKw && asKw[0] === 'as') {
        const k2 = skipTrivia(asKw[1]);
        const alias = readIdent(k2) ?? readString(k2);
        if (!alias) return null;
        j = alias[1];
      }
      entries++;
      if (isType) typeEntries++;
      else names.push(name);
    }
  };
  /** Expect `from '<spec>'` at p. */
  const parseFrom = (p: number): [string, number] | null => {
    const j = skipTrivia(p);
    const kw = readIdent(j);
    if (!kw || kw[0] !== 'from') return null;
    return readString(skipTrivia(kw[1]));
  };

  const parseImport = (start: number, p: number): number => {
    let j = skipTrivia(p);
    const c = src.charCodeAt(j);
    if (c === Ch.Dot) return p; // import.meta
    if (c === Ch.LParen) {
      const s = readString(skipTrivia(j + 1));
      if (s) {
        const close = skipTrivia(s[1]);
        if (src.charCodeAt(close) === Ch.RParen || src.charCodeAt(close) === Ch.Comma) {
          out.push(ref(s[0], 'dynamic', [], false, true, false, start, s[1]));
          return s[1];
        }
      }
      return p;
    }
    const side = readString(j);
    if (side) {
      out.push(ref(side[0], 'side-effect', [], false, false, false, start, side[1]));
      return side[1];
    }

    let typeOnly = false;
    let names: string[] = [];
    let usesDefault = false;
    let usesAll = false;

    let id = readIdent(j);
    if (id && id[0] === 'type') {
      // `import type X ...` unless `type` is itself the default binding (`import type from 'x'`, `import type, {a} from`)
      const k = skipTrivia(id[1]);
      const nextId = readIdent(k);
      const nextC = src.charCodeAt(k);
      const typeIsBinding = (nextId && nextId[0] === 'from' && readString(skipTrivia(nextId[1]))) || nextC === Ch.Comma;
      if (!typeIsBinding) { typeOnly = true; j = k; id = readIdent(j); }
    }
    if (id) {
      usesDefault = true;
      j = skipTrivia(id[1]);
      if (src.charCodeAt(j) === Ch.Eq) return p; // TS `import x = require(...)`: require() is picked up separately
      if (src.charCodeAt(j) === Ch.Comma) j = skipTrivia(j + 1);
      else {
        const f = parseFrom(j);
        if (!f) return p;
        out.push(ref(f[0], 'static', names, usesDefault && !typeOnly, false, typeOnly, start, f[1]));
        return f[1];
      }
    }
    const c2 = src.charCodeAt(j);
    if (c2 === Ch.Star) {
      const asKw = readIdent(skipTrivia(j + 1));
      if (!asKw || asKw[0] !== 'as') return p;
      const ns = readIdent(skipTrivia(asKw[1]));
      if (!ns) return p;
      usesAll = true;
      j = ns[1];
    } else if (c2 === Ch.LBrace) {
      const b = parseBraces(j);
      if (!b) return p;
      names = b.names;
      if (b.allTypes && !usesDefault) typeOnly = true;
      j = b.end;
    } else if (!usesDefault) {
      return p;
    }
    const f = parseFrom(j);
    if (!f) return p;
    const isType = typeOnly;
    out.push(ref(f[0], 'static', isType ? [] : names, usesDefault && !isType, usesAll && !isType, isType, start, f[1]));
    return f[1];
  };

  const parseExport = (start: number, p: number): number => {
    let j = skipTrivia(p);
    let typeOnly = false;
    const id = readIdent(j);
    if (id && id[0] === 'type') {
      const k = skipTrivia(id[1]);
      const c = src.charCodeAt(k);
      if (c === Ch.LBrace || c === Ch.Star) { typeOnly = true; j = k; }
      else return p;
    }
    const c = src.charCodeAt(j);
    if (c === Ch.Star) {
      let k = skipTrivia(j + 1);
      const asKw = readIdent(k);
      if (asKw && asKw[0] === 'as') {
        const ns = readIdent(skipTrivia(asKw[1])) ?? readString(skipTrivia(asKw[1]));
        if (!ns) return p;
        k = ns[1];
      }
      const f = parseFrom(k);
      if (!f) return p;
      out.push(ref(f[0], 'reexport', [], false, !typeOnly, typeOnly, start, f[1]));
      return f[1];
    }
    if (c === Ch.LBrace) {
      const b = parseBraces(j);
      if (!b) return p;
      const f = parseFrom(b.end);
      if (!f) return b.end; // local `export { a }`, nothing to measure
      const t = typeOnly || b.allTypes;
      out.push(ref(f[0], 'reexport', t ? [] : b.names, false, false, t, start, f[1]));
      return f[1];
    }
    return p;
  };

  const parseRequire = (start: number, p: number): number => {
    const j = skipTrivia(p);
    if (src.charCodeAt(j) !== Ch.LParen) return p;
    const s = readString(skipTrivia(j + 1));
    if (!s) return p;
    if (src.charCodeAt(skipTrivia(s[1])) !== Ch.RParen) return p;
    out.push(ref(s[0], 'require', [], false, true, false, start, s[1]));
    return s[1];
  };

  // ---------- main loop ----------

  while (i < n) {
    const c = src.charCodeAt(i);
    if (isSpace(c)) { i++; continue; }
    if (c === Ch.Slash) {
      const d = src.charCodeAt(i + 1);
      if (d === Ch.Slash) { i = lineEnd(i); continue; }
      if (d === Ch.Star) { const close = src.indexOf('*/', i + 2); i = close < 0 ? n : close + 2; continue; }
      if (prev === 0 || REGEX_PRECEDERS.has(prev) || REGEX_KEYWORDS.has(prevWord)) {
        i = skipRegex(i);
        prev = Ch.RParen; prevWord = '';
        continue;
      }
      prev = c; prevWord = ''; i++;
      continue;
    }
    if (c === Ch.SQuote || c === Ch.DQuote) { i = skipString(i); prev = Ch.DQuote; prevWord = ''; continue; }
    if (c === Ch.Backtick) { i = skipTemplateBody(i + 1); prev = Ch.Backtick; prevWord = ''; continue; }
    if (c === Ch.LBrace) { braceDepth++; prev = c; prevWord = ''; i++; continue; }
    if (c === Ch.RBrace) {
      braceDepth--;
      if (templateStack.length && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        i = skipTemplateBody(i + 1);
        prev = Ch.Backtick; prevWord = '';
        continue;
      }
      prev = c; prevWord = ''; i++;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentPart(src.charCodeAt(j))) j++;
      const word = src.slice(i, j);
      const memberAccess = prev === Ch.Dot;
      let next = j;
      if (!memberAccess) {
        if (word === 'import') next = parseImport(i, j);
        else if (word === 'export') next = parseExport(i, j);
        else if (word === 'require') next = parseRequire(i, j);
      }
      if (next !== j) { prev = Ch.Semi; prevWord = ''; i = next; continue; }
      prev = 65; // any identifier char
      prevWord = word;
      i = j;
      continue;
    }
    prev = c; prevWord = ''; i++;
  }
  return out;
}

function ref(
  specifier: string, kind: ImportKind, names: string[], usesDefault: boolean, usesAll: boolean,
  typeOnly: boolean, start: number, end: number,
): ImportRef {
  return { specifier, kind, names, usesDefault, usesAll, typeOnly, start, end };
}
