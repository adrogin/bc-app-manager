import * as vscode from 'vscode';
import { IBcBackend } from './backends/types';
import { EnvironmentConfig, EnvironmentSnapshot } from './domain/types';
import { IGraphCanvas } from './graph/canvas';
import { IGraphLayoutEngine } from './graph/layout';
import { IAuthStrategy } from './providers/auth/types';
import { ICredentialProvider } from './providers/credentials/types';
import { IDependencyResolver } from './resolvers/types';

/** Returned from activate(): other extensions plug in providers, backends and graph renderers through it. */
export interface BcExtMgrApi {
  readonly version: 1;
  registerCredentialProvider(p: ICredentialProvider): vscode.Disposable;
  registerAuthStrategy(s: IAuthStrategy): vscode.Disposable;
  registerBackend(b: IBcBackend): vscode.Disposable;
  registerDependencyResolver(r: IDependencyResolver): vscode.Disposable;
  registerGraphLayoutEngine(e: IGraphLayoutEngine): vscode.Disposable;
  registerGraphCanvas(c: IGraphCanvas): vscode.Disposable;
  getSnapshot(environmentId: string): EnvironmentSnapshot | undefined;
  /** Configured environments, workspace and user settings merged (no secrets). */
  getEnvironments(): EnvironmentConfig[];
}

export type {
  IBcBackend,
  IGraphCanvas,
  IGraphLayoutEngine,
  IAuthStrategy,
  ICredentialProvider,
  IDependencyResolver,
  EnvironmentSnapshot,
  EnvironmentConfig,
};
