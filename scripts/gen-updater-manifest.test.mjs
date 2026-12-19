import { describe, expect, it } from 'vitest';
import { buildUpdaterManifests } from './gen-updater-manifest.mjs';

describe('buildUpdaterManifests', () => {
  it('builds paired R2 and GitHub manifests sharing the exact signature', () => {
    const sig = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkKAAAA';
    const { tag, r2Manifest, githubManifest } = buildUpdaterManifests({
      version: 'v0.1.4',
      assetName: 'RoundSense_0.1.4_x64-setup.exe',
      signature: `${sig}\n`,
      pubDate: '2026-12-19T00:00:00Z',
      notes: 'Release notes',
    });

    expect(tag).toBe('v0.1.4');
    expect(r2Manifest.version).toBe('0.1.4');
    expect(githubManifest.version).toBe('0.1.4');
    expect(r2Manifest.platforms['windows-x86_64']).toEqual({
      signature: sig,
      url: 'https://dakupdate.starfie1d.top/releases/roundsense/v0.1.4/RoundSense_0.1.4_x64-setup.exe',
    });
    expect(githubManifest.platforms['windows-x86_64']).toEqual({
      signature: sig,
      url: 'https://github.com/Starfie1d1272/cs2-roundsense/releases/download/v0.1.4/RoundSense_0.1.4_x64-setup.exe',
    });
    // GitHub fallback must never point back to R2.
    expect(githubManifest.platforms['windows-x86_64'].url).not.toContain('dakupdate.starfie1d.top');
  });

  it('rejects prerelease versions, path traversal asset names, and empty signatures', () => {
    expect(() =>
      buildUpdaterManifests({
        version: '0.1.4-rc.1',
        assetName: 'RoundSense_0.1.4-rc.1_x64-setup.exe',
        signature: 'sig',
      }),
    ).toThrow(/Invalid stable SemVer/);
    expect(() =>
      buildUpdaterManifests({
        version: '0.1.4',
        assetName: '../RoundSense.exe',
        signature: 'sig',
      }),
    ).toThrow(/Invalid installer asset filename/);
    expect(() =>
      buildUpdaterManifests({
        version: '0.1.4',
        assetName: 'RoundSense_0.1.4_x64-setup.exe',
        signature: '   ',
      }),
    ).toThrow(/signature/);
  });
});
