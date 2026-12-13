import { DependencyGraph, GraphNode } from './dependencyGraph';
import { AppInfo, appKey, BcOperation } from './types';
import { satisfies } from './version';

export type StepAction = 'install' | 'uninstall' | 'publish' | 'unpublish';

export interface PlanStep {
  action: StepAction;
  app: AppInfo;
  key: string;
  reason: 'requested' | 'dependent' | 'dependency';
  deleteData?: boolean;
}

export interface PlanIssue {
  message: string;
  appKey?: string;
}

export interface OperationPlan {
  environmentId: string;
  requested: { action: StepAction; app: AppInfo; deleteData: boolean };
  /** In execution order. */
  steps: PlanStep[];
  /** Any blocker means the plan must not run. */
  blockers: PlanIssue[];
  warnings: PlanIssue[];
  /** Keys to highlight in the graph as impacted (excluding the target). */
  impactedKeys: string[];
  targetKey: string;
  /** True when the user must review the impact, not just confirm once. */
  needsImpactReview: boolean;
}

export interface PlannerOptions {
  /** Operations the environment's backend supports. */
  capabilities: Set<BcOperation>;
  /** App ids or publisher names that may never be removed (case-insensitive). */
  protectedApps?: string[];
  readOnly?: boolean;
  deleteData?: boolean;
  /**
   * App ids the service itself reports as dependents (SaaS uninstallRequirements).
   * Merged with what the graph finds, so the plan never under-reports.
   */
  extraDependentIds?: string[];
  /** The backend lists installed apps only, so missing published dependencies cannot be checked. */
  onlyInstalledVisible?: boolean;
}

export function planUninstall(envId: string, graph: DependencyGraph, key: string, opts: PlannerOptions): OperationPlan {
  const node = graph.get(key);
  const plan = emptyPlan(envId, 'uninstall', node, key, !!opts.deleteData);
  if (!node) {
    plan.blockers.push({ message: `App ${key} is not in the snapshot; refresh and try again.` });
    return plan;
  }
  if (!node.installed) {
    plan.blockers.push({ message: `${label(node)} is not installed.`, appKey: key });
    return plan;
  }

  const removeSet = collectInstalledDependents(graph, [key]);
  addExtraDependents(graph, removeSet, opts.extraDependentIds ?? [], plan);

  const order = graph.topologicalOrder(removeSet).reverse();
  plan.steps = order.map(k => ({
    action: 'uninstall' as const,
    app: graph.get(k)!.app,
    key: k,
    reason: k === key ? ('requested' as const) : ('dependent' as const),
    deleteData: opts.deleteData || undefined,
  }));

  checkCommon(plan, opts, opts.deleteData ? 'uninstallAndDeleteData' : 'uninstall');
  checkRemovable(graph, plan, removeSet, opts);
  warnUnknownDependencies(graph, plan, removeSet);
  warnCycles(graph, plan, removeSet);
  finish(plan, removeSet, key, !!opts.deleteData);
  return plan;
}

