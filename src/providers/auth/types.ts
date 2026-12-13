import { Transport } from '../../backends/transport';
import { EnvironmentConfig } from '../../domain/types';
import { ICredentialProvider } from '../credentials/types';

export const BC_RESOURCE = 'https://api.businesscentral.dynamics.com';

/** Turns an environment config plus its secrets into HTTP auth headers. Owns token caching. */
export interface IAuthStrategy {
  readonly id: string;
  canHandle(env: EnvironmentConfig): boolean;
  /** Secrets this strategy needs, so the UI can prompt for them. */
  requiredCredentials(env: EnvironmentConfig): { kind: 'password' | 'clientSecret'; account?: string; prompt: string }[];
  getAuthHeaders(env: EnvironmentConfig, credentials: ICredentialProvider): Promise<Record<string, string>>;
  /**
   * For challenge-response schemes (NTLM) that cannot be a fixed header: a transport that runs
   * the handshake itself. Strategies that only add headers leave this out and get plain fetch.
   */
  createTransport?(env: EnvironmentConfig, credentials: ICredentialProvider): Transport;
  signOut(env: EnvironmentConfig): Promise<void>;
}
