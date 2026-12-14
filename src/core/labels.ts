import { shownSize, type Item, type Metric } from './engine';
import { formatAge, formatBytes } from './format';
import { mdEscape } from './paths';
import type { BudgetCheck } from './budget';
import type { Sizes } from './estimator';

/**
 * Everything the editor shows as text: the inline label, its weight level, the
 * status bar and the hover. Pure, so the wording is unit tested.
 *
 * Rule: one number per line. An import shows what it costs you right now:
 *   ✓ 23 kB   it is in your build, and weighs this much there
 *   +66 kB    importing it adds this much to your build
 *   66 kB     no build to compare with: a local estimate
 */

export type Level = 'light' | 'normal' | 'warn' | 'error';
export interface Thresholds { warnBytes: number; errorBytes: number }
export const METRIC_LABEL: Record<Metric, string> = { gzip: 'gzip', brotli: 'brotli', minified: 'min' };
const NBSP = '\u00a0';

export function levelFor(bytes: number, t: Thresholds): Level {
  if (t.errorBytes > 0 && bytes >= t.errorBytes) return 'error';
  if (t.warnBytes > 0 && bytes >= t.warnBytes) return 'warn';
  return t.warnBytes > 0 && bytes < t.warnBytes / 10 ? 'light' : 'normal';
}

export interface Shown {
  bytes: number;
  /** exact: measured in the build · adds: new bytes for the build · estimate: no build to compare with. */
  kind: 'exact' | 'adds' | 'estimate';
  /** For `adds`: a lower bound, because the build ships other parts of the same files. */
  approx?: boolean;
}

/** The one number an import shows, and what kind of number it is. */
export function shownNumber(item: Item, metric: Metric): Shown | undefined {
  const st = item.state;
  if (st.kind === 'type-only') return { bytes: 0, kind: 'exact' };
  if (st.kind !== 'sized') return undefined;
  const added = st.added?.[metric];
  // New code for the build is the news, whether or not the package already ships.
  if (added !== undefined && added > 0) return { bytes: added, kind: 'adds', approx: st.added!.approx };
  if (st.build) return { bytes: Math.round(st.build[metric]), kind: 'exact' };
  // Measured against a build that ships none of it and yet adds nothing: it is all there under another name.
  if (added !== undefined) return { bytes: 0, kind: 'adds' };
  return st.estimate ? { bytes: st.estimate[metric], kind: 'estimate' } : undefined;
}

/** The number that decides the color: the one on screen. */
export const weightOf = (item: Item, metric: Metric): number => shownNumber(item, metric)?.bytes ?? 0;

/** Inline text after the import. The first two columns hold the ✓ or +, so the numbers line up. */
export function inlineLabel(item: Item, metric: Metric): string | undefined {
  switch (item.state.kind) {
    case 'type-only': return `${NBSP}${NBSP}0 B · type`;
    case 'missing': return `${NBSP}${NBSP}not installed`;
    case 'pending': return `${NBSP}${NBSP}…`;
    case 'failed': return undefined;
  }
  const s = shownNumber(item, metric);
  if (!s) return undefined;
  if (s.kind === 'exact') return `✓ ${formatBytes(s.bytes)}`;
  if (s.kind === 'adds') return `${s.approx ? '~' : NBSP}+${formatBytes(s.bytes)}`;
  return `${NBSP}${NBSP}${formatBytes(s.bytes)}`;
}

export interface FileRow { pkg: string; bytes: number; exact: boolean; added?: number }
export interface FileSummary {
  /** Sum of the packages this file imports, each counted once. */
  total: number;
  allExact: boolean;
  /** What the file's imports add to the build; undefined without a build. */
  added?: number;
  rows: FileRow[];
}

/** Totals for one file: each package counted once, at its biggest usage. */
export function summarizeFile(items: Item[], metric: Metric, hasBuild: boolean): FileSummary | undefined {
  const perPkg = new Map<string, FileRow>();
  for (const it of items) {
    const s = shownSize(it.state, metric);
    if (!s || it.state.kind === 'type-only') continue;
    const added = it.state.kind === 'sized' ? it.state.added?.[metric] : undefined;
    const prev = perPkg.get(it.pkg);
    if (!prev || s.bytes > prev.bytes) perPkg.set(it.pkg, { pkg: it.pkg, bytes: s.bytes, exact: s.exact, added: Math.max(added ?? 0, prev?.added ?? 0) });
    else if (added !== undefined) prev.added = Math.max(prev.added ?? 0, added);
  }
  if (!perPkg.size) return undefined;
  const rows = [...perPkg.values()].sort((a, b) => b.bytes - a.bytes);
  return {
    total: rows.reduce((a, r) => a + r.bytes, 0),
    allExact: rows.every((r) => r.exact),
    added: hasBuild ? rows.reduce((a, r) => a + (r.added ?? 0), 0) : undefined,
    rows,
  };
}

/** Status bar: one number, the weight of this file's imports. */
export const statusText = (s: FileSummary): string => `$(package) ${s.allExact ? '✓ ' : ''}${formatBytes(s.total)}`;

const PAD = '&nbsp;&nbsp;&nbsp;';

export interface BuildLine { total: Sizes; files: number; builtAt: number; name?: string }

