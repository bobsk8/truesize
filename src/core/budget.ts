import { readInside, realInside } from './paths';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Sizes } from './estimator';

/**
 * Size budget of a project, kept in its package.json so the team, the editor,
 * the MCP server and CI all read the same numbers:
 *
 *   "truesize": { "budget": { "firstLoad": "150 kB", "total": "500 kB" } }
 *
 * Sizes are compared in gzip unless "metric" says otherwise.
 */

export type Metric = keyof Sizes;

export interface Budget {
  /** Limits in bytes. */
  total?: number;
  firstLoad?: number;
  metric: Metric;
}

export interface BudgetCheck {
  what: 'total' | 'firstLoad';
  limit: number;
  actual: number;
  /** Bytes above the limit; 0 or less means within budget. */
  over: number;
}

/** "150 kB", "1.5 MB", "900 B" or a plain number of bytes. kB = 1000 B, like bundlers report. */
export function parseSize(value: unknown): number | undefined {
  if (typeof value === 'number') return whole(value);
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(b|kb|mb)?\s*$/i.exec(value);
  if (!m) return undefined;
  const n = Number(m[1].replace(',', '.'));
  const unit = (m[2] ?? 'b').toLowerCase();
  const bytes = n * (unit === 'mb' ? 1_000_000 : unit === 'kb' ? 1000 : 1);
  return whole(bytes);
}

/** A whole, positive, sane number of bytes, or nothing ("0.2 B" is not a budget). */
function whole(bytes: number): number | undefined {
  const n = Math.round(bytes);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function budgetFrom(manifest: unknown): Budget | undefined {
  const raw = (manifest as any)?.truesize?.budget;
  if (!raw || typeof raw !== 'object') return undefined;
  const total = parseSize(raw.total);
  const firstLoad = parseSize(raw.firstLoad);
  if (total === undefined && firstLoad === undefined) return undefined;
  const metric: Metric = raw.metric === 'brotli' || raw.metric === 'minified' ? raw.metric : 'gzip';
  return { ...(total !== undefined ? { total } : {}), ...(firstLoad !== undefined ? { firstLoad } : {}), metric };
}

const MAX_MANIFEST_BYTES = 1024 * 1024;

/** The budget in a project's package.json. `boundary` is the workspace folder the file must really be in. */
export async function readBudget(projectRoot: string, boundary = projectRoot): Promise<Budget | undefined> {
  const text = await readInside(boundary, path.join(projectRoot, 'package.json'), MAX_MANIFEST_BYTES);
  if (text === undefined) return undefined;
  try {
    return budgetFrom(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function checkBudget(budget: Budget | undefined, total: Sizes, firstLoad?: Sizes): BudgetCheck[] {
  if (!budget) return [];
  const out: BudgetCheck[] = [];
  if (budget.firstLoad !== undefined && firstLoad) {
    const actual = Math.round(firstLoad[budget.metric]);
    out.push({ what: 'firstLoad', limit: budget.firstLoad, actual, over: actual - budget.firstLoad });
  }
  if (budget.total !== undefined) {
    const actual = Math.round(total[budget.metric]);
    out.push({ what: 'total', limit: budget.total, actual, over: actual - budget.total });
  }
  return out;
}

/** "150 kB" style text for a byte count, round-trippable through parseSize. */
export function sizeText(bytes: number): string {
  if (bytes >= 1_000_000) return `${+(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1000) return `${+(bytes / 1000).toFixed(1)} kB`;
  return `${bytes} B`;
}

/**
 * Writes the budget into the project's package.json, keeping its indentation
 * and every other field. Passing no limits removes the budget. Only ever called
 * from a command the user ran.
 *
 * The file must be a real file inside `boundary` (a link could point anywhere),
 * and is replaced in one step: an edit made in the meantime is not overwritten
 * and a crash cannot leave half a package.json behind.
 */
export async function writeBudget(projectRoot: string, limits: { total?: number; firstLoad?: number }, boundary = projectRoot): Promise<void> {
  const file = path.join(projectRoot, 'package.json');
  const before = await fs.lstat(file);
  if (before.isSymbolicLink() || !before.isFile() || !(await realInside(boundary, file))) throw new Error('package.json is a link or lies outside the workspace folder');
  if (before.size > MAX_MANIFEST_BYTES) throw new Error('package.json is too large');
  const text = await fs.readFile(file, 'utf8');
  const json = JSON.parse(text);
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('package.json is not an object');
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
  const budget: Record<string, string> = {};
  if (limits.firstLoad) budget.firstLoad = sizeText(limits.firstLoad);
  if (limits.total) budget.total = sizeText(limits.total);
  const section = json.truesize && typeof json.truesize === 'object' && !Array.isArray(json.truesize) ? json.truesize : {};
  const metric = section.budget?.metric;
  if (Object.keys(budget).length) section.budget = metric ? { ...budget, metric } : budget;
  else delete section.budget;
  if (Object.keys(section).length) json.truesize = section; else delete json.truesize;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const out = JSON.stringify(json, null, indent.includes('\t') ? '\t' : indent.length).replace(/\n/g, eol) + (/\n$/.test(text) ? eol : '');
  const now = await fs.lstat(file);
  if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) throw new Error('package.json changed in the meantime: try again');
  const tmp = `${file}.truesize-${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, out, { flag: 'wx', mode: before.mode });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}
