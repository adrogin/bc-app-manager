import * as vscode from 'vscode';
import { environmentTarget, kindLabel } from '../domain/environment';
import { EnvironmentConfig } from '../domain/types';
import { errorLogText, errorMessage } from '../errors';
import { GraphPresenter } from '../graph/presenter';
import { CatalogService } from '../services/catalogService';
import { EnvironmentService } from '../services/environmentService';
import { Operations } from './operations';
import { AppItem, AppRef, EnvItem } from './tree';
import { initializeConfiguration } from './initConfig';
import { editEnvironments } from './editEnvironments';
import { addEnvironmentWizard } from './wizard';

interface Deps {
  envs: EnvironmentService;
  catalog: CatalogService;
  presenter: GraphPresenter;
  ops: Operations;
  log: { show(preserveFocus?: boolean): void; error(m: string): void };
}

export function registerCommands(d: Deps): vscode.Disposable[] {
  const { envs, catalog, presenter, ops } = d;

  const cmd = (id: string, fn: (...args: any[]) => Promise<unknown>) =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        await fn(...args);
      } catch (e) {
        d.log.error(`${id}: ${errorLogText(e)}`);
        const choice = await vscode.window.showErrorMessage(errorMessage(e), 'Show Log');
        if (choice) {
          d.log.show();
        }
      }
    });

  const pickEnv = async (arg: unknown, filter?: (e: EnvironmentConfig) => boolean): Promise<EnvironmentConfig | undefined> => {
    if (arg instanceof EnvItem) {
      return arg.env;
    }
    const id = (arg as { envId?: string } | undefined)?.envId;
    if (id) {
      return envs.get(id);
    }
    const list = envs.all().filter(filter ?? (() => true));
    if (list.length === 1) {
      return list[0];
    }
    const pick = await vscode.window.showQuickPick(
      list.map(e => ({ label: e.name, description: `${kindLabel(e)} · ${environmentTarget(e)}`, env: e })),
      { title: 'Business Central environment' },
    );
    return pick?.env;
  };

  const appRef = (arg: unknown): AppRef => {
    if (arg instanceof AppItem) {
      return { envId: arg.envId, key: arg.key };
    }
    const ref = arg as AppRef | undefined;
    if (!ref?.envId || !ref.key) {
      throw new Error('Run this command from an app in the Environments view or the graph.');
    }
    return ref;
  };

  const setCredentials = async (env: EnvironmentConfig): Promise<void> => {
    const needed = envs.authStrategyFor(env).requiredCredentials(env);
    if (needed.length === 0) {
      void vscode.window.showInformationMessage(
        env.kind === 'container' ? `"${env.name}" is a container and needs no credentials.` : `"${env.name}" uses interactive sign-in; no secret to store.`,
      );
      return;
    }
    const provider = envs.credentialProviderFor(env);
    for (const c of needed) {
      const ref = { environmentId: env.id, kind: c.kind, account: c.account };
      if (provider.isReadOnly) {
        void vscode.window.showInformationMessage(`Set the secret for "${env.name}" in ${provider.describeLocation(ref)}.`);
        continue;
      }
      const secret = await vscode.window.showInputBox({ title: env.name, prompt: c.prompt, password: true, ignoreFocusOut: true });
      if (secret) {
        await provider.store({ ref, secret });
      }
    }
  };

  const refreshWithProgress = async (env: EnvironmentConfig) =>
    vscode.window.withProgress(
      { location: { viewId: 'bcExtMgr.environments' }, title: `Refreshing ${env.name}` },
      () => catalog.refresh(env.id),
    );

  return [
    cmd('bcExtMgr.addEnvironment', async () => {
      const env = await addEnvironmentWizard(envs);
      if (!env) {
        return;
      }
      if (env.kind !== 'container') {
        await setCredentials(env);
      }
      void refreshWithProgress(env).catch(() => undefined);
    }),

    cmd('bcExtMgr.initializeConfiguration', initializeConfiguration),

    cmd('bcExtMgr.editEnvironments', async (arg?: unknown) => editEnvironments(envs, arg)),

    cmd('bcExtMgr.removeEnvironment', async arg => {
      const env = await pickEnv(arg);
      if (!env) {
        return;
      }
      const ok = await vscode.window.showWarningMessage(
        `Delete environment "${env.name}"?`,
        { modal: true, detail: 'Its settings entry, stored secrets and cached snapshot are deleted. Nothing changes in Business Central.' },
        'Delete',
      );
      if (ok !== 'Delete') {
        return;
      }
      try {
        // Best effort: an environment with an unknown auth type or provider must still be deletable.
        const provider = envs.credentialProviderFor(env);
        for (const c of envs.authStrategyFor(env).requiredCredentials(env)) {
          await provider.delete({ environmentId: env.id, kind: c.kind, account: c.account }).catch(() => undefined);
        }
      } catch {
        // nothing stored that we know how to find
      }
      await catalog.clear(env.id);
      await envs.remove(env.id);
    }),

    cmd('bcExtMgr.setCredential', async arg => {
      const env = await pickEnv(arg);
      if (env) {
        await setCredentials(env);
      }
    }),

    cmd('bcExtMgr.signOut', async arg => {
      const env = await pickEnv(arg);
      if (!env) {
        return;
      }
      await envs.authStrategyFor(env).signOut(env);
      const msg =
        env.kind === 'saas' && env.authFlow === 'vscodeMicrosoft'
          ? 'Microsoft sessions are managed by VS Code: sign out from the Accounts menu.'
          : `Cached tokens for "${env.name}" cleared.`;
      void vscode.window.showInformationMessage(msg);
    }),

    cmd('bcExtMgr.testConnection', async arg => {
      const env = await pickEnv(arg);
      if (!env) {
        return;
      }
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Testing ${env.name}` },
        () => catalog.backendFor(env).ping(env),
      );
      void vscode.window.showInformationMessage(`${env.name}: ${result}`);
    }),

    cmd('bcExtMgr.refresh', async arg => {
      const env = await pickEnv(arg);
      if (env) {
        await refreshWithProgress(env);
      }
    }),

    // Every environment is refreshed; the combined error (if any) is shown once all have finished.
    cmd('bcExtMgr.refreshAll', async () =>
      vscode.window.withProgress(
        { location: { viewId: 'bcExtMgr.environments' }, title: 'Refreshing environments' },
        () => catalog.refreshAll(),
      ),
    ),

    cmd('bcExtMgr.showGraph', async arg => {
      if (arg instanceof AppItem) {
        await presenter.show(arg.envId, { focusKey: arg.key, highlights: undefined });
        return;
      }
      const env = await pickEnv(arg);
      if (env) {
        await presenter.show(env.id, { focusKey: undefined, highlights: undefined });
      }
    }),

    cmd('bcExtMgr.installApp', async arg => ops.install(appRef(arg))),
    cmd('bcExtMgr.uninstallApp', async arg => ops.uninstall(appRef(arg), false)),
    cmd('bcExtMgr.uninstallAppDeleteData', async arg => ops.uninstall(appRef(arg), true)),
    cmd('bcExtMgr.unpublishApp', async arg => ops.unpublish(appRef(arg))),

    cmd('bcExtMgr.installAppById', async arg => {
      const env = await pickEnv(arg, e => e.kind === 'saas');
      if (env) {
        await ops.installById(env.id);
      }
    }),

    cmd('bcExtMgr.publishAppFile', async (arg, uri?: vscode.Uri) => {
      // From the explorer context menu the first argument is the file.
      const fileArg = arg instanceof vscode.Uri ? arg : uri;
      const env = await pickEnv(arg instanceof vscode.Uri ? undefined : arg);
      if (env) {
        await ops.publishFile(env.id, fileArg);
      }
    }),

    cmd('bcExtMgr.exportGraph', async arg => {
      const env = await pickEnv(arg);
      if (!env) {
        return;
      }
      if (!catalog.graph(env.id)) {
        await catalog.refresh(env.id);
      }
      const text = await presenter.mermaidText(env.id);
      if (!text) {
        throw new Error('The Mermaid layout engine is not available.');
      }
      const doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content: `# ${env.name}: app dependencies\n\n\`\`\`mermaid\n${text}\n\`\`\`\n`,
      });
      await vscode.window.showTextDocument(doc);
    }),
  ];
}