/** What a budget check says, in one line. */
export function budgetLine(c: BudgetCheck): string {
  const what = c.what === 'firstLoad' ? 'First load' : 'Total';
  return c.over > 0
    ? `${what} is ${formatBytes(c.over)} over its ${formatBytes(c.limit)} budget (${formatBytes(c.actual)})`
    : `${what} ${formatBytes(c.actual)} of ${formatBytes(c.limit)}`;
}

/** Status bar tooltip (Markdown with codicons). */
export function statusTooltip(s: FileSummary, metric: Metric, build: BuildLine | undefined, now: number, budget: BudgetCheck[] = []): string {
  const unit = METRIC_LABEL[metric];
  const withAdds = s.added !== undefined;
  let md = `$(package) **Imports in this file**${PAD}**${formatBytes(s.total)}** ${unit}`;
  if (withAdds && s.added! > 0) md += `${PAD}adds **+${formatBytes(s.added!)}** to your build`;
  md += withAdds ? '\n\n| | weighs | adds |\n|:--|--:|--:|\n' : '\n\n| | weighs |\n|:--|--:|\n';
  const shown = s.rows.slice(0, 6);
  for (const r of shown) {
    md += `| ${r.exact ? '$(pass-filled) ' : ''}${mdEscape(r.pkg)}${PAD} | ${PAD}${formatBytes(r.bytes)} |`;
    md += withAdds ? ` ${PAD}+${formatBytes(r.added ?? 0)} |\n` : '\n';
  }
  if (s.rows.length > shown.length) md += `| +${s.rows.length - shown.length} more | |${withAdds ? ' |' : ''}\n`;
  md += build
    ? `\n$(pass-filled) ${build.name ? `${mdEscape(build.name)}: ` : 'Whole build: '}**${formatBytes(build.total[metric])}** ${unit} · ${build.files} emitted file${build.files === 1 ? '' : 's'} · built ${formatAge(now - build.builtAt)}`
    : '\nNo build with source maps yet: numbers are local estimates.';
  for (const c of budget.filter((b) => b.over > 0)) md += `\n\n$(warning) ${budgetLine(c)}`;
  md += '\n\n<small>Click to open the Build Explorer</small>';
  return md;
}

/** Hover over an import (Markdown with codicons and a little HTML). */
export function hoverMarkdown(item: Item, metric: Metric, now: number): string {
  const name = mdEscape(item.pkg);
  let md = `$(package) **${name}**${item.info ? `&nbsp;\`${mdEscape(item.info.version).replace(/`/g, '')}\`` : ''}\n\n`;
  const st = item.state;
  if (st.kind === 'type-only') return `${md}Type-only import: erased at compile time, costs **0 B**.`;
  if (st.kind === 'missing') return `${md}Not installed in \`node_modules\`.`;
  if (st.kind === 'pending') return `${md}$(loading~spin) Measuring…`;
  if (st.kind === 'failed') return `${md}Could not measure: ${mdEscape(st.message)}`;

  // One compact table: rows = where the number comes from, columns = metric (chosen one in bold).
  const cols: Metric[] = ['minified', 'gzip', 'brotli'];
  const cell = (s: Sizes, k: Metric, sign = '') => PAD + (k === metric ? `**${sign}${formatBytes(s[k])}**` : `${sign}${formatBytes(s[k])}`);
  md += `| | ${cols.map((k) => PAD + (k === metric ? `**${METRIC_LABEL[k]}**` : METRIC_LABEL[k])).join(' | ')} |\n|:--|--:|--:|--:|\n`;
  if (st.build) md += `| $(pass-filled) In your build${PAD} | ${cols.map((k) => cell(st.build!, k)).join(' | ')} |\n`;
  if (st.estimate) md += `| ${st.build ? 'Estimate, this import alone' : 'Estimate'}${PAD} | ${cols.map((k) => cell(st.estimate!, k)).join(' | ')} |\n`;
  if (st.added) md += `| Adds to your build${PAD} | ${cols.map((k) => cell(st.added!, k, '+')).join(' | ')} |\n`;

  const notes: string[] = [];
  if (st.build) {
    notes.push(`exact, from source maps, built ${formatAge(now - st.build.builtAt)}`);
    if (st.build.chunks.length > 1) notes.push(`split across ${st.build.chunks.length} emitted files`);
  }
  if (st.stale) notes.push('your build is older than the installed version: rebuild for exact numbers');
  if (st.added) {
    if (st.added.approx) notes.push('at least: your build uses other parts of the same files');
    notes.push(st.added[metric] === 0 ? 'everything it needs is already in your build'
      : st.build ? 'part of it is new to your build' : 'not in your build yet');
  }
  if (st.estimate?.platform === 'node') notes.push('estimate measured for Node');
  const parts = st.estimate?.composition.filter((c) => c.bytes > 0) ?? [];
  const total = parts.reduce((a, c) => a + c.bytes, 0);
  if (parts.length > 1 && total > 0) {
    notes.push(`made of ${parts.slice(0, 3).map((c) => `${mdEscape(c.pkg)} ${Math.round((c.bytes / total) * 100)}%`).join(', ')}`);
  }
  if (notes.length) md += `\n<small>${notes.join(' · ')}</small>\n\n`;
  return md;
}
