/**
 * Exact byte attribution from a source map: every byte of a generated file is
 * charged to the original source that produced it (or to "unmapped").
 *
 * This is what makes build numbers exact rather than estimated: it reads what
 * your bundler actually emitted, whatever the bundler is (webpack, Vite/Rollup,
 * esbuild, Next.js, Parcel…), because they all write standard v3 source maps.
 */

export const UNMAPPED = -1;

const B64 = new Int8Array(128).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => { B64[c.charCodeAt(0)] = i; });

/**
 * Walks the `mappings` string and reports each segment's generated line, column
 * and source index (UNMAPPED for 1-field segments). Allocation-free hot loop.
 */
export function forEachSegment(mappings: string, cb: (line: number, col: number, source: number) => void): void {
  let line = 0;
  let col = 0;
  let source = 0;
  let field = 0;
  let segmentSource = UNMAPPED;
  let value = 0;
  let shift = 0;
  const n = mappings.length;
  for (let i = 0; i <= n; i++) {
    const c = i < n ? mappings.charCodeAt(i) : 59; // virtual ';' flushes the last segment
    if (c === 44 /* , */ || c === 59 /* ; */) {
      if (field > 0) cb(line, col, field >= 4 ? segmentSource : UNMAPPED);
      field = 0;
      segmentSource = UNMAPPED;
      if (c === 59) { line++; col = 0; }
      continue;
    }
    const digit = c < 128 ? B64[c] : -1;
    if (digit < 0) throw new Error(`invalid base64 VLQ character at ${i}`);
    value += (digit & 31) << shift;
    if (digit & 32) { shift += 5; continue; }
    const decoded = value & 1 ? -(value >>> 1) : value >>> 1;
    value = 0;
    shift = 0;
    switch (field) {
      case 0: col += decoded; break;
      case 1: source += decoded; segmentSource = source; break;
      default: break; // original line/column/name: not needed for attribution
    }
    field++;
  }
}

/** Segments per generated line, flat: [col, src, col, src, ...]. */
export type SegmentLines = Array<number[] | undefined>;

/**
 * Limits on one source map. A real bundle of tens of megabytes stays far below
 * them; a hostile map ("A;" repeated) would otherwise cost about a hundred
 * times its size in memory.
 */
export const MAX_SEGMENTS = 8_000_000;
export const MAX_LINES = 2_000_000;

class Budget {
  private segments = 0;
  private lines = 0;
  /** Counts one segment; `fresh` when it opens a line. Throws past the limits. */
  take(fresh: boolean): void {
    if (++this.segments > MAX_SEGMENTS || (fresh && ++this.lines > MAX_LINES)) throw new Error('source map too large to read');
  }
}

function push(lines: SegmentLines, budget: Budget, line: number, col: number, src: number): void {
  const at = lines[line];
  budget.take(!at);
  // A literal, not [] + push: an empty array that grows reserves room for 17 items.
  if (at) at.push(col, src); else lines[line] = [col, src];
}

export function decodeLines(mappings: string): SegmentLines {
  const lines: SegmentLines = [];
  const budget = new Budget();
  forEachSegment(mappings, (line, col, src) => push(lines, budget, line, col, src));
  return lines;
}

export interface MapSection {
  offset?: { line?: number; column?: number };
  map?: { sources?: unknown; sourceRoot?: unknown; mappings?: unknown };
}

/**
 * Flattens an indexed source map (`sections`, written by some bundlers and by
 * tools that concatenate files) into one list of sources and one set of lines.
 * Each section's segments are shifted to where the section starts.
 */
export function flattenSections(sections: MapSection[]): { sources: string[]; lines: SegmentLines } {
  const sources: string[] = [];
  const lines: SegmentLines = [];
  const budget = new Budget();
  for (const s of sections) {
    const map = s?.map;
    if (!map || typeof map.mappings !== 'string' || !Array.isArray(map.sources)) continue;
    const baseLine = Math.min(MAX_LINES, Math.max(0, Math.floor(Number(s.offset?.line) || 0)));
    const baseCol = Math.max(0, Number(s.offset?.column) || 0);
    const baseSource = sources.length;
    const root = typeof map.sourceRoot === 'string' && map.sourceRoot ? map.sourceRoot.replace(/\/?$/, '/') : '';
    for (const src of map.sources) sources.push(root + String(src ?? ''));
    forEachSegment(map.mappings, (line, col, src) => {
      // Only the section's first line starts mid-line; later lines start at column 0.
      push(lines, budget, baseLine + line, line === 0 ? baseCol + col : col, src === UNMAPPED ? UNMAPPED : baseSource + src);
    });
  }
  return { sources, lines };
}

/** Bytes (UTF-8) of `code` charged to each source index of the map. */
export function attributeBytes(code: string, mappings: string): Map<number, number> {
  return attributeLines(code, decodeLines(mappings));
}

/** Same, from already decoded lines (used for indexed maps). */
export function attributeLines(code: string, lines: SegmentLines): Map<number, number> {
  const bytes = new Map<number, number>();
  const add = (src: number, n: number) => { if (n > 0) bytes.set(src, (bytes.get(src) ?? 0) + n); };

  let lineStart = 0;
  let lineIndex = 0;
  while (lineStart <= code.length) {
    let lineEnd = code.indexOf('\n', lineStart);
    const hasNewline = lineEnd >= 0;
    if (!hasNewline) lineEnd = code.length;
    const text = code.slice(lineStart, lineEnd);
    const ascii = !/[^\x00-\x7f]/.test(text);
    const len = (a: number, b: number) => (ascii ? b - a : Buffer.byteLength(text.slice(a, b), 'utf8'));
    // A column in the middle of a surrogate pair moves past it: a character is never split.
    const snap = (c: number) => (!ascii && c > 0 && c < text.length && (text.charCodeAt(c) & 0xfc00) === 0xdc00 && (text.charCodeAt(c - 1) & 0xfc00) === 0xd800 ? c + 1 : c);
    const segs = lines[lineIndex] ?? [];
    // Walk the line once, left to right. A segment that points backwards (only a
    // broken or hostile map has one) just changes the owner from here on, so
    // every byte is charged exactly once whatever the map says.
    let pos = 0;
    let owner = UNMAPPED;
    for (let k = 0; k < segs.length; k += 2) {
      const col = snap(Math.min(segs[k], text.length));
      if (col > pos) { add(owner, len(pos, col)); pos = col; }
      owner = segs[k + 1];
    }
    add(owner, len(pos, text.length));
    if (!hasNewline) break;
    add(owner, 1); // the '\n' belongs to the code that ended the line
    lineStart = lineEnd + 1;
    lineIndex++;
  }
  return bytes;
}
