import * as vscode from 'vscode';
import { Logger } from '../backends/http';
import { IBcBackend } from '../backends/types';
import { OperationPlan, planInstall, PlannerOptions, planPublish, planUninstall, planUnpublish } from '../domain/planner';
import { EnvironmentConfig } from '../domain/types';
import { errorLogText, errorMessage } from '../errors';
import { GraphPresenter } from '../graph/presenter';
import { manifestToAppInfo, readAppManifest } from '../resolvers/appPackage';
import { CatalogService } from '../services/catalogService';
import { EnvironmentService } from '../services/environmentService';
import { Executor, StepResult, verb } from '../services/executor';
import { AppRef } from './tree';

/** Plan, highlight, confirm, execute, refresh. Nothing reaches Business Central before the user confirms. */
export class Operations {
  constructor(
    private readonly envs: EnvironmentService,
    private readonly catalog: CatalogService,
    private readonly presenter: GraphPresenter,
    private readonly executor: Executor,
    private readonly log: Logger & { show(preserveFocus?: boolean): void },
  ) {}

  async uninstall(ref: AppRef, deleteData: boolean): Promise<void> {
    await this.removal(ref, 'uninstall', deleteData);
  }

  async unpublish(ref: AppRef): Promise<void> {
    await this.removal(ref, 'unpublish', false);
  }

  async install(ref: AppRef): Promise<void> {
    const { env, backend } = this.context(ref.envId);
    await this.catalog.ensureFresh(env.id);
    const plan = planInstall(env.id, this.catalog.graph(env.id)!, ref.key, this.options(env, backend));
    if (await this.confirm(plan, env)) {
      await this.execute(plan, env, backend, new Map());
    }
  }

