import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseManifestXml, readAppManifest } from '../src/resolvers/appPackage';

const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/navx/2015/manifest">
  <App Id="11111111-1111-1111-1111-111111111111" Name="Sales &amp; Ext" Publisher="Contoso" Version="2.1.0.0" />
  <Dependencies>
    <Dependency Id="22222222-2222-2222-2222-222222222222" Name="Library" Publisher="Contoso" MinVersion="1.5.0.0" />
    <Dependency AppId="33333333-3333-3333-3333-333333333333" Name="Old Style" Publisher="Fabrikam" Version="3.0.0.0" />
  </Dependencies>
  <Application MinVersion="24.0.0.0" />
</Package>`;

describe('app package manifest', () => {
  it('parses app identity and both dependency attribute styles', () => {
    const m = parseManifestXml(MANIFEST);
    assert.equal(m.name, 'Sales & Ext');
    assert.equal(m.version, '2.1.0.0');
    assert.deepEqual(m.dependencies, [
      { id: '22222222-2222-2222-2222-222222222222', name: 'Library', publisher: 'Contoso', minVersion: '1.5.0.0' },
      { id: '33333333-3333-3333-3333-333333333333', name: 'Old Style', publisher: 'Fabrikam', minVersion: '3.0.0.0' },
    ]);
  });

  it('reads the manifest from a NAVX header followed by a ZIP', async () => {
    const zip = new JSZip();
    zip.file('NavxManifest.xml', MANIFEST);
    zip.file('src/Codeunit.al', 'codeunit 50100 X {}');
    const body = await zip.generateAsync({ type: 'uint8array' });
    const header = new Uint8Array(40);
    header.set([0x4e, 0x41, 0x56, 0x58]); // "NAVX"
    const bytes = new Uint8Array(header.length + body.length);
    bytes.set(header);
    bytes.set(body, header.length);
    const m = await readAppManifest(bytes);
    assert.equal(m.id, '11111111-1111-1111-1111-111111111111');
    assert.equal(m.dependencies.length, 2);
  });

  it('rejects content that is not a package', async () => {
    await assert.rejects(readAppManifest(new Uint8Array([1, 2, 3, 4, 5])), /no ZIP content/);
  });
});
