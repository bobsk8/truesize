import { describe, expect, it } from 'vitest';
import { scanImports } from '../src/core/scanImports';
import { attributeBytes, attributeLines, decodeLines, flattenSections, forEachSegment } from '../src/core/sourcemap';
import { globToRegExp } from '../src/core/project';
import { clean, isSafeGlob } from '../src/core/paths';
import { parseSize } from '../src/core/budget';
import { partition } from '../src/webview/sunburst';
import { squarify } from '../src/webview/treemap';
import { assignSlots, esc, PALETTE } from '../src/webview/model';
import { prng } from './fixtures';

/**
 * Seeded fuzzing: untrusted text (source files, source maps, settings) must
 * never crash, hang or break an invariant. Fixed seeds keep failures repeatable.
 */

const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const text = (r: () => number, alphabet: readonly string[], max: number) => Array.from({ length: Math.floor(r() * max) }, () => pick(r, alphabet)).join('');

const JS_BITS = ['import ', 'export ', 'from ', 'require(', 'import(', "'pkg'", '"@s/p"', '`t${', '}`', '{', '}', '(', ')', '*', ' as ', 'type ', ',', ';', '\n', '\r\n',
  '//', '/*', '*/', '/', '\\', "'", '"', '`', '<', '>', '=', 'x', ' ', '\t', 'é', '😀', '\u2028', '\0', '<script>', '</script>', '$', '{{', 'default', 'typeof '];

