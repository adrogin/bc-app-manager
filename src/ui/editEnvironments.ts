import * as vscode from 'vscode';
import { EnvironmentConfig } from '../domain/types';
import { EnvironmentService } from '../services/environmentService';
import { openSettingsFile, revealText, SettingsScope } from './settingsFile';
import { EnvItem } from './tree';

const KEY = '"bcExtMgr.environments"';

/**
 * Opens the settings.json that defines the environments: user or workspace, whichever has them;
 * asks when both do. From an environment's context menu, opens its own scope at its entry.
 */
export async function editEnvironments(envs: EnvironmentService, arg?: unknown): Promise<void> {
  const { workspace, user } = envs.byScope();

  if (arg instanceof EnvItem) {
    const scope: SettingsScope = workspace.some(e => e.id === arg.env.id)
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    const editor = await openSettingsFile(scope);
    revealText(editor, arg.env.name, `"${arg.env.id}"`) || revealText(editor, KEY);
    return;
  }

  let scope: SettingsScope | undefined;
  if (workspace.length && user.length) {
    scope = await pickScope(workspace, user);
  } else if (workspace.length) {
    scope = vscode.ConfigurationTarget.Workspace;
  } else if (user.length) {
    scope = vscode.ConfigurationTarget.Global;
  } else {
    const choice = await vscode.window.showInformationMessage(
      'No Business Central environments are configured in user or workspace settings.',
      'Initialize Configuration',
      'Open User Settings',
    );
    if (choice === 'Initialize Configuration') {
      await vscode.commands.executeCommand('bcExtMgr.initializeConfiguration');
      return;
    }
    scope = choice ? vscode.ConfigurationTarget.Global : undefined;
  }
  if (scope !== undefined) {
    revealText(await openSettingsFile(scope), KEY);
  }
}

async function pickScope(workspace: EnvironmentConfig[], user: EnvironmentConfig[]): Promise<SettingsScope | undefined> {
  const names = (l: EnvironmentConfig[]) => l.map(e => e.name).join(', ');
  const pick = await vscode.window.showQuickPick(
    [
      { label: 'Workspace settings', description: `${workspace.length} environment(s)`, detail: names(workspace), scope: vscode.ConfigurationTarget.Workspace as SettingsScope },
      { label: 'User settings', description: `${user.length} environment(s)`, detail: names(user), scope: vscode.ConfigurationTarget.Global as SettingsScope },
    ],
    { title: 'Edit Environments', placeHolder: 'Environments are defined in both user and workspace settings. Which file?' },
  );
  return pick?.scope;
}
