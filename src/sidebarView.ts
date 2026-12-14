import * as vscode from 'vscode';
import { checkBudget } from './core/budget';
import { firstLoadOf } from './core/buildReport';
import { summarize } from './core/diff';
import type { Metric } from './core/engine';
import { sidebarTree, type RowKind, type SidebarRow } from './core/sidebar';
import type { BuildWatcher } from './buildWatcher';

/** Icons only where they mean something: the summary rows. Package rows stay plain. */
const ICONS: Partial<Record<RowKind, string>> = {
  open: 'graph',
  total: 'symbol-ruler',
  firstLoad: 'rocket',
  change: 'history',
  budget: 'warning',
  more: 'ellipsis',
  project: 'folder',
};

/** The TrueSize view in the activity bar: what the build ships, one click from the Build Explorer. */
export class SidebarView implements vscode.TreeDataProvider<SidebarRow>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly subscription: vscode.Disposable;

  constructor(private readonly build: BuildWatcher, private readonly metric: () => Metric) {
    this.subscription = build.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire();
  }

  getChildren(row?: SidebarRow): SidebarRow[] {
    if (row) return row.children ?? [];
    const projects = this.build.allProjects().map((p) => ({
      root: p.root,
      name: p.name,
      summary: summarize(p.report),
      previous: p.previous,
      budget: checkBudget(p.budget, p.report.total, firstLoadOf(p.report)),
      budgetMetric: p.budget?.metric,
    }));
    // Empty: VS Code shows the view's getting-started text instead.
    return sidebarTree(projects, this.metric(), Date.now());
  }

  getTreeItem(row: SidebarRow): vscode.TreeItem {
    const item = new vscode.TreeItem(row.label, row.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.id = row.id;
    item.description = row.description;
    item.tooltip = row.tooltip;
    const warn = row.kind === 'budget';
    const icon = ICONS[row.kind];
    if (icon) item.iconPath = new vscode.ThemeIcon(icon, warn ? new vscode.ThemeColor('list.warningForeground') : undefined);
    // Every row leads to the same place: the Build Explorer, on this row's project.
    item.command = { command: 'truesize.showBuild', title: 'Open Build Explorer', arguments: [row.root] };
    return item;
  }

  dispose(): void {
    this.subscription.dispose();
    this.emitter.dispose();
  }
}
