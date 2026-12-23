import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { ContainerEnvironmentConfig, EnvironmentConfig, OnPremEnvironmentConfig, SaaSEnvironmentConfig } from '../domain/types';
import { CONTAINER_NAME, ContainerInfo, listBcContainers } from '../powershell/docker';
import { EnvironmentService } from '../services/environmentService';

/** Multi-step input for a new environment. Returns undefined when cancelled. */
export async function addEnvironmentWizard(envs: EnvironmentService): Promise<EnvironmentConfig | undefined> {
  const kind = await vscode.window.showQuickPick(
    [
      { label: 'SaaS', description: 'Business Central online (Admin Center API)', value: 'saas' as const },
      { label: 'OnPrem', description: 'Business Central server (Automation API and developer endpoint)', value: 'onprem' as const },
      { label: 'Local container', description: 'Docker container on this machine (BcContainerHelper, PowerShell)', value: 'container' as const },
    ],
    { title: 'Add Environment (1/3): kind', ignoreFocusOut: true },
  );
  if (!kind) {
    return undefined;
  }
  const env = kind.value === 'saas' ? await saas() : kind.value === 'onprem' ? await onPrem() : await container();
  if (!env) {
    return undefined;
  }

  const providers = envs.credentialProviders.all();
  if (providers.length > 1 && envs.authStrategyFor(env).requiredCredentials(env).length > 0) {
    const pick = await vscode.window.showQuickPick(
      providers.map(p => ({ label: p.displayName, description: p.isReadOnly ? 'read-only' : '', id: p.id })),
      { title: 'Where should the secret come from?', ignoreFocusOut: true },
    );
    if (!pick) {
      return undefined;
    }
    env.credentialProvider = pick.id;
  }

  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  const scope = hasWorkspace
    ? await vscode.window.showQuickPick(
        [
          { label: 'Workspace', description: 'Shared through .vscode/settings.json', target: vscode.ConfigurationTarget.Workspace },
          { label: 'User', description: 'Only on this machine', target: vscode.ConfigurationTarget.Global },
        ],
        { title: 'Add Environment (3/3): save to', ignoreFocusOut: true },
      )
    : { target: vscode.ConfigurationTarget.Global };
  if (!scope) {
    return undefined;
  }
  await envs.add(env, scope.target);
  return env;
}

async function saas(): Promise<SaaSEnvironmentConfig | undefined> {
  const name = await ask('Display name', 'Contoso Production');
  const tenantId = name && (await ask('Entra ID tenant (GUID or domain)', 'contoso.onmicrosoft.com'));
  const environmentName = tenantId && (await ask('Environment name', 'Production'));
  if (!environmentName) {
    return undefined;
  }
  const flow = await vscode.window.showQuickPick(
    [
      { label: 'Microsoft account in VS Code', description: 'Interactive sign-in', value: 'vscodeMicrosoft' as const },
      { label: 'Client credentials', description: 'Entra app registered in Business Central, client secret', value: 'clientCredentials' as const },
    ],
    { title: 'Add Environment (2/3): sign-in', ignoreFocusOut: true },
  );
  if (!flow) {
    return undefined;
  }
  const clientId =
    flow.value === 'clientCredentials'
      ? await ask('Client (application) id', '00000000-0000-0000-0000-000000000000')
      : await ask('Client id override (optional; leave empty for VS Code default)', '', true);
  if (clientId === undefined) {
    return undefined;
  }
  return {
    id: randomUUID(),
    kind: 'saas',
    name,
    tenantId,
    environmentName,
    authFlow: flow.value,
    clientId: clientId || undefined,
  };
}

async function onPrem(): Promise<OnPremEnvironmentConfig | undefined> {
  const name = await ask('Display name', 'Contoso Test (OnPrem)');
  const baseUrl =
    name &&
    (await ask('Server base URL', 'https://bc.contoso.local', false, v => {
      try {
        new URL(v);
        return undefined;
      } catch {
        return 'Enter a URL such as https://bc.contoso.local';
      }
    }));
  const serverInstance = baseUrl && (await ask('Server instance', 'BC'));
  if (!serverInstance) {
    return undefined;
  }
  const tenant = await ask('Tenant (optional; leave empty for single-tenant)', 'default', true);
  if (tenant === undefined) {
    return undefined;
  }
  const auth = await vscode.window.showQuickPick(
    [
      { label: 'NavUserPassword', detail: 'Business Central user name and password', value: 'UserPassword' as const },
      { label: 'Windows', detail: 'DOMAIN\\user and Windows password (NTLM)', value: 'Windows' as const },
    ],
    { title: 'Add Environment', placeHolder: 'Credential type of the server instance (ClientServicesCredentialType)', ignoreFocusOut: true },
  );
  if (!auth) {
    return undefined;
  }
  const userName =
    auth.value === 'Windows'
      ? await ask('Windows user name', 'CONTOSO\\jdoe or jdoe@contoso.com', false, v =>
          v.includes('\\') || v.includes('@') ? undefined : 'Enter DOMAIN\\user or user@domain',
        )
      : await ask('User name (NavUserPassword)', 'admin');
  if (!userName) {
    return undefined;
  }
  const port = (v: string) => (v === '' || /^\d+$/.test(v) ? undefined : 'Enter a port number');
  const apiPort = await ask('API port (empty for 7048)', '7048', true, port);
  const devPort = apiPort !== undefined ? await ask('Developer endpoint port (empty for 7049)', '7049', true, port) : undefined;
  if (devPort === undefined) {
    return undefined;
  }
  return {
    id: randomUUID(),
    kind: 'onprem',
    name,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    serverInstance,
    tenant: tenant || undefined,
    authType: auth.value,
    userName,
    apiPort: apiPort ? Number(apiPort) : undefined,
    devPort: devPort ? Number(devPort) : undefined,
  };
}

async function container(): Promise<ContainerEnvironmentConfig | undefined> {
  const found = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Looking for Business Central containers' },
    () => listBcContainers().catch((): ContainerInfo[] => []),
  );
  let containerName: string | undefined;
  if (found.length > 0) {
    const other = 'Enter a name...';
    const pick = await vscode.window.showQuickPick(
      [...found.map(c => ({ label: c.name, description: c.running ? 'running' : 'stopped' })), { label: other, description: '' }],
      { title: 'Add Environment (2/3): container', ignoreFocusOut: true },
    );
    if (!pick) {
      return undefined;
    }
    containerName = pick.label === other ? undefined : pick.label;
  }
  containerName ??= await ask('Container name', 'bcserver', false, v => (CONTAINER_NAME.test(v) ? undefined : 'Not a valid container name'));
  const name = containerName && (await ask('Display name', containerName, false, undefined, containerName));
  if (!containerName || !name) {
    return undefined;
  }
  const tenant = await ask('Tenant (optional; leave empty for "default")', 'default', true);
  if (tenant === undefined) {
    return undefined;
  }
  return { id: randomUUID(), kind: 'container', name, containerName, tenant: tenant || undefined };
}

async function ask(
  prompt: string,
  placeHolder: string,
  optional = false,
  validate?: (v: string) => string | undefined,
  value?: string,
): Promise<string | undefined> {
  const v = await vscode.window.showInputBox({
    title: 'Add Environment',
    prompt,
    placeHolder,
    value,
    ignoreFocusOut: true,
    validateInput: v => (!optional && !v.trim() ? 'Required' : v.trim() && validate ? validate(v.trim()) : undefined),
  });
  return v === undefined ? undefined : v.trim();
}