  /** SaaS: install an app that is not installed yet (e.g. from AppSource) by its id. */
  async installById(envId: string): Promise<void> {
    const { env, backend } = this.context(envId);
    if (!backend.installById || env.readOnly) {
      void vscode.window.showErrorMessage(`"${env.name}" does not support installing apps by id.`);
      return;
    }
    const appId = await vscode.window.showInputBox({
      title: `Install app in ${env.name}`,
      prompt: 'App id (GUID)',
      ignoreFocusOut: true,
      validateInput: v => (/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v.trim()) ? undefined : 'Enter an app GUID'),
    });
    if (!appId) {
      return;
    }
    const targetVersion = await vscode.window.showInputBox({
      title: `Install app in ${env.name}`,
      prompt: 'Version (leave empty for the latest available)',
      ignoreFocusOut: true,
    });
    if (targetVersion === undefined) {
      return;
    }
    const withDeps = 'Install with dependencies';
    const only = 'Install only this app';
    const choice = await vscode.window.showWarningMessage(
      `Install app ${appId.trim()} in "${env.name}"?`,
      {
        modal: true,
        detail:
          "This accepts the publisher's license terms (EULA) on your behalf, as the Admin Center API requires.\n" +
          '"With dependencies" also installs or updates the apps it needs to the latest compatible versions.',
      },
      withDeps,
      only,
    );
    if (!choice) {
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Installing in ${env.name}`, cancellable: true },
      async (progress, token) => {
        try {
          const handle = await backend.installById!(env, appId.trim(), {
            targetVersion: targetVersion.trim() || undefined,
            installDependencies: choice === withDeps,
          });
          progress.report({ message: 'waiting for Business Central...' });
          await this.executor.wait(handle, env, backend, token);
          void vscode.window.showInformationMessage(`App ${appId.trim()} installed in "${env.name}".`);
        } catch (e) {
          this.log.error(`[${env.name}] install ${appId} failed: ${errorLogText(e)}`);
          void this.showError(`Install failed: ${errorMessage(e)}`);
        }
      },
    );
    await this.catalog.refresh(env.id).catch(() => undefined);
  }

  async publishFile(envId: string, uri?: vscode.Uri): Promise<void> {
    const { env, backend } = this.context(envId);
    if (!uri) {
      const picked = await vscode.window.showOpenDialog({
        title: `Publish app to ${env.name}`,
        filters: { 'Business Central app': ['app'] },
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        canSelectMany: false,
      });
      uri = picked?.[0];
    }
    if (!uri) {
      return;
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    let app;
    try {
      app = manifestToAppInfo(await readAppManifest(bytes));
    } catch (e) {
      void vscode.window.showErrorMessage(`Cannot read ${uri.fsPath}: ${errorMessage(e)}`);
      return;
    }
    await this.catalog.ensureFresh(env.id);
    const plan = planPublish(env.id, this.catalog.graph(env.id)!, app, this.options(env, backend));
    const fileName = uri.path.split('/').pop() ?? 'app.app';
    if (await this.confirm(plan, env)) {
      await this.execute(plan, env, backend, new Map([[plan.targetKey, { bytes, fileName }]]));
    }
  }

  private async removal(ref: AppRef, action: 'uninstall' | 'unpublish', deleteData: boolean): Promise<void> {
    const { env, backend } = this.context(ref.envId);
    await this.catalog.ensureFresh(env.id);
    const graph = this.catalog.graph(env.id)!;
    const opts = this.options(env, backend);
    opts.deleteData = deleteData;

    // Ask Business Central too where it can say: merged with the graph so the plan never under-reports.
    const target = graph.get(ref.key);
    if (target?.installed && backend.uninstallRequirements) {
      try {
        const reqs = await backend.uninstallRequirements(env, target.app);
        opts.extraDependentIds = reqs.map(r => r.appId);
      } catch (e) {
        this.log.warn(`[${env.name}] uninstallRequirements failed: ${errorMessage(e)}`);
      }
    }

    const plan = action === 'uninstall' ? planUninstall(env.id, graph, ref.key, opts) : planUnpublish(env.id, graph, ref.key, opts);
    if (await this.confirm(plan, env)) {
      await this.execute(plan, env, backend, new Map());
    }
  }

  private async confirm(plan: OperationPlan, env: EnvironmentConfig): Promise<boolean> {
    this.logPlan(plan, env);
    const req = plan.requested;
    if (plan.blockers.length > 0) {
      if (plan.impactedKeys.length > 0) {
        await this.presenter.highlightPlan(plan).catch(() => undefined);
      }
      await vscode.window.showErrorMessage(`Cannot ${req.action} ${req.app.name} in "${env.name}".`, {
        modal: true,
        detail: plan.blockers.map(b => `• ${b.message}`).join('\n'),
      });
      return false;
    }

    const dryRun = vscode.workspace.getConfiguration('bcExtMgr').get<boolean>('dryRun') === true;
    if (plan.needsImpactReview || dryRun) {
      await this.presenter.highlightPlan(plan).catch(e => this.log.warn(`Graph highlight failed: ${errorMessage(e)}`));
    }
    if (dryRun) {
      this.log.show(true);
      void vscode.window.showInformationMessage(`Dry run: the plan (${plan.steps.length} step(s)) is highlighted and logged; nothing was executed.`);
      return false;
    }

    const removing = req.action === 'uninstall' || req.action === 'unpublish';
    const n = plan.steps.length;
    const button =
      req.action === 'publish'
        ? 'Publish'
        : removing
          ? n > 1
            ? `Remove all ${n} apps`
            : req.action === 'uninstall'
              ? 'Uninstall'
              : 'Unpublish'
          : n > 1
            ? `Install all ${n} apps`
            : 'Install';
    const lines = plan.steps.map(
      (s, i) => `${i + 1}. ${verb(s)} ${s.app.name} ${s.app.version} (${s.app.publisher})${s.reason === 'requested' ? '' : ` [${s.reason}]`}`,
    );
    const notes: string[] = [];
    if (plan.needsImpactReview && n > 1) {
      notes.push(`${plan.impactedKeys.length} other app(s) are affected and highlighted in the graph.`);
    }
    if (req.action === 'publish') {
      notes.push(
        env.kind === 'saas'
          ? 'The app is uploaded through the Admin Center API (pteInstall) and installed immediately. This accepts the license terms (EULA) on your behalf, as the API requires.'
          : env.kind === 'container'
            ? 'The app is published in tenant scope with BcContainerHelper, without checking its signature, then synchronized and installed or upgraded. Publishing it from VS Code (F5) afterwards may be refused until it is unpublished.'
            : 'The app is published in dev scope through the developer endpoint, synchronized and installed.',
      );
    }
    if (req.deleteData) {
      notes.push('Data of every uninstalled app is deleted. This cannot be undone.');
    }
    notes.push(...plan.warnings.map(w => `Warning: ${w.message}`));
    const choice = await vscode.window.showWarningMessage(
      `${capitalize(req.action)} ${req.app.name} ${req.app.version} in "${env.name}"?`,
      { modal: true, detail: [lines.join('\n'), ...notes].join('\n\n') },
      button,
    );
    if (choice !== button) {
      await this.presenter.clearHighlights(env.id);
      return false;
    }

    const production = env.tags?.some(t => /^prod/i.test(t)) ?? false;
    if (req.deleteData || (removing && production)) {
      const typed = await vscode.window.showInputBox({
        title: req.deleteData ? 'Data will be deleted' : 'Production environment',
        prompt: `Type the environment name "${env.name}" to confirm.`,
        ignoreFocusOut: true,
        validateInput: v => (v === env.name ? undefined : 'Does not match the environment name'),
      });
      if (typed !== env.name) {
        await this.presenter.clearHighlights(env.id);
        return false;
      }
    }
    return true;
  }

  private async execute(
    plan: OperationPlan,
    env: EnvironmentConfig,
    backend: IBcBackend,
    files: Map<string, { bytes: Uint8Array; fileName: string }>,
  ): Promise<void> {
    let results: StepResult[] = [];
    try {
      results = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${env.name}`, cancellable: true },
        (progress, token) => this.executor.run(plan, env, backend, files, progress, token),
      );
    } catch (e) {
      void this.showError(errorMessage(e));
      return;
    }
    const ok = results.filter(r => r.status === 'succeeded').length;
    const failed = results.find(r => r.status === 'failed');
    const notRun = results.filter(r => r.status === 'notRun').length;
    if (failed) {
      void this.showError(
        `${verb(failed.step)} ${failed.step.app.name} failed: ${failed.message}. ${ok} step(s) succeeded, ${notRun} not run. Nothing was rolled back.`,
      );
    } else if (notRun > 0) {
      void vscode.window.showWarningMessage(`Stopped: ${ok} step(s) succeeded, ${notRun} not run.`);
    } else {
      void vscode.window.showInformationMessage(`Done: ${ok} step(s) completed in "${env.name}".`);
    }
    await this.presenter.clearHighlights(env.id);
    await this.catalog.refresh(env.id).catch(e => void this.showError(`Refresh failed: ${errorMessage(e)}`));
  }

  private context(envId: string): { env: EnvironmentConfig; backend: IBcBackend } {
    const env = this.envs.require(envId);
    return { env, backend: this.catalog.backendFor(env) };
  }

  private options(env: EnvironmentConfig, backend: IBcBackend): PlannerOptions {
    return {
      capabilities: backend.capabilities(env),
      protectedApps: vscode.workspace.getConfiguration('bcExtMgr').get<string[]>('protectedApps') ?? [],
      readOnly: env.readOnly,
      onlyInstalledVisible: backend.listsOnlyInstalledApps,
    };
  }

  private logPlan(plan: OperationPlan, env: EnvironmentConfig): void {
    const r = plan.requested;
    this.log.info(`[${env.name}] Plan: ${r.action} ${r.app.name} ${r.app.version}${r.deleteData ? ' (delete data)' : ''}`);
    plan.steps.forEach((s, i) => this.log.info(`  ${i + 1}. ${verb(s)} ${s.app.name} ${s.app.version} [${s.reason}]`));
    plan.blockers.forEach(b => this.log.warn(`  Blocker: ${b.message}`));
    plan.warnings.forEach(w => this.log.warn(`  Warning: ${w.message}`));
  }

  private async showError(message: string): Promise<void> {
    const choice = await vscode.window.showErrorMessage(message, 'Show Log');
    if (choice) {
      this.log.show();
    }
  }
}

function capitalize(s: string): string {
  return s[0].toUpperCase() + s.slice(1);
}
