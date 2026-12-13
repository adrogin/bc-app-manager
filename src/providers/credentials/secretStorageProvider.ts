import * as vscode from 'vscode';
import { Credential, CredentialKind, CredentialRef, ICredentialProvider } from './types';

const PREFIX = 'bcExtMgr/';

/** Default provider: VS Code SecretStorage, backed by the OS keychain. */
export class SecretStorageCredentialProvider implements ICredentialProvider, vscode.Disposable {
  readonly id = 'vscode-secret-storage';
  readonly displayName = 'VS Code Secret Storage';
  readonly isReadOnly = false;
  private readonly emitter = new vscode.EventEmitter<CredentialRef>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly secrets: vscode.SecretStorage) {
    this.sub = secrets.onDidChange(e => {
      const ref = parseKey(e.key);
      if (ref) {
        this.emitter.fire(ref);
      }
    });
  }

  supports(_kind: CredentialKind): boolean {
    return true;
  }

  async get(ref: CredentialRef): Promise<Credential | undefined> {
    const secret = await this.secrets.get(keyOf(ref));
    return secret === undefined ? undefined : { ref, secret };
  }

  async store(credential: Credential): Promise<void> {
    await this.secrets.store(keyOf(credential.ref), credential.secret);
  }

  async delete(ref: CredentialRef): Promise<void> {
    await this.secrets.delete(keyOf(ref));
  }

  describeLocation(_ref: CredentialRef): string {
    return 'VS Code Secret Storage (use "BC: Set Credential")';
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}

function keyOf(ref: CredentialRef): string {
  return `${PREFIX}${ref.environmentId}/${ref.kind}/${ref.account ?? ''}`;
}

function parseKey(key: string): CredentialRef | undefined {
  if (!key.startsWith(PREFIX)) {
    return undefined;
  }
  const [environmentId, kind, account] = key.slice(PREFIX.length).split('/');
  return { environmentId, kind: kind as CredentialKind, account: account || undefined };
}
