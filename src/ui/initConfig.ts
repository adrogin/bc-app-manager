import * as vscode from 'vscode';
import { EnvironmentConfig } from '../domain/types';
import { EnvironmentKind, planInit } from '../services/defaultConfig';
import { openSettingsFile, revealText, SettingsScope } from './settingsFile';

const SECTION = 'bcExtMgr';

/**
 * "BC: Initialize Configuration": asks for the kind of server (as AL's "Go!" does), adds one sample
 * environment of that kind to user or workspace settings, writes the main settings at their defaults
 * where unset, and opens that settings.json at the new entry. Run again to add another environment.
 */
export async function initializeConfiguration(): Promise<void> {
  const kind = await pickKind();
  if (!kind) {
    return;
  }
  const target = await pickTarget();
  if (target === undefined) {
    return;
  }
  const config = vscode.workspace.getConfiguration(SECTION);
  const valueAt = (key: string) => {
    const i = config.inspect(key);
    return target === vscode.ConfigurationTarget.Global ? i?.globalValue : i?.workspaceValue;
  };

  const plan = planInit(kind, valueAt('environments') as EnvironmentConfig[] | undefined, key => valueAt(key) !== undefined);
  for (const [key, value] of Object.entries(plan.settings)) {
    await config.update(key, value, target);
  }
  await config.update('environments', plan.environments, target);

  // Select the new entry's name so it can be typed over.
  revealText(await openSettingsFile(target), plan.added.name, `"${plan.added.id}"`);
  vscode.window.showInformationMessage(
    `Added "${plan.added.name}". Replace the sample values${kind === 'container' ? '.' : ', then use BC: Set Credential for it.'}`,
  );
}

async function pickKind(): Promise<EnvironmentKind | undefined> {
  const pick = await vscode.window.showQuickPick(
    [
      { label: 'Microsoft cloud sandbox', detail: 'Business Central online (SaaS), through the Admin Center API', envKind: 'saas' as const },
      { label: 'Your own server', detail: 'Business Central on-premises, through the Automation API and developer endpoint', envKind: 'onprem' as const },
      { label: 'Local container', detail: 'Business Central in a Docker container on this machine, through BcContainerHelper (PowerShell)', envKind: 'container' as const },
    ],
    { title: 'Initialize Configuration', placeHolder: 'Select server', ignoreFocusOut: true },
  );
  return pick?.envKind;
}

async function pickTarget(): Promise<SettingsScope | undefined> {
  if (!vscode.workspace.workspaceFolders?.length) {
    return vscode.ConfigurationTarget.Global;
  }
  const pick = await vscode.window.showQuickPick(
    [
      { label: 'User settings', detail: 'Available in every window', target: vscode.ConfigurationTarget.Global as SettingsScope },
      {
        label: 'Workspace settings',
        detail: 'Only in this workspace; shareable with the team through source control (no secrets are written)',
        target: vscode.ConfigurationTarget.Workspace as SettingsScope,
      },
    ],
    { title: 'Initialize Configuration', placeHolder: 'Where should the configuration be written?', ignoreFocusOut: true },
  );
  return pick?.target;
}
