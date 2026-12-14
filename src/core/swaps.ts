import type { ImportRef } from './scanImports';

/**
 * Drop-in replacements that can be applied mechanically and stay correct.
 * Only swaps where the import statement alone changes are listed: anything
 * that needs call sites rewritten (moment → dayjs, axios → fetch) stays a hint.
 */
export interface Swap {
  from: string;
  to: string;
  /** The import as it would read after the swap, or undefined if this usage can't be swapped safely. */
  apply(ref: ImportRef, statement: string): { ref: ImportRef; statement: string } | undefined;
}

const isStatic = (r: ImportRef) => r.kind === 'static' || r.kind === 'reexport';
const namedOnly = (r: ImportRef) => isStatic(r) && !r.usesDefault && !r.usesAll && r.names.length > 0;
const defaultOnly = (r: ImportRef) => isStatic(r) && r.usesDefault && !r.usesAll && r.names.length === 0;

/** Replace the module specifier (always the last string literal of the statement). */
function respecify(statement: string, to: string): string {
  const quote = statement[statement.length - 1];
  const open = statement.lastIndexOf(quote, statement.length - 2);
  return `${statement.slice(0, open + 1)}${to}${quote}`;
}

const sameApi = (from: string, to: string, when: (r: ImportRef) => boolean): Swap => ({
  from,
  to,
  apply(ref, statement) {
    if (!when(ref) || ref.specifier !== from) return undefined;
    return { ref: { ...ref, specifier: to }, statement: respecify(statement, to) };
  },
});

export const SWAPS: Swap[] = [
  // Same functions, but ES modules: only what you import is bundled.
  sameApi('lodash', 'lodash-es', namedOnly),
  // clsx is a drop-in replacement for the classnames default export.
  sameApi('classnames', 'clsx', defaultOnly),
  {
    from: 'deep-equal',
    to: 'dequal',
    apply(ref, statement) {
      const local = /^import\s+([A-Za-z_$][\w$]*)\s+from\s/.exec(statement)?.[1];
      if (ref.kind !== 'static' || !defaultOnly(ref) || ref.specifier !== 'deep-equal' || !local) return undefined;
      const quote = statement[statement.length - 1];
      return {
        ref: { ...ref, specifier: 'dequal', usesDefault: false, names: ['dequal'] },
        statement: `import { dequal as ${local} } from ${quote}dequal${quote}`,
      };
    },
  },
];

export function swapFor(ref: ImportRef, statement: string): { swap: Swap; ref: ImportRef; statement: string } | undefined {
  for (const swap of SWAPS) {
    const r = swap.apply(ref, statement);
    if (r) return { swap, ...r };
  }
  return undefined;
}
