import { describe, expect, it } from 'vitest';
import { packageFromPath, parseBareSpecifier } from '../src/core/specifier';
import { formatBytes } from '../src/core/format';

describe('parseBareSpecifier', () => {
  it('splits packages and subpaths', () => {
    expect(parseBareSpecifier('lodash')).toEqual({ pkg: 'lodash', subpath: '' });
    expect(parseBareSpecifier('lodash/debounce')).toEqual({ pkg: 'lodash', subpath: '/debounce' });
    expect(parseBareSpecifier('@mui/material/Button')).toEqual({ pkg: '@mui/material', subpath: '/Button' });
  });
  it('rejects non-packages', () => {
    for (const s of ['./a', '../b', '/abs', 'node:fs', 'fs', 'path/posix', '@/components/x', '~/x', '#internal', 'https://x.dev/a.js', 'virtual:pwa', '@scope']) {
      expect(parseBareSpecifier(s), s).toBeNull();
    }
  });
});

describe('packageFromPath', () => {
  it('finds the owning package for every layout', () => {
    expect(packageFromPath('/app/node_modules/react/index.js')).toBe('react');
    expect(packageFromPath('C:\\app\\node_modules\\@mui\\material\\Button.js')).toBe('@mui/material');
    expect(packageFromPath('/app/node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/lodash.js')).toBe('lodash');
    expect(packageFromPath('webpack://app/./node_modules/a/node_modules/b/x.js')).toBe('b');
    expect(packageFromPath('/app/src/main.ts')).toBeNull();
  });
});

describe('formatBytes', () => {
  it('uses kB with sensible precision', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1234)).toBe('1.2 kB');
    expect(formatBytes(71_300)).toBe('71 kB');
    expect(formatBytes(2_450_000)).toBe('2.45 MB');
  });
});