export function planUnpublish(envId: string, graph: DependencyGraph, key: string, opts: PlannerOptions): OperationPlan {
  const node = graph.get(key);
  const plan = emptyPlan(envId, 'unpublish', node, key, false);
  if (!node || node.missing) {
    plan.blockers.push({ message: `App ${key} is not published in this environment.` });
    return plan;
  }

  // Apps that must be unpublished: dependents whose constraint is met only by versions being unpublished.
  const unpublishSet = new Set<string>([key]);
  const queue = [key];
  while (queue.length > 0) {
    const k = queue.shift()!;
    const kNode = graph.get(k)!;
    for (const edge of graph.incomingEdges(k)) {
      if (unpublishSet.has(edge.from)) {
        continue;
      }
      const alternative = graph
        .versionsOf(kNode.app.id)
        .some(v => !v.missing && !unpublishSet.has(v.key) && satisfies(v.app.version, edge.minVersion));
      if (!alternative) {
        unpublishSet.add(edge.from);
        queue.push(edge.from);
      }
    }
  }

  // Everything installed among them (and their installed dependents) must be uninstalled first.
  const installedRoots = [...unpublishSet].filter(k => graph.get(k)!.installed);
  const uninstallSet = collectInstalledDependents(graph, installedRoots);
  if (installedRoots.length > 0) {
    addExtraDependents(graph, uninstallSet, opts.extraDependentIds ?? [], plan);
  }

  const uninstallSteps: PlanStep[] = graph
    .topologicalOrder(uninstallSet)
    .reverse()
    .map(k => ({ action: 'uninstall', app: graph.get(k)!.app, key: k, reason: k === key ? 'requested' : 'dependent' }));
  const unpublishSteps: PlanStep[] = graph
    .topologicalOrder(unpublishSet)
    .reverse()
    .map(k => ({ action: 'unpublish', app: graph.get(k)!.app, key: k, reason: k === key ? 'requested' : 'dependent' }));
  plan.steps = [...uninstallSteps, ...unpublishSteps];

  checkCommon(plan, opts, 'unpublish');
  if (uninstallSteps.length > 0 && !opts.capabilities.has('uninstall')) {
    plan.blockers.push({ message: 'This environment cannot uninstall apps, which unpublishing requires here.' });
  }
  const all = new Set([...uninstallSet, ...unpublishSet]);
  checkRemovable(graph, plan, all, opts);
  warnUnknownDependencies(graph, plan, all);
  warnCycles(graph, plan, all);
  finish(plan, all, key, false);
  return plan;
}

export function planInstall(envId: string, graph: DependencyGraph, key: string, opts: PlannerOptions): OperationPlan {
  const node = graph.get(key);
  const plan = emptyPlan(envId, 'install', node, key, false);
  if (!node || node.missing) {
    plan.blockers.push({ message: `App ${key} is not published in this environment.` });
    return plan;
  }
  if (node.installed) {
    plan.blockers.push({ message: `${label(node)} is already installed.`, appKey: key });
    return plan;
  }
  const deps = graph.dependenciesOf(key, true).filter(n => !n.installed);
  for (const d of deps.filter(n => n.missing)) {
    plan.blockers.push({ message: `Required dependency ${d.app.name} ${d.app.version} is not published.`, appKey: d.key });
  }
  const set = new Set<string>([key, ...deps.filter(n => !n.missing).map(n => n.key)]);
  plan.steps = graph.topologicalOrder(set).map(k => ({
    action: 'install' as const,
    app: graph.get(k)!.app,
    key: k,
    reason: k === key ? ('requested' as const) : ('dependency' as const),
  }));
  checkCommon(plan, opts, 'install');
  warnCycles(graph, plan, set);
  finish(plan, set, key, false);
  return plan;
}

/** `app` is the manifest read from the .app file being published. */
export function planPublish(envId: string, graph: DependencyGraph, app: AppInfo, opts: PlannerOptions): OperationPlan {
  const key = appKey(app);
  const plan = emptyPlan(envId, 'publish', undefined, key, false);
  plan.requested.app = app;
  for (const dep of app.dependencies) {
    const ok = graph.versionsOf(dep.id).some(n => !n.missing && satisfies(n.app.version, dep.minVersion));
    if (!ok && !isMicrosoftName(dep.publisher)) {
      const issue = { message: `Requires ${dep.name} (${dep.publisher}) ${dep.minVersion} or later, which is not in this environment.` };
      if (opts.onlyInstalledVisible) {
        plan.warnings.push({ message: `${issue.message} It may be published but not installed.` });
      } else {
        plan.blockers.push(issue);
      }
    }
  }
  if (graph.get(key)) {
    plan.warnings.push({ message: `${app.name} ${app.version} is already in this environment; publishing the same version may be refused.` });
  }
  plan.steps = [{ action: 'publish', app, key, reason: 'requested' }];
  checkCommon(plan, opts, 'publish');
  plan.needsImpactReview = plan.warnings.length > 0;
  return plan;
}

/** Apps listed in bcExtMgr.protectedApps, by id or publisher ("Microsoft" protects all Microsoft apps). */
export function isProtected(app: AppInfo, protectedApps: string[] = []): boolean {
  const lower = protectedApps.map(p => p.toLowerCase());
  return lower.includes(app.id.toLowerCase()) || lower.includes(app.publisher.toLowerCase());
}

