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

/** Bytes (UTF-8) of `code` charged to each source index of the map. */
export function attributeBytes(code: string, mappings: string): Map<number, number> {
  const bytes = new Map<number, number>();
  const add = (src: number, n: number) => { if (n > 0) bytes.set(src, (bytes.get(src) ?? 0) + n); };

  // Collect segments per generated line.
  const lines: Array<number[]> = []; // flat [col, src, col, src, ...]
  forEachSegment(mappings, (line, col, src) => {
    (lines[line] ??= []).push(col, src);
  });

  let lineStart = 0;
  let lineIndex = 0;
  while (lineStart <= code.length) {
    let lineEnd = code.indexOf('\n', lineStart);
    const hasNewline = lineEnd >= 0;
    if (!hasNewline) lineEnd = code.length;
    const text = code.slice(lineStart, lineEnd);
    const ascii = !/[^\x00-\x7f]/.test(text);
    const len = (a: number, b: number) => (ascii ? b - a : Buffer.byteLength(text.slice(a, b), 'utf8'));
    const segs = lines[lineIndex];
    let lastSrc = UNMAPPED;
    if (!segs || segs.length === 0) {
      add(UNMAPPED, len(0, text.length));
    } else {
      const firstCol = Math.min(segs[0], text.length);
      add(UNMAPPED, len(0, firstCol));
      for (let k = 0; k < segs.length; k += 2) {
        const from = Math.min(segs[k], text.length);
        const to = k + 2 < segs.length ? Math.min(segs[k + 2], text.length) : text.length;
        if (to > from) add(segs[k + 1], len(from, to));
        lastSrc = segs[k + 1];
      }
    }
    if (!hasNewline) break;
    add(lastSrc, 1); // the '\n' belongs to the code that ended the line
    lineStart = lineEnd + 1;
    lineIndex++;
  }
  return bytes;
}
