import type { BudgetCheck, Metric } from './budget';
import { changeLabel, type BuildSummary } from './diff';
import { formatAge, formatBytes, percent, signed } from './format';
import { METRIC_LABEL } from './labels';

/**
 * The TrueSize side bar: a short summary of each build and a way into the
 * Build Explorer. Plain rows here; the editor turns them into a tree view.
 * One number per row, and rows appear only when they have something to say.
 */

export type RowKind = 'open' | 'total' | 'firstLoad' | 'change' | 'budget' | 'package' | 'more' | 'project';

export interface SidebarRow {
  /** Stable within the tree, so the view keeps what is expanded across rebuilds. */
  id: string;
  kind: RowKind;
  label: string;
  description?: string;
  tooltip?: string;
  /** Project the row belongs to: a click opens the Build Explorer on it. */
  root: string;
  children?: SidebarRow[];
}

export interface SidebarProject {
  root: string;
  name: string;
  summary: BuildSummary;
  previous?: BuildSummary;
  budget: BudgetCheck[];
  /** Metric of the budget, which may differ from the one shown. */
  budgetMetric?: Metric;
}

/** No package name is this long; a longer one is cut, so a hostile build cannot flood the view. */
const MAX_LABEL = 80;
const short = (s: string) => (s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1)}…` : s);

/** Packages listed before "N more". */
export const TOP_PACKAGES = 8;

/** Rows for every project. One project: its rows at the top level. Several: one expandable row each. */
export function sidebarTree(projects: SidebarProject[], metric: Metric, now: number): SidebarRow[] {
  if (projects.length === 1) return projectRows(projects[0], metric, now);
  return projects.map((p) => ({
    id: `project:${p.root}`,
    kind: 'project',
    label: short(p.name),
    description: `${formatBytes(p.summary.total[metric])} ${METRIC_LABEL[metric]}`,
    tooltip: p.root,
    root: p.root,
    children: projectRows(p, metric, now),
  }));
}

export function projectRows(p: SidebarProject, metric: Metric, now: number): SidebarRow[] {
  const unit = METRIC_LABEL[metric];
  const id = (s: string) => `${p.root}:${s}`;
  const { summary } = p;
  const rows: SidebarRow[] = [{
    id: id('open'), kind: 'open', label: 'Open Build Explorer', root: p.root,
    tooltip: 'Map, rings or a list of everything this build ships',
  }];

  rows.push({
    id: id('total'), kind: 'total', label: 'Total', root: p.root,
    description: `${formatBytes(summary.total[metric])} ${unit}`,
    tooltip: `${summary.files} file(s), built ${formatAge(now - summary.builtAt)}`,
  });
  if (summary.firstLoad) {
    rows.push({
      id: id('firstLoad'), kind: 'firstLoad', label: 'First load', root: p.root,
      description: `${formatBytes(summary.firstLoad[metric])} ${unit}`,
      tooltip: 'What the page downloads before it can run',
    });
  }
  const delta = p.previous ? summary.total[metric] - p.previous.total[metric] : 0;
  // Under 50 B is minifier noise, not a change worth a row.
  if (p.previous && Math.abs(delta) >= 50) {
    rows.push({
      id: id('change'), kind: 'change', label: 'Since last build', root: p.root,
      description: `${signed(delta)} ${unit}`,
      tooltip: `Compared with the build from ${formatAge(now - p.previous.builtAt)}`,
    });
  }
  const bunit = METRIC_LABEL[p.budgetMetric ?? 'gzip'];
  for (const b of p.budget.filter((c) => c.over > 0)) {
    const what = b.what === 'firstLoad' ? 'First load' : 'Total';
    rows.push({
      id: id(`budget:${b.what}`), kind: 'budget', label: `${what} over budget`, root: p.root,
      description: `+${formatBytes(b.over)} ${bunit}`,
      tooltip: `${formatBytes(b.actual)} of a ${formatBytes(b.limit)} ${bunit} budget`,
    });
  }

  const packages = Object.entries(summary.packages)
    .filter(([, s]) => s[metric] > 0)
    .sort((a, b) => b[1][metric] - a[1][metric]);
  for (const [name, s] of packages.slice(0, TOP_PACKAGES)) {
    rows.push({
      id: id(`pkg:${name}`), kind: 'package', label: short(changeLabel(name)), root: p.root,
      description: formatBytes(s[metric]),
      tooltip: `${percent(s[metric], summary.total[metric])} of the build`,
    });
  }
  const rest = packages.length - TOP_PACKAGES;
  if (rest > 0) {
    rows.push({
      id: id('more'), kind: 'more', label: `${rest} more`, root: p.root,
      tooltip: 'See them all in the Build Explorer',
    });
  }
  return rows;
}
