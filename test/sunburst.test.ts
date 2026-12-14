import { describe, expect, it } from 'vitest';
import { geometry, partition, polar, project } from '../src/webview/sunburst';

interface N { name: string; w: number; children?: N[] }
const tree: N = {
  name: 'root', w: 10, children: [
    { name: 'a', w: 6, children: [{ name: 'a1', w: 4 }, { name: 'a2', w: 2 }] },
    { name: 'b', w: 4 },
    { name: 'empty', w: 0 },
  ],
};
const arcs = partition(tree, (n) => n.children, (n) => n.w);
const by = (name: string) => [...arcs.values()].find((a) => a.node.name === name)!;

describe('partition', () => {
  it('splits each parent by weight and skips empty nodes', () => {
    expect(by('a')).toMatchObject({ x0: 0, x1: 0.6, depth: 1 });
    expect(by('b')).toMatchObject({ x0: 0.6, x1: 1, depth: 1 });
    expect(by('a2').x1 - by('a2').x0).toBeCloseTo(0.2);
    expect([...arcs.values()].some((a) => a.node.name === 'empty')).toBe(false);
  });
});

describe('project + polar', () => {
  const g = geometry(400, 400, 3);
  it('puts the children of the focus in the first ring, spanning the full circle', () => {
    const p = project(by('a1'), { x0: 0, x1: 0.6, depth: 1 }, g)!;
    expect(p.a0).toBe(0);
    expect(p.a1).toBeCloseTo((4 / 6) * Math.PI * 2);
    expect(p.r0).toBeCloseTo(g.r0);
  });
  it('hides what is outside the view', () => {
    expect(project(by('b'), { x0: 0, x1: 0.6, depth: 1 }, g)).toBeUndefined();
    expect(project(by('a'), { x0: 0, x1: 0.6, depth: 1 }, g)).toBeUndefined(); // the focus itself is the center
  });
  it('measures angles clockwise from 12 o\'clock', () => {
    expect(polar(200, 100, g).angle).toBeCloseTo(0);
    expect(polar(300, 200, g).angle).toBeCloseTo(Math.PI / 2);
    expect(polar(100, 200, g).angle).toBeCloseTo(Math.PI * 1.5);
  });
});
