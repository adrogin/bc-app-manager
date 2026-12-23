import * as vscode from 'vscode';
import { BcExtMgrApi } from './api';
import { ContainerBackend } from './backends/containerBackend';
import { OnPremBackend } from './backends/onPremBackend';
import { SaaSBackend } from './backends/saasBackend';
import { BackendContext, IBcBackend } from './backends/types';
import { IGraphCanvas } from './graph/canvas';
import { IGraphLayoutEngine } from './graph/layout';
import { MermaidLayoutEngine } from './graph/mermaidLayout';
import { GraphPresenter } from './graph/presenter';
import { WebviewCanvas } from './graph/webviewCanvas';
import { PowerShellHosts } from './powershell/host';
import { BasicAuth, ClientCredentialsAuth, NoAuth, VsCodeMicrosoftAuth, WindowsNtlmAuth } from './providers/auth/strategies';
import { IAuthStrategy } from './providers/auth/types';
import { EnvVarCredentialProvider } from './providers/credentials/envVarProvider';
import { SecretStorageCredentialProvider } from './providers/credentials/secretStorageProvider';
import { ICredentialProvider } from './providers/credentials/types';
import { Registry } from './registry';
import { SymbolManifestResolver } from './resolvers/symbolManifestResolver';
import { IDependencyResolver } from './resolvers/types';
import { CatalogService } from './services/catalogService';
import { EnvironmentService } from './services/environmentService';
import { Executor } from './services/executor';
import { registerCommands } from './ui/commands';
import { Operations } from './ui/operations';
import { EnvironmentsTree } from './ui/tree';

export function activate(context: vscode.ExtensionContext): BcExtMgrApi {
  const log = vscode.window.createOutputChannel('BC Extension Manager', { log: true });
  const config = () => vscode.workspace.getConfiguration('bcExtMgr');

  // Extension points, each a registry other extensions can add to through the API.
  const credentialProviders = new Registry<ICredentialProvider>('credential provider');
  const authStrategies = new Registry<IAuthStrategy>('auth strategy');
  const backends = new Registry<IBcBackend>('backend');
  const resolvers = new Registry<IDependencyResolver>('dependency resolver');
  const engines = new Registry<IGraphLayoutEngine>('graph layout engine');
  const canvases = new Registry<IGraphCanvas>('graph canvas');

  const envs = new EnvironmentService(credentialProviders, authStrategies);
  const backendCtx: BackendContext = {
    authHeaders: env => envs.authHeaders(env),
    transport: env => envs.transport(env),
    adminApiVersion: () => config().get<string>('saas.adminApiVersion') ?? 'v2.29',
    readTimeoutMs: () => {
      const s = config().get<number>('requestTimeoutSeconds') ?? 60;
      return s > 0 ? Math.min(Math.max(s, 5), 300) * 1000 : undefined;
    },
    log,
  };
  const catalog = new CatalogService(envs, backends, resolvers, context.globalState, log);

  // v1 implementations.
  const secretStorage = new SecretStorageCredentialProvider(context.secrets);
  const webview = new WebviewCanvas(context.extensionUri);
  const powerShell = new PowerShellHosts({ scriptPath: context.asAbsolutePath('powershell/containerHost.ps1'), log });
  context.subscriptions.push(
    log,
    powerShell,
    envs,
    catalog,
    secretStorage,
    credentialProviders.register(secretStorage),
    credentialProviders.register(new EnvVarCredentialProvider()),
    authStrategies.register(new VsCodeMicrosoftAuth()),
    authStrategies.register(new ClientCredentialsAuth()),
    authStrategies.register(new BasicAuth()),
    authStrategies.register(new WindowsNtlmAuth()),
    authStrategies.register(new NoAuth()),
    backends.register(new SaaSBackend(backendCtx)),
    backends.register(new OnPremBackend(backendCtx)),
    backends.register(new ContainerBackend(powerShell, backendCtx)),
    resolvers.register(new SymbolManifestResolver(catalog.manifestCache, () => config().get<number>('concurrency') ?? 4)),
    engines.register(new MermaidLayoutEngine()),
    canvases.register(webview),
    webview,
  );

  const presenter = new GraphPresenter(envs, catalog, engines, canvases);
  const ops = new Operations(envs, catalog, presenter, new Executor(log), log);
  const tree = new EnvironmentsTree(envs, catalog);
  context.subscriptions.push(
    presenter,
    tree,
    vscode.window.registerTreeDataProvider('bcExtMgr.environments', tree),
    ...registerCommands({ envs, catalog, presenter, ops, log }),
  );

  // Optional background refresh.
  const timer = setInterval(() => {
    const minutes = config().get<number>('autoRefreshMinutes') ?? 0;
    if (minutes <= 0) {
      return;
    }
    for (const env of envs.all()) {
      if (catalog.ageMinutes(env.id) >= minutes && catalog.loadState(env.id).kind !== 'loading') {
        void catalog.refreshAutomatically(env.id)?.catch(() => undefined);
      }
    }
  }, 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  return {
    version: 1,
    registerCredentialProvider: p => credentialProviders.register(p),
    registerAuthStrategy: s => authStrategies.register(s),
    registerBackend: b => backends.register(b),
    registerDependencyResolver: r => resolvers.register(r),
    registerGraphLayoutEngine: e => engines.register(e),
    registerGraphCanvas: c => canvases.register(c),
    getSnapshot: id => catalog.snapshot(id),
    getEnvironments: () => envs.all(),
  };
}

export function deactivate(): void {
  // Disposables are released through context.subscriptions.
}