describe('scanImports', () => {
  it('never throws or hangs on arbitrary text, and returns sane references', () => {
    const r = prng(1);
    for (let i = 0; i < 1500; i++) {
      const src = text(r, JS_BITS, 80);
      const refs = scanImports(src);
      for (const ref of refs) {
        expect(ref.start).toBeGreaterThanOrEqual(0);
        expect(ref.end).toBeLessThanOrEqual(src.length);
        expect(ref.start).toBeLessThanOrEqual(ref.end);
        expect(typeof ref.specifier).toBe('string');
      }
    }
  });
  it('still finds a real import whatever surrounds it', () => {
    const r = prng(2);
    for (let i = 0; i < 300; i++) {
      const junk = text(r, ['x', ' ', ';', '\n', '1', '+', '(', ')'], 30);
      const refs = scanImports(`${junk}\nimport { a } from 'target-pkg';\n${junk}`);
      expect(refs.some((x) => x.specifier === 'target-pkg' && x.names.includes('a')), junk).toBe(true);
    }
  });
  it('handles a very long line in linear time', () => {
    const t0 = Date.now();
    scanImports(`const s = "${'a'.repeat(400_000)}";\nimport x from 'y';` + '/'.repeat(50_000) + '`'.repeat(50_000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('source map decoding', () => {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('');
  it('either decodes or throws an Error: never anything else', () => {
    const r = prng(3);
    for (let i = 0; i < 2000; i++) {
      const m = text(r, [...B64, ',', ';', ';', ',', '!', ' ', '=', 'é'], 60);
      try {
        forEachSegment(m, (line, col, src) => {
          expect(Number.isInteger(line) && line >= 0).toBe(true);
          expect(Number.isFinite(col)).toBe(true);
          expect(Number.isFinite(src)).toBe(true);
        });
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
      }
    }
  });
  it('charges every byte exactly once, whatever the mappings say', () => {
    const r = prng(4);
    for (let i = 0; i < 400; i++) {
      const code = text(r, ['a', 'b', '\n', 'é', '€', '😀', ' ', ';'], 120);
      const mappings = text(r, ['AAAA', 'CAAA', 'EACA', 'GAAC', 'AADA', 'DAAA', 'JAAA', ',', ',', ';', 'A', 'kBAAA'], 40);
      let bytes: Map<number, number>;
      try { bytes = attributeBytes(code, mappings); } catch (e) { expect(e).toBeInstanceOf(Error); continue; }
      const total = [...bytes.values()].reduce((a, b) => a + b, 0);
      expect(total, JSON.stringify({ code, mappings })).toBe(Buffer.byteLength(code));
      for (const v of bytes.values()) expect(v).toBeGreaterThan(0);
    }
  });
  it('flattens indexed maps into the same totals', () => {
    const r = prng(5);
    for (let i = 0; i < 200; i++) {
      const code = text(r, ['a', 'b', '\n', 'é', '😀'], 80);
      const sections = Array.from({ length: Math.floor(r() * 4) }, () => ({
        offset: { line: Math.floor(r() * 4), column: Math.floor(r() * 6) },
        map: { sources: ['x.js', 'y.js'], mappings: text(r, ['AAAA', 'CAAA', 'ECAA', 'DAAA', ',', ';'], 12), sourceRoot: r() < 0.3 ? 'root' : undefined },
      }));
      let flat: ReturnType<typeof flattenSections>;
      try { flat = flattenSections(sections); } catch (e) { expect(e).toBeInstanceOf(Error); continue; }
      const total = [...attributeLines(code, flat.lines).values()].reduce((a, b) => a + b, 0);
      expect(total).toBe(Buffer.byteLength(code));
    }
    expect(flattenSections([null as any, {}, { map: {} }, { map: { sources: 'x', mappings: 'AAAA' } }] as any)).toEqual({ sources: [], lines: [] });
    expect(decodeLines('')).toEqual([]);
  });
});

/** Control, invisible and bidirectional characters, written as code points so this file stays plain text. */
const HIDDEN = new RegExp('[' + [[0, 0x1f], [0x7f, 0x7f], [0x200b, 0x200f], [0x2028, 0x202e], [0xfeff, 0xfeff]]
  .map(([a, b]) => '\\u{' + a.toString(16) + '}-\\u{' + b.toString(16) + '}').join('') + ']', 'u');

describe('settings and names', () => {
  it('turns any glob into a valid pattern', () => {
    const r = prng(6);
    for (let i = 0; i < 2000; i++) {
      const g = text(r, ['*', '**', '/', '?', '{', '}', ',', 'a', '.', '\\', '[', ']', '(', ')', '+', '^', '$', '|', ' '], 20);
      const re = globToRegExp(g);
      expect(typeof re.test('a/b.js')).toBe('boolean');
      expect(typeof isSafeGlob(g)).toBe('boolean');
    }
  });
  it('cleans and escapes any string into something safe', () => {
    const r = prng(7);
    const chars = ['a', '\n', '\r', '\t', '\0', '\u001b', '\u202e', '\u200b', '\ufeff', '<', '>', '&', '"', "'", '`', '|', 'é', '😀', ' '];
    for (let i = 0; i < 2000; i++) {
      const s = text(r, chars, 300);
      const c = clean(s);
      expect(c.length).toBeLessThanOrEqual(200);
      expect(HIDDEN.test(c), JSON.stringify(s)).toBe(false);
      expect(/[<>"'`]/.test(esc(s))).toBe(false);
      expect(esc(s).replace(/&#\d+;/g, '').includes('&')).toBe(false);
    }
  });
  it('parses a size or says no: never NaN, never negative', () => {
    const r = prng(8);
    for (let i = 0; i < 2000; i++) {
      const v = parseSize(text(r, ['1', '9', '0', '.', ',', ' ', 'k', 'K', 'm', 'M', 'b', 'B', '-', 'e', '+'], 8));
      if (v !== undefined) expect(Number.isInteger(v) && v > 0).toBe(true);
    }
  });
});

describe('chart layouts', () => {
  it('squarify: boxes fill the rectangle, stay inside it and never overlap', () => {
    const r = prng(9);
    for (let i = 0; i < 300; i++) {
      const rect = { x: Math.floor(r() * 50), y: Math.floor(r() * 50), w: 1 + r() * 1200, h: 1 + r() * 800 };
      const weights = Array.from({ length: 1 + Math.floor(r() * 40) }, () => (r() < 0.1 ? 0 : r() < 0.1 ? r() * 1e9 : r() * 1000));
      const boxes = squarify(weights, rect);
      expect(boxes).toHaveLength(weights.length);
      const total = weights.reduce((a, b) => a + b, 0);
      let area = 0;
      boxes.forEach((b, k) => {
        for (const v of [b.x, b.y, b.w, b.h]) expect(Number.isFinite(v)).toBe(true);
        expect(b.w).toBeGreaterThanOrEqual(0);
        expect(b.h).toBeGreaterThanOrEqual(0);
        expect(b.x).toBeGreaterThanOrEqual(rect.x - 1e-6);
        expect(b.y).toBeGreaterThanOrEqual(rect.y - 1e-6);
        expect(b.x + b.w).toBeLessThanOrEqual(rect.x + rect.w + 1e-6 * rect.w + 1e-6);
        expect(b.y + b.h).toBeLessThanOrEqual(rect.y + rect.h + 1e-6 * rect.h + 1e-6);
        area += b.w * b.h;
        if (total > 0) expect(Math.abs(b.w * b.h - (weights[k] / total) * rect.w * rect.h)).toBeLessThan(1e-6 * rect.w * rect.h + 1e-6);
      });
      if (total > 0) expect(Math.abs(area - rect.w * rect.h) / (rect.w * rect.h)).toBeLessThan(1e-6);
      for (let a = 0; a < boxes.length; a++) {
        for (let b = a + 1; b < boxes.length; b++) {
          const ox = Math.min(boxes[a].x + boxes[a].w, boxes[b].x + boxes[b].w) - Math.max(boxes[a].x, boxes[b].x);
          const oy = Math.min(boxes[a].y + boxes[a].h, boxes[b].y + boxes[b].h) - Math.max(boxes[a].y, boxes[b].y);
          expect(ox > 1e-6 && oy > 1e-6, `boxes ${a} and ${b} overlap`).toBe(false);
        }
      }
    }
    expect(squarify([], { x: 0, y: 0, w: 10, h: 10 })).toEqual([]);
    expect(squarify([NaN, -1, 0], { x: 0, y: 0, w: 10, h: 10 }).every((b) => b.w === 0 || b.h === 0 || Number.isFinite(b.w))).toBe(true);
  });
  it('partition: children share exactly their parent\'s arc, in order', () => {
    interface T { w: number; kids?: T[] }
    const r = prng(10);
    const tree = (depth: number): T => {
      const kids = depth > 0 && r() < 0.8 ? Array.from({ length: 1 + Math.floor(r() * 5) }, () => tree(depth - 1)) : undefined;
      return { w: kids ? kids.reduce((a, k) => a + k.w, 0) : r() < 0.15 ? 0 : r() * 100, kids };
    };
    for (let i = 0; i < 200; i++) {
      const root = tree(4);
      const arcs = partition(root, (n) => n.kids, (n) => n.w);
      expect(arcs.get(root)).toMatchObject({ x0: 0, x1: 1, depth: 0 });
      for (const [node, arc] of arcs) {
        expect(arc.x1).toBeGreaterThanOrEqual(arc.x0);
        const kids = (node.kids ?? []).filter((k) => k.w > 0);
        if (!kids.length) continue;
        let x = arc.x0;
        for (const k of kids) {
          const a = arcs.get(k)!;
          expect(a.depth).toBe(arc.depth + 1);
          expect(Math.abs(a.x0 - x)).toBeLessThan(1e-9);
          x = a.x1;
        }
        expect(Math.abs(x - arc.x1)).toBeLessThan(1e-9);
      }
    }
  });
  it('assignSlots: a color stays with its package, and no two packages share one', () => {
    const r = prng(11);
    const names = Array.from({ length: 30 }, (_, i) => `pkg-${i}`);
    for (let i = 0; i < 300; i++) {
      const order = () => [...names].sort(() => r() - 0.5).slice(0, 1 + Math.floor(r() * 20));
      const first = assignSlots(order());
      const second = assignSlots(order(), first);
      const used = Object.values(second);
      expect(new Set(used).size).toBe(used.length);
      for (const s of used) expect(s >= 1 && s < PALETTE.dark.length).toBe(true);
      for (const [name, slot] of Object.entries(second)) if (first[name]) expect(slot, name).toBe(first[name]);
    }
    expect(assignSlots(['a'], { a: 99, b: -1 } as any)).toEqual({ a: 1 });
  });
});
