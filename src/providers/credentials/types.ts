import * as vscode from 'vscode';

export type CredentialKind = 'password' | 'clientSecret';

export interface CredentialRef {
  environmentId: string;
  kind: CredentialKind;
  /** User name or client id. */
  account?: string;
}

export interface Credential {
  ref: CredentialRef;
  /** Never logged, never written to settings. */
  secret: string;
}

/** Stores and returns secrets by reference. Knows nothing about Business Central. */
export interface ICredentialProvider {
  readonly id: string;
  readonly displayName: string;
  readonly isReadOnly: boolean;
  supports(kind: CredentialKind): boolean;
  get(ref: CredentialRef): Promise<Credential | undefined>;
  store(credential: Credential): Promise<void>;
  delete(ref: CredentialRef): Promise<void>;
  /** Where to set the secret, shown when a read-only provider has none. */
  describeLocation(ref: CredentialRef): string;
  readonly onDidChange: vscode.Event<CredentialRef>;
}
