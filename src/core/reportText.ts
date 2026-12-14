import type { BudgetCheck, Metric } from './budget';
import { changeLabel, type BuildDiff, type BuildSummary } from './diff';
import type { ExplorerData, XNode } from './explorer';
import { formatAge, formatBytes, percent, signed } from './format';
import { clean } from './paths';

/**
 * The one text formatter for a build: "Copy report" in the Build Explorer and
 * the MCP tools both use it, so people and agents read the same words.
 * Markdown, facts only. Every name read from disk goes through `clean`.
 */

const METRIC_LABEL: Record<Metric, string> = { gzip: 'gzip', brotli: 'brotli', minified: 'min' };

export { percent, signed };
const allSizes = (s: { minified: number; gzip: number; brotli: number }) =>
  `${formatBytes(s.gzip)} gzip / ${formatBytes(s.brotli)} brotli / ${formatBytes(s.minified)} min`;
/** A value inside a Markdown table cell. */
const cell = (text: string, max = 120) => clean(text, max).replace(/\|/g, '\\|');

export function budgetLines(checks: BudgetCheck[], metric: Metric = 'gzip'): string[] {
  return checks.map((c) => {
    const what = c.what === 'firstLoad' ? 'first load' : 'total';
    const unit = METRIC_LABEL[metric];
    return c.over > 0
      ? `Budget: ${what} is ${formatBytes(c.over)} over its ${formatBytes(c.limit)} budget (${formatBytes(c.actual)} ${unit}).`
      : `Budget: ${what} ${formatBytes(c.actual)} of ${formatBytes(c.limit)} ${unit}.`;
  });
}

/** What changed between two builds, as lines of text. With `ends`, totals read "before -> after". */
export function diffLines(diff: BuildDiff, metric: Metric = 'gzip', limit = 15, ends?: { before: BuildSummary; after: BuildSummary }): string[] {
  const unit = METRIC_LABEL[metric];
  const fromTo = (b?: { [k in Metric]: number }, a?: { [k in Metric]: number }) => (b && a ? `${formatBytes(b[metric])} -> ${formatBytes(a[metric])} ${unit} (` : '');
  const close = (prefix: string) => (prefix ? ')' : ` ${unit}`);
  const t = fromTo(ends?.before.total, ends?.after.total);
  const out = [`Total: ${t}${signed(diff.total[metric])}${close(t)}${metric === 'minified' ? '' : `; min ${signed(diff.total.minified)}`}.`];
  const f = fromTo(ends?.before.firstLoad, ends?.after.firstLoad);
  if (diff.firstLoad) out.push(`First load: ${f}${signed(diff.firstLoad[metric])}${close(f)}.`);
  const list = (title: string, rows: BuildDiff['added'], line: (c: BuildDiff['added'][number]) => string) => {
    if (!rows.length) return;
    out.push('', title, ...rows.slice(0, limit).map((c) => `- ${clean(changeLabel(c.name))}: ${line(c)}`));
    if (rows.length > limit) out.push(`- and ${rows.length - limit} more`);
  };
  list('Added to the build:', diff.added, (c) => `+${formatBytes(c.after[metric])} ${unit}`);
  list('Removed from the build:', diff.removed, (c) => `-${formatBytes(c.before[metric])} ${unit}`);
  list('Changed:', diff.changed, (c) => `${formatBytes(c.before[metric])} -> ${formatBytes(c.after[metric])} ${unit} (${signed(c.after[metric] - c.before[metric])})`);
  if (!diff.added.length && !diff.removed.length && !diff.changed.length) out.push('No package changed by more than 50 B.');
  return out;
}

export interface ReportOptions {
  metric?: Metric;
  /** How many packages to list. */
  limit?: number;
  now?: number;
}

/** A package that ships only in files loaded on demand. */
function lazyOnly(data: ExplorerData, chunks: string[]): boolean {
  const loading = new Map<string, XNode['loading']>((data.byChunk.children ?? []).map((c) => [c.name, c.loading]));
  return chunks.length > 0 && chunks.every((c) => loading.get(c) === 'lazy');
}

export function reportMarkdown(data: ExplorerData, opts: ReportOptions = {}): string {
  const metric = opts.metric ?? 'gzip';
  const unit = METRIC_LABEL[metric];
  const limit = opts.limit ?? 15;
  const now = opts.now ?? Date.now();
  const total = data.total[metric];
  const app = data.byPackage.children?.find((c) => c.kind === 'app')?.size[metric] ?? 0;
  const deps = data.packages.reduce((a, p) => a + p.size[metric], 0);
  const out: string[] = [];

  out.push(`## Build size: ${clean(data.name, 80)}`, '');
  out.push(`${data.files} emitted file${data.files === 1 ? '' : 's'}, built ${formatAge(now - data.builtAt)}.`, '');
  out.push(`- Total: ${allSizes(data.total)}`);
  if (data.firstLoad) out.push(`- First load: ${formatBytes(data.firstLoad[metric])} ${unit} (what the page downloads before it runs; the rest loads on demand)`);
  out.push(`- Your code: ${formatBytes(app)} ${unit}. Dependencies: ${formatBytes(deps)} ${unit} (${percent(deps, total)}) from ${data.packages.length} package${data.packages.length === 1 ? '' : 's'}`);
  const dup = data.insights[metric].find((i) => i.id === 'dup');
  if (dup) out.push(`- Shipped more than once: ${clean(dup.value)} ${unit} (${clean(dup.detail)})`);
  if (data.budget) for (const line of budgetLines(data.budget.checks, data.budget.metric)) out.push(`- ${line}`);

  if (data.packages.length) {
    const shown = data.packages.slice(0, limit);
    out.push('', `| Package | ${unit} | Share | Notes |`, '|:--|--:|--:|:--|');
    for (const p of shown) {
      const notes: string[] = [];
      if (lazyOnly(data, p.chunks)) notes.push('on demand only');
      if (p.copies && p.copies.length > 1) notes.push(`installed ${p.copies.length}x (${p.copies.map((c) => clean(c.version ?? '?', 20)).join(', ')})`);
      out.push(`| ${cell(p.name)}${p.version ? `@${cell(p.version, 30)}` : ''} | ${formatBytes(p.size[metric])} | ${percent(p.size[metric], total)} | ${notes.join('; ')} |`);
    }
    if (data.packages.length > shown.length) out.push('', `${data.packages.length - shown.length} more package${data.packages.length - shown.length === 1 ? '' : 's'} not listed.`);
  }

  if (data.diff) out.push('', `### Since the previous build (${formatAge(now - data.diff.from)})`, '', ...diffLines(data.diff, metric));
  out.push('', 'Measured by TrueSize from the build\'s source maps.');
  return out.join('\n');
}
