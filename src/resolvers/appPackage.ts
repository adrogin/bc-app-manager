// Reads the manifest of a .app file or symbol package. No `vscode` imports.
import JSZip from 'jszip';
import { AppDependencyRef, AppInfo } from '../domain/types';

export interface AppManifest {
  id: string;
  name: string;
  publisher: string;
  version: string;
  dependencies: AppDependencyRef[];
}

/**
 * A .app file is a NAVX header followed by a ZIP archive containing NavxManifest.xml.
 * Symbol packages downloaded from the dev endpoint use the same layout.
 */
export async function readAppManifest(bytes: Uint8Array): Promise<AppManifest> {
  const zipStart = findZipStart(bytes);
  if (zipStart < 0) {
    throw new Error('Not a Business Central app package: no ZIP content found.');
  }
  const zip = await JSZip.loadAsync(bytes.subarray(zipStart));
  const entry = Object.values(zip.files).find(f => !f.dir && /(^|\/)NavxManifest\.xml$/i.test(f.name));
  if (!entry) {
    throw new Error('App package has no NavxManifest.xml.');
  }
  return parseManifestXml(await entry.async('string'));
}

export function parseManifestXml(xml: string): AppManifest {
  const appTag = /<App\s([^>]*?)\/?>/i.exec(xml);
  if (!appTag) {
    throw new Error('NavxManifest.xml has no <App> element.');
  }
  const app = attributes(appTag[1]);
  const dependencies: AppDependencyRef[] = [];
  const depsBlock = /<Dependencies\b[^>]*>([\s\S]*?)<\/Dependencies>/i.exec(xml);
  if (depsBlock) {
    const re = /<Dependency\s([^>]*?)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(depsBlock[1])) !== null) {
      const a = attributes(m[1]);
      const id = a['Id'] ?? a['AppId'];
      if (!id) {
        continue;
      }
      dependencies.push({
        id,
        name: a['Name'] ?? id,
        publisher: a['Publisher'] ?? '',
        minVersion: a['MinVersion'] ?? a['Version'] ?? '0.0.0.0',
      });
    }
  }
  return {
    id: app['Id'] ?? '',
    name: app['Name'] ?? '',
    publisher: app['Publisher'] ?? '',
    version: app['Version'] ?? '0.0.0.0',
    dependencies,
  };
}

export function manifestToAppInfo(m: AppManifest): AppInfo {
  return {
    id: m.id,
    name: m.name,
    publisher: m.publisher,
    version: m.version,
    state: 'publishedOnly',
    scope: 'tenant',
    isMicrosoft: m.publisher.toLowerCase() === 'microsoft',
    dependencies: m.dependencies,
    dependencySource: 'appFile',
  };
}

function findZipStart(bytes: Uint8Array): number {
  // Local file header signature "PK\x03\x04"; the NAVX header is short, so search the first 4 KB.
  const limit = Math.min(bytes.length - 4, 4096);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) {
      return i;
    }
  }
  return -1;
}

function attributes(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    out[m[1]] = decode(m[2]);
  }
  return out;
}

function decode(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
