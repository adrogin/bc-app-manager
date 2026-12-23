import { execFile } from 'child_process';

export interface ContainerInfo {
  name: string;
  running: boolean;
}

/** Docker's own rule for container names; also keeps a name from being read as an option. */
export const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** Business Central containers on this machine, running ones first. Rejects when Docker is not available. */
export function listBcContainers(): Promise<ContainerInfo[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      ['ps', '-a', '--filter', 'label=maintainer=Dynamics SMB', '--format', '{{.Names}}|{{.State}}'],
      { timeout: 15_000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(parseContainers(stdout))),
    );
  });
}

export function parseContainers(output: string): ContainerInfo[] {
  return output
    .split(/\r?\n/)
    .map(l => l.trim().split('|'))
    .filter(([name]) => !!name)
    .map(([name, state]) => ({ name, running: state === 'running' }))
    .sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
}
