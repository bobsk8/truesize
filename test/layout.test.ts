import { describe, expect, it } from 'vitest';
import { alignColumns, visualWidth } from '../src/core/layout';

describe('alignColumns', () => {
  it('lines up nearby labels in one column', () => {
    const pads = alignColumns([{ line: 0, width: 30 }, { line: 1, width: 20 }, { line: 3, width: 25 }]);
    expect([pads.get(0)! + 30, pads.get(1)! + 20, pads.get(3)! + 25]).toEqual([32, 32, 32]);
  });
  it('starts a new block after a gap', () => {
    const pads = alignColumns([{ line: 0, width: 10 }, { line: 10, width: 40 }]);
    expect(pads.get(0)).toBe(2);
    expect(pads.get(10)).toBe(2);
  });
  it('does not let one very long line push the block', () => {
    const pads = alignColumns([{ line: 0, width: 20 }, { line: 1, width: 300 }]);
    expect(pads.get(0)).toBe(2);
    expect(pads.get(1)).toBe(2);
  });
});

describe('visualWidth', () => {
  it('expands tabs to the next tab stop', () => {
    expect(visualWidth('\tab', 4)).toBe(6);
    expect(visualWidth('ab\tc', 4)).toBe(5);
  });
});
