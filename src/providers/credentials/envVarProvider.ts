import * as vscode from 'vscode';
import { Credential, CredentialKind, CredentialRef, ICredentialProvider } from './types';

/** Read-only provider for CI and dev containers: BCEM_<ENVID>_<KIND>, e.g. BCEM_DEV_SANDBOX_CLIENTSECRET. */
export class EnvVarCredentialProvider implements ICredentialProvider {
  readonly id = 'environment-variables';
  readonly displayName = 'Environment variables';
  readonly isReadOnly = true;
  private readonly emitter = new vscode.EventEmitter<CredentialRef>();
  readonly onDidChange = this.emitter.event;

  supports(_kind: CredentialKind): boolean {
    return true;
  }

  async get(ref: CredentialRef): Promise<Credential | undefined> {
    const secret = process.env[varName(ref)];
    return secret ? { ref, secret } : undefined;
  }

  async store(): Promise<void> {
    throw new Error('The environment-variables credential provider is read-only.');
  }

  async delete(): Promise<void> {
    // Nothing to delete: values live in the process environment.
  }

  describeLocation(ref: CredentialRef): string {
    return `environment variable ${varName(ref)}`;
  }
}

export function varName(ref: CredentialRef): string {
  const id = ref.environmentId.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return `BCEM_${id}_${ref.kind.toUpperCase()}`;
}
