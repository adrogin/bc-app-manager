/** Compares BC four-part versions ("24.0.16410.0"). Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 4; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) {
      return d < 0 ? -1 : 1;
    }
  }
  return 0;
}

export function satisfies(version: string, minVersion: string): boolean {
  return compareVersions(version, minVersion) >= 0;
}

function parse(v: string): number[] {
  return (v || '0')
    .trim()
    .split('.')
    .map(p => {
      const n = Number.parseInt(p, 10);
      return Number.isFinite(n) ? n : 0;
    });
}