function emptyPlan(
  envId: string,
  action: StepAction,
  node: GraphNode | undefined,
  key: string,
  deleteData: boolean,
): OperationPlan {
  return {
    environmentId: envId,
    requested: { action, app: node?.app ?? placeholderApp(key), deleteData },
    steps: [],
    blockers: [],
    warnings: [],
    impactedKeys: [],
    targetKey: key,
    needsImpactReview: false,
  };
}

function collectInstalledDependents(graph: DependencyGraph, roots: string[]): Set<string> {
  const set = new Set<string>(roots);
  for (const r of roots) {
    for (const d of graph.dependentsOf(r, true, n => n.installed)) {
      set.add(d.key);
    }
  }
  return set;
}

function addExtraDependents(graph: DependencyGraph, set: Set<string>, ids: string[], plan: OperationPlan): void {
  for (const id of ids) {
    const n = graph.installedOf(id);
    if (!n) {
      plan.warnings.push({ message: `Business Central reports dependent app ${id}, which is not in the snapshot.` });
      continue;
    }
    if (!set.has(n.key)) {
      plan.warnings.push({
        message: `${label(n)} was reported as a dependent by Business Central but not found in the dependency graph; it is included.`,
        appKey: n.key,
      });
      for (const k of collectInstalledDependents(graph, [n.key])) {
        set.add(k);
      }
    }
  }
}

function checkCommon(plan: OperationPlan, opts: PlannerOptions, op: BcOperation): void {
  if (opts.readOnly) {
    plan.blockers.push({ message: 'This environment is marked read-only.' });
  }
  if (!opts.capabilities.has(op)) {
    plan.blockers.push({ message: `This environment does not support "${op}".` });
  }
}

function checkRemovable(graph: DependencyGraph, plan: OperationPlan, keys: Set<string>, opts: PlannerOptions): void {
  for (const k of keys) {
    const n = graph.get(k)!;
    if (isProtected(n.app, opts.protectedApps)) {
      plan.blockers.push({ message: `${label(n)} is protected and cannot be removed.`, appKey: k });
    } else if (n.app.canBeUninstalled === false && n.installed) {
      plan.blockers.push({ message: `Business Central reports that ${label(n)} cannot be uninstalled.`, appKey: k });
    }
  }
}

function warnUnknownDependencies(graph: DependencyGraph, plan: OperationPlan, keys: Set<string>): void {
  const unknown = [...graph.nodes.values()].filter(
    n => !keys.has(n.key) && !n.missing && n.app.dependencySource === 'unknown',
  );
  if (unknown.length > 0) {
    plan.warnings.push({
      message: `Dependencies of ${unknown.length} app(s) are unknown (${unknown
        .slice(0, 5)
        .map(n => n.app.name)
        .join(', ')}${unknown.length > 5 ? ', ...' : ''}); the list of affected apps may be incomplete.`,
    });
  }
}

function warnCycles(graph: DependencyGraph, plan: OperationPlan, keys: Set<string>): void {
  for (const cycle of graph.cycles()) {
    if (cycle.some(k => keys.has(k))) {
      plan.warnings.push({ message: `Dependency cycle detected: ${cycle.join(' -> ')}. Execution order within it is arbitrary.` });
    }
  }
}

function finish(plan: OperationPlan, keys: Set<string>, target: string, deleteData: boolean): void {
  plan.impactedKeys = [...keys].filter(k => k !== target);
  plan.needsImpactReview = plan.steps.length > 1 || deleteData || plan.warnings.length > 0;
}

function label(n: GraphNode): string {
  return `${n.app.name} ${n.app.version}`;
}

function isMicrosoftName(publisher: string): boolean {
  return publisher.toLowerCase() === 'microsoft';
}

function placeholderApp(key: string): AppInfo {
  const [id, version] = key.split('@');
  return {
    id,
    name: id,
    publisher: '',
    version: version ?? '',
    state: 'publishedOnly',
    scope: 'global',
    isMicrosoft: false,
    dependencies: [],
    dependencySource: 'unknown',
  };
}
