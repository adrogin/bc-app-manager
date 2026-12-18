import * as vscode from 'vscode';
import { createNtlmTransport, Transport } from '../../backends/transport';
import { EnvironmentConfig } from '../../domain/types';
import { BcError } from '../../errors';
import { ICredentialProvider } from '../credentials/types';
import { BC_RESOURCE, IAuthStrategy } from './types';

/** SaaS, interactive: VS Code's built-in Microsoft account provider. No stored secret. */
export class VsCodeMicrosoftAuth implements IAuthStrategy {
  readonly id = 'vscodeMicrosoft';

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'saas' && env.authFlow === 'vscodeMicrosoft';
  }

  requiredCredentials(): [] {
    return [];
  }

  async getAuthHeaders(env: EnvironmentConfig): Promise<Record<string, string>> {
    if (env.kind !== 'saas') {
      throw new BcError('notSupported', 'VS Code Microsoft sign-in applies to SaaS environments only.');
    }
    const scopes = [`${BC_RESOURCE}/.default`, `VSCODE_TENANT:${env.tenantId}`];
    if (env.clientId) {
      scopes.push(`VSCODE_CLIENT_ID:${env.clientId}`);
    }
    const session = await vscode.authentication.getSession('microsoft', scopes, { createIfNone: true });
    return { Authorization: `Bearer ${session.accessToken}` };
  }

  async signOut(): Promise<void> {
    // VS Code owns Microsoft sessions; users sign out from the Accounts menu.
  }
}

/** SaaS, unattended: Entra app registered in Business Central, client secret from the credential provider. */
export class ClientCredentialsAuth implements IAuthStrategy {
  readonly id = 'clientCredentials';
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'saas' && env.authFlow === 'clientCredentials';
  }

  requiredCredentials(env: EnvironmentConfig) {
    const clientId = env.kind === 'saas' ? env.clientId : undefined;
    return [{ kind: 'clientSecret' as const, account: clientId, prompt: `Client secret for app ${clientId ?? '(no clientId set)'}` }];
  }

  async getAuthHeaders(env: EnvironmentConfig, credentials: ICredentialProvider): Promise<Record<string, string>> {
    if (env.kind !== 'saas' || !env.clientId) {
      throw new BcError('auth', `Environment "${env.name}" needs a clientId for client-credentials sign-in.`);
    }
    const cached = this.cache.get(env.id);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return { Authorization: `Bearer ${cached.token}` };
    }
    const ref = { environmentId: env.id, kind: 'clientSecret' as const, account: env.clientId };
    const cred = await credentials.get(ref);
    if (!cred) {
      throw new BcError('missingCredential', `No client secret for "${env.name}" in ${credentials.describeLocation(ref)}.`);
    }
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.clientId,
      client_secret: cred.secret,
      scope: `${BC_RESOURCE}/.default`,
    });
    let res: Response;
    try {
      res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.tenantId)}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (e) {
      throw new BcError('network', `Could not reach Microsoft Entra ID: ${(e as Error).message}`);
    }
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!res.ok || !json.access_token) {
      throw new BcError('auth', `Token request failed: ${json.error_description ?? res.statusText}`, res.status);
    }
    this.cache.set(env.id, { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 });
    return { Authorization: `Bearer ${json.access_token}` };
  }

  async signOut(env: EnvironmentConfig): Promise<void> {
    this.cache.delete(env.id);
  }
}

/** OnPrem NavUserPassword: basic auth, password from the credential provider. */
export class BasicAuth implements IAuthStrategy {
  readonly id = 'basic';

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'onprem' && env.authType === 'UserPassword';
  }

  requiredCredentials(env: EnvironmentConfig) {
    const user = env.kind === 'onprem' ? env.userName : undefined;
    return [{ kind: 'password' as const, account: user, prompt: `Password for ${user ?? '(no userName set)'}` }];
  }

  async getAuthHeaders(env: EnvironmentConfig, credentials: ICredentialProvider): Promise<Record<string, string>> {
    if (env.kind !== 'onprem' || !env.userName) {
      throw new BcError('auth', `Environment "${env.name}" needs a userName for UserPassword authentication.`);
    }
    const ref = { environmentId: env.id, kind: 'password' as const, account: env.userName };
    const cred = await credentials.get(ref);
    if (!cred) {
      throw new BcError('missingCredential', `No password for "${env.name}" in ${credentials.describeLocation(ref)}.`);
    }
    const token = Buffer.from(`${env.userName}:${cred.secret}`, 'utf8').toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  async signOut(): Promise<void> {
    // Stateless.
  }
}

/** Containers are reached through PowerShell as the signed-in Windows user: no credentials at all. */
export class NoAuth implements IAuthStrategy {
  readonly id = 'none';

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'container';
  }

  requiredCredentials() {
    return [];
  }

  async getAuthHeaders(): Promise<Record<string, string>> {
    return {};
  }

  async signOut(): Promise<void> {
    // Nothing to sign out of.
  }
}

/**
 * OnPrem Windows authentication with explicit credentials: NTLMv2 with DOMAIN\user and a stored password.
 * Single sign-on as the logged-on user would need SSPI through a native module and is not included.
 */
export class WindowsNtlmAuth implements IAuthStrategy {
  readonly id = 'windowsNtlm';
  private readonly transports = new Map<string, Transport>();

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'onprem' && env.authType === 'Windows';
  }

  requiredCredentials(env: EnvironmentConfig) {
    const user = env.kind === 'onprem' ? env.userName : undefined;
    return [{ kind: 'password' as const, account: user, prompt: `Windows password for ${user ?? '(no userName set)'}` }];
  }

  async getAuthHeaders(): Promise<Record<string, string>> {
    // The transport adds the Authorization header during the handshake.
    return {};
  }

  createTransport(env: EnvironmentConfig, credentials: ICredentialProvider): Transport {
    let t = this.transports.get(env.id);
    if (!t) {
      t = createNtlmTransport(async () => {
        if (env.kind !== 'onprem' || !env.userName) {
          throw new BcError('auth', `Environment "${env.name}" needs a userName (DOMAIN\\user) for Windows authentication.`);
        }
        const ref = { environmentId: env.id, kind: 'password' as const, account: env.userName };
        const cred = await credentials.get(ref);
        if (!cred) {
          throw new BcError('missingCredential', `No Windows password for "${env.name}" in ${credentials.describeLocation(ref)}.`);
        }
        return { userName: env.userName, password: cred.secret };
      });
      this.transports.set(env.id, t);
    }
    return t;
  }

  async signOut(env: EnvironmentConfig): Promise<void> {
    // Drops the kept-alive connection pool; the next request starts a new handshake.
    this.transports.delete(env.id);
  }
}
