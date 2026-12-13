import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Measurement } from './estimator';

/**
 * LRU cache of measurements, persisted to disk so sizes show instantly after a
 * restart. Keys embed package version + usage, so entries never go stale; they
 * only age out.
 */
export class SizeCache {
  private map = new Map<string, Measurement>();
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(private readonly file: string | null, private readonly max = 3000) {}

  async load(): Promise<void> {
    if (!this.file) return;
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8')) as { v: number; entries: Array<[string, Measurement]> };
      if (data.v === 1 && Array.isArray(data.entries)) this.map = new Map(data.entries.slice(-this.max));
    } catch {
      /* first run or unreadable cache: start empty */
    }
  }

  get(key: string): Measurement | undefined {
    const v = this.map.get(key);
    if (v) { this.map.delete(key); this.map.set(key, v); } // refresh recency
    return v;
  }

  set(key: string, value: Measurement): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
    this.scheduleSave();
  }

  clear(): void {
    this.map.clear();
    this.scheduleSave();
  }

  get size(): number {
    return this.map.size;
  }

  private scheduleSave(): void {
    if (!this.file) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), 2000);
  }

  async flush(): Promise<void> {
    if (!this.file) return;
    clearTimeout(this.saveTimer);
    const tmp = `${this.file}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ v: 1, entries: [...this.map] }));
      await fs.rename(tmp, this.file); // atomic replace: a crash never leaves a half-written cache
    } catch {
      /* cache is an optimisation; ignore write failures */
    }
  }
}
