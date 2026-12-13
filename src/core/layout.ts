/** Visual width of a line, expanding tabs like the editor does. */
export function visualWidth(text: string, tabSize: number): number {
  let w = 0;
  for (const ch of text) w = ch === '\t' ? w + tabSize - (w % tabSize) : w + 1;
  return w;
}

/**
 * Padding (in characters) that lines up the size labels of nearby lines in one
 * column, like a table. Lines closer than `maxGap` lines apart form a block.
 * Very long lines are not allowed to push the whole block to the right: they
 * just get the minimum gap.
 */
export function alignColumns(
  lines: Array<{ line: number; width: number }>,
  opts: { gap?: number; maxGap?: number; maxColumn?: number } = {},
): Map<number, number> {
  const gap = opts.gap ?? 2;
  const maxGap = opts.maxGap ?? 2;
  const maxColumn = opts.maxColumn ?? 100;
  const sorted = [...lines].sort((a, b) => a.line - b.line);
  const pads = new Map<number, number>();

  let block: typeof sorted = [];
  const flush = () => {
    const fitting = block.filter((l) => l.width <= maxColumn);
    const column = fitting.length ? Math.max(...fitting.map((l) => l.width)) + gap : 0;
    for (const l of block) pads.set(l.line, l.width <= maxColumn ? column - l.width : gap);
    block = [];
  };
  for (const l of sorted) {
    if (block.length && l.line - block[block.length - 1].line > maxGap) flush();
    block.push(l);
  }
  if (block.length) flush();
  return pads;
}
