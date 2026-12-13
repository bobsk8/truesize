import { describe, expect, it } from 'vitest';
import { scanImports } from '../src/core/scanImports';

const specs = (src: string) => scanImports(src).map((r) => r.specifier);

describe('scanImports', () => {
  it('reads default, named, namespace and side-effect imports', () => {
    const r = scanImports(`
      import React from 'react';
      import { debounce, throttle as t } from "lodash-es";
      import * as d3 from 'd3';
      import './styles.css';
      import def, { a } from 'mixed';
    `);
    expect(r.map((x) => x.specifier)).toEqual(['react', 'lodash-es', 'd3', './styles.css', 'mixed']);
    expect(r[0]).toMatchObject({ usesDefault: true, names: [], usesAll: false, kind: 'static' });
    expect(r[1]).toMatchObject({ usesDefault: false, names: ['debounce', 'throttle'] });
    expect(r[2]).toMatchObject({ usesAll: true });
    expect(r[3]).toMatchObject({ kind: 'side-effect' });
    expect(r[4]).toMatchObject({ usesDefault: true, names: ['a'] });
  });

  it('handles multi-line clauses and comments inside them', () => {
    const r = scanImports(`import {
      a, // first
      /* second */ b,
    } from 'pkg'`);
    expect(r[0].names).toEqual(['a', 'b']);
  });

  it('marks type-only imports as free', () => {
    const r = scanImports(`
      import type { FC } from 'react';
      import type Foo from 'foo';
      import { type A, type B } from 'types-only';
      import React, { type FC as F } from 'react';
      import { type X, y } from 'mixed';
      export type { T } from 'reexported-types';
    `);
    expect(r.map((x) => [x.specifier, x.typeOnly])).toEqual([
      ['react', true], ['foo', true], ['types-only', true], ['react', false], ['mixed', false], ['reexported-types', true],
    ]);
    expect(r[3]).toMatchObject({ usesDefault: true, names: [] });
    expect(r[4].names).toEqual(['y']);
  });

  it('treats a binding named "type" as a value', () => {
    const r = scanImports(`import type from 'a'; import type, { b } from 'c'; import { type } from 'd';`);
    expect(r.map((x) => x.typeOnly)).toEqual([false, false, false]);
    expect(r[2].names).toEqual(['type']);
  });

  it('reads re-exports, dynamic imports and require', () => {
    const r = scanImports(`
      export * from 'a';
      export * as ns from 'b';
      export { x, y as z } from 'c';
      export { local };
      export const k = 1;
      const m = await import('d');
      const n = require("e");
      const o = import(\`f\`);
    `);
    expect(r.map((x) => [x.specifier, x.kind])).toEqual([
      ['a', 'reexport'], ['b', 'reexport'], ['c', 'reexport'], ['d', 'dynamic'], ['e', 'require'],
    ]);
    expect(r[2].names).toEqual(['x', 'y']);
    expect(r[3].usesAll).toBe(true);
  });

  it('ignores look-alikes in strings, comments, templates, regexes and members', () => {
    expect(specs(`
      // import a from 'commented'
      /* require('block') */
      const s = "import b from 'in-string'";
      const t = \`require('in-template') \${ require('in-expr') } import('x')\`;
      const re = /import c from 'regex'/g;
      foo.require('member');
      import.meta.url;
      obj.import('nope');
    `)).toEqual(['in-expr']);
  });

  it('survives JSX text with apostrophes', () => {
    expect(specs(`
      import a from 'a';
      const el = <p>Don't stop</p>;
      import b from 'b';
      const lazy = () => import('c');
    `)).toEqual(['a', 'b', 'c']);
  });

  it('handles TypeScript import-equals via the require call', () => {
    expect(specs(`import fs = require('fs-extra');`)).toEqual(['fs-extra']);
  });

  it('reports offsets that point at the statement and the specifier end', () => {
    const src = `const x = 1;\nimport { a } from 'pkg';`;
    const [r] = scanImports(src);
    expect(src.slice(r.start, r.end)).toBe(`import { a } from 'pkg'`);
  });

  it('is fast on large files', () => {
    const chunk = `import { a${'x'} } from 'pkg';\nconst s = "text";\nfunction f(){ return 1 / 2; }\n`;
    const src = chunk.repeat(20000);
    const t0 = performance.now();
    const r = scanImports(src);
    expect(r).toHaveLength(20000);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
