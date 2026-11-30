import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CS2_CFG_RELATIVE,
  CS2_EXECUTABLE_RELATIVE,
  gsiCfgFileName,
  installGsiConfig,
  renderHudGsiCfg,
} from './onboarding.js';
import { startHudService } from './server.js';
import { DEFAULT_HUD_SETTINGS } from './model.js';
import { parseHudSettings } from './settings.js';

const SELF = '76561198000000001';
const data = {
  auth: { token: 'test-only' },
  provider: { appid: 730, steamid: SELF },
  map: {
    name: 'de_mirage',
    phase: 'live',
    mode: 'competitive',
    round: 8,
    team_ct: { score: 4, consecutive_round_losses: 1 },
    team_t: { score: 3, consecutive_round_losses: 1 },
  },
  round: { phase: 'freezetime' },
  player: {
    steamid: SELF,
    activity: 'playing',
    team: 'CT',
    state: { money: 3450, armor: 0, helmet: false, defusekit: false },
    weapons: {},
  },
};
const services: Awaited<ReturnType<typeof startHudService>>[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.close()));
});
async function service() {
  const out = await startHudService({
    token: 'test-only',
    gsiPort: 0,
    webPort: 0,
  });
  services.push(out);
  return out;
}

describe('HUD real HTTP pipeline', () => {
  it('authenticates GSI and streams derived cards, not the raw token or identity', async () => {
    const s = await service();
    const base = `http://127.0.0.1:${s.webPort}`;
    const rejected = await fetch(`http://127.0.0.1:${s.gsiPort}`, {
      method: 'POST',
      body: JSON.stringify({ ...data, auth: { token: 'wrong' } }),
    });
    expect(rejected.status).toBe(401);
    expect(s.snapshot().visible).toBe(false);
    const accepted = await fetch(`http://127.0.0.1:${s.gsiPort}`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
    expect(accepted.status).toBe(204);
    const response = await fetch(base + '/snapshot');
    const text = await response.text();
    expect(text).not.toContain('test-only');
    expect(text).not.toContain(SELF);
    const snap = JSON.parse(text) as { version: number; money: number; options: unknown[] };
    expect(snap.version).toBe(2);
    expect(snap.money).toBe(3450);
    expect(snap.options).toHaveLength(3);
    const controller = new AbortController();
    const events = await fetch(base + '/events', { signal: controller.signal });
    const reader = events.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('data:');
    controller.abort();
    const live = await fetch(`http://127.0.0.1:${s.gsiPort}`, {
      method: 'POST',
      body: JSON.stringify({ ...data, round: { phase: 'live' } }),
    });
    expect(live.status).toBe(204);
    expect(s.snapshot()).toMatchObject({
      visible: true,
      displayPhase: 'post-freezetime',
      options: snap.options,
    });
  });
  it('allows same-origin settings and rejects external origins and malformed values', async () => {
    const s = await service();
    const base = `http://127.0.0.1:${s.webPort}`;
    const send = (origin: string, body: unknown) =>
      fetch(base + '/settings', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await send('https://example.com', DEFAULT_HUD_SETTINGS)).status).toBe(403);
    expect((await send(base, { ...DEFAULT_HUD_SETTINGS, scale: 100 })).status).toBe(400);
    expect((await send(base, { ...DEFAULT_HUD_SETTINGS, scale: 1.25 })).status).toBe(200);
    expect(s.snapshot().settings.scale).toBe(1.25);
  });
  it('rejects DNS-rebinding hostnames and unbounded settings input', async () => {
    const s = await service();
    const code = await new Promise<number>((resolve) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: s.webPort,
          path: '/snapshot',
          headers: { Host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.end();
    });
    expect(code).toBe(403);
    const base = `http://127.0.0.1:${s.webPort}`;
    const huge = await fetch(base + '/settings', {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: ' '.repeat(4096),
    });
    expect(huge.status).toBe(413);
  });
  it('rejects missing/extra/nonfinite settings rather than coercing them', () => {
    expect(parseHudSettings(DEFAULT_HUD_SETTINGS)).toEqual(DEFAULT_HUD_SETTINGS);
    for (const x of [
      {},
      { ...DEFAULT_HUD_SETTINGS, scale: Infinity },
      { ...DEFAULT_HUD_SETTINGS, scale: '1' },
      { ...DEFAULT_HUD_SETTINGS, mode: 'FORCE' },
      { ...DEFAULT_HUD_SETTINGS, position: 'center' },
    ])
      expect(parseHudSettings(x)).toBeNull();
  });
  it('exposes GSI status, install, and restore APIs without leaking the token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-gsi-'));
    try {
      const cs2Root = join(root, 'CS2');
      await mkdir(join(cs2Root, CS2_CFG_RELATIVE), { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub', 'utf8');

      const s = await startHudService({
        token: 'secret-gsi-token',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir: join(root, 'backups'),
          preferredInstallPath: cs2Root,
          discoverOptions: { env: {}, registry: async () => undefined },
        },
      });
      services.push(s);
      const base = `http://127.0.0.1:${s.webPort}`;

      const statusRes = await fetch(base + '/gsi/status');
      expect(statusRes.status).toBe(200);
      const statusText = await statusRes.text();
      expect(statusText).not.toContain('secret-gsi-token');
      const status = JSON.parse(statusText) as {
        discoveryStatus: string;
        cfgStatus: string;
        canInstall: boolean;
        canRestore: boolean;
      };
      expect(status.discoveryStatus).toBe('FOUND');
      expect(status.cfgStatus).toBe('NEEDS_INSTALL');
      expect(status.canInstall).toBe(true);
      expect(status.canRestore).toBe(false);

      // Cross-origin POST must be rejected
      const badOrigin = await fetch(base + '/gsi/install', {
        method: 'POST',
        headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(badOrigin.status).toBe(403);

      // Install
      const installRes = await fetch(base + '/gsi/install', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(installRes.status).toBe(200);
      const installedText = await installRes.text();
      expect(installedText).not.toContain('secret-gsi-token');
      const installed = JSON.parse(installedText) as {
        changed: boolean;
        status: { cfgStatus: string; canInstall: boolean; canRestore: boolean };
      };
      expect(installed.changed).toBe(true);
      expect(installed.status.cfgStatus).toBe('READY');
      expect(installed.status.canInstall).toBe(false);
      expect(installed.status.canRestore).toBe(true);

      // Restore
      const restoreRes = await fetch(base + '/gsi/restore', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(restoreRes.status).toBe(200);
      const restored = (await restoreRes.json()) as {
        restore: { status: string; mode: string };
        status: { cfgStatus: string; canRestore: boolean };
      };
      expect(restored.restore.status).toBe('RESTORED');
      expect(restored.restore.mode).toBe('REMOVED');
      expect(restored.status.cfgStatus).toBe('NEEDS_INSTALL');
      expect(restored.status.canRestore).toBe(false);
      // Explicit invalid installPath must return 404 instead of falling back to existing Steam install
      const badPathRes = await fetch(base + '/gsi/install', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ installPath: join(root, 'DoesNotExist') }),
      });
      expect(badPathRes.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('auto-rediscovers and refreshes a stale saved CS2 path instead of failing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-stale-'));
    try {
      const steam = join(root, 'Steam');
      const cs2Root = join(steam, 'steamapps', 'common', 'Counter-Strike Global Offensive');
      await mkdir(join(cs2Root, CS2_CFG_RELATIVE), { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub', 'utf8');

      const saved: string[] = [];
      const s = await startHudService({
        token: 'tok-stale',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir: join(root, 'backups'),
          preferredInstallPath: join(root, 'MovedAway'),
          savePreferredInstallPath: async (installPath) => {
            saved.push(installPath);
            throw new Error('disk unavailable');
          },
          discoverOptions: { env: {}, registry: async () => undefined, extraSteamRoots: [steam] },
        },
      });
      services.push(s);
      const base = `http://127.0.0.1:${s.webPort}`;
      const readStatus = async () =>
        (await fetch(base + '/gsi/status').then((res) => {
          expect(res.status).toBe(200);
          return res.json();
        })) as {
          discoveryStatus: string;
          installPath: string | null;
          installSource: string | null;
        };

      const status = await readStatus();
      expect(status.discoveryStatus).toBe('FOUND');
      expect(status.installPath).toBe(cs2Root);
      expect(status.installSource).toBe('STEAM_FALLBACK');
      expect(saved).toEqual([cs2Root]);

      // Now that the refreshed path is valid it is preferred and must not be saved again.
      const again = await readStatus();
      expect(again.installSource).toBe('PREFERRED');
      expect(saved).toEqual([cs2Root]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rebuilds a corrupted manifest on READY status without rewriting it on later polls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-rebuild-'));
    try {
      const cs2Root = join(root, 'CS2');
      const cfgDirectory = join(cs2Root, CS2_CFG_RELATIVE);
      const backupDir = join(root, 'backups');
      await mkdir(cfgDirectory, { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub');
      const s = await startHudService({
        token: 'tok',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir,
          preferredInstallPath: cs2Root,
          discoverOptions: { env: {}, registry: async () => undefined },
        },
      });
      services.push(s);
      const cfgPath = join(cfgDirectory, gsiCfgFileName());
      await writeFile(cfgPath, '"Original" {}');
      const installed = await installGsiConfig({
        cfgDirectory,
        token: 'tok',
        port: s.gsiPort,
        backupDir,
      });
      const cfgBefore = await readFile(cfgPath, 'utf8');
      const manifestPath = join(
        backupDir,
        (await readdir(backupDir)).find((name) => name.endsWith('.json'))!,
      );
      await writeFile(manifestPath, '{broken');
      const base = `http://127.0.0.1:${s.webPort}`;
      const response = await fetch(base + '/gsi/status');
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ cfgStatus: 'READY', canRestore: true });
      expect(await readFile(cfgPath, 'utf8')).toBe(cfgBefore);
      expect(await readFile(installed.backupPath!, 'utf8')).toBe('"Original" {}');
      expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({
        hadPreviousFile: true,
      });
      const sentinel = new Date('2000-01-01T00:00:00Z');
      await utimes(manifestPath, sentinel, sentinel);
      const again = await fetch(base + '/gsi/status');
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ cfgStatus: 'READY', canRestore: true });
      expect((await stat(manifestPath)).mtimeMs).toBe(sentinel.getTime());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes status repair with concurrent status requests and an ongoing install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-serial-'));
    let releaseSave!: () => void;
    let saveStarted!: () => void;
    const saving = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    try {
      const cs2Root = join(root, 'CS2');
      const cfgDirectory = join(cs2Root, CS2_CFG_RELATIVE);
      const backupDir = join(root, 'backups');
      await mkdir(cfgDirectory, { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub');
      const s = await startHudService({
        token: 'tok',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir,
          preferredInstallPath: cs2Root,
          savePreferredInstallPath: async () => {
            saveStarted();
            await blocked;
          },
          discoverOptions: { env: {}, registry: async () => undefined },
        },
      });
      services.push(s);
      await installGsiConfig({ cfgDirectory, token: 'tok', port: s.gsiPort, backupDir });
      const manifestPath = join(
        backupDir,
        (await readdir(backupDir)).find((name) => name.endsWith('.json'))!,
      );
      await writeFile(manifestPath, '{broken');
      const base = `http://127.0.0.1:${s.webPort}`;
      const post = fetch(base + '/gsi/install', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ installPath: cs2Root }),
      });
      await saving;
      await writeFile(manifestPath, '{broken');
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => fetch(base + '/gsi/status')),
      );
      expect(responses.every((response) => response.status === 200)).toBe(true);
      expect(await readFile(manifestPath, 'utf8')).toBe('{broken');
      releaseSave();
      expect((await post).status).toBe(200);
      await writeFile(manifestPath, '{broken');
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, () => fetch(base + '/gsi/status')),
      );
      expect(concurrent.every((response) => response.status === 200)).toBe(true);
      expect(await (await fetch(base + '/gsi/status')).json()).toMatchObject({
        cfgStatus: 'READY',
        canRestore: true,
      });
      expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toMatchObject({
        hadPreviousFile: false,
      });
      expect((await readdir(backupDir)).some((name) => name.endsWith('.tmp'))).toBe(false);
    } finally {
      releaseSave();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not register the restored user cfg as a product config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-restore-ready-'));
    try {
      const cs2Root = join(root, 'CS2');
      const cfgDirectory = join(cs2Root, CS2_CFG_RELATIVE);
      const backupDir = join(root, 'backups');
      await mkdir(cfgDirectory, { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub');
      const s = await startHudService({
        token: 'tok',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir,
          preferredInstallPath: cs2Root,
          discoverOptions: { env: {}, registry: async () => undefined },
        },
      });
      services.push(s);
      const cfgPath = join(cfgDirectory, gsiCfgFileName());
      await writeFile(cfgPath, '"Original" {}');
      const installed = await installGsiConfig({
        cfgDirectory,
        token: 'tok',
        port: s.gsiPort,
        backupDir,
      });
      const original = '"Original" {}';
      expect(installed.backupPath).toBeDefined();
      const base = `http://127.0.0.1:${s.webPort}`;
      const response = await fetch(base + '/gsi/restore', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        restore: { status: 'RESTORED', mode: 'FROM_BACKUP' },
        status: { cfgStatus: 'NEEDS_INSTALL', canRestore: false },
      });
      expect(await readFile(cfgPath, 'utf8')).toBe(original);
      expect(await (await fetch(base + '/gsi/status')).json()).toMatchObject({
        cfgStatus: 'NEEDS_INSTALL',
        canRestore: false,
      });
      expect((await readdir(backupDir)).filter((name) => name.endsWith('.json'))).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs and restores a manually selected path when saving the preference fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'roundsense-hud-manual-'));
    try {
      const cs2Root = join(root, 'CS2');
      const cfgDirectory = join(cs2Root, CS2_CFG_RELATIVE);
      await mkdir(cfgDirectory, { recursive: true });
      await mkdir(join(cs2Root, 'game', 'bin', 'win64'), { recursive: true });
      await writeFile(join(cs2Root, CS2_EXECUTABLE_RELATIVE), 'stub');
      const s = await startHudService({
        token: 'tok',
        gsiPort: 0,
        webPort: 0,
        onboarding: {
          backupDir: join(root, 'backups'),
          savePreferredInstallPath: async () => {
            throw new Error('disk unavailable');
          },
          discoverOptions: { env: {}, registry: async () => undefined },
        },
      });
      services.push(s);
      const base = `http://127.0.0.1:${s.webPort}`;
      const post = (path: string) =>
        fetch(base + path, {
          method: 'POST',
          headers: { Origin: base, 'Content-Type': 'application/json' },
          body: JSON.stringify({ installPath: cs2Root }),
        });
      const install = await post('/gsi/install');
      expect(install.status).toBe(200);
      expect(await install.json()).toMatchObject({ changed: true, status: { cfgStatus: 'READY' } });
      expect(await readFile(join(cfgDirectory, gsiCfgFileName()), 'utf8')).toBe(
        renderHudGsiCfg({ token: 'tok', port: s.gsiPort }),
      );
      const restore = await post('/gsi/restore');
      expect(restore.status).toBe(200);
      expect(await restore.json()).toMatchObject({
        restore: { status: 'RESTORED', mode: 'REMOVED' },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves CS2 SVG icons safely and rejects path traversal', async () => {
    const s = await startHudService({ token: 'tok-assets', gsiPort: 0, webPort: 0 });
    services.push(s);
    const base = `http://127.0.0.1:${s.webPort}`;

    const okRes = await fetch(base + '/assets/cs2/ak47.svg');
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toContain('image/svg+xml');
    expect(await okRes.text()).toContain('<svg');

    const missingRes = await fetch(base + '/assets/cs2/nonexistent.svg');
    expect(missingRes.status).toBe(404);

    const traversalRes = await fetch(base + '/assets/cs2/../../package.json');
    expect(traversalRes.status).toBe(404);
  });

  it('serves live Policy V3 offline previews that react to awpPriority without mutating live state', async () => {
    const s = await startHudService({ token: 'tok-preview', gsiPort: 0, webPort: 0 });
    services.push(s);
    const base = `http://127.0.0.1:${s.webPort}`;

    const ctMid = (await fetch(base + '/preview?scenario=ct-mid').then((r) => r.json())) as {
      options: Array<{
        mode: string;
        isDefault: boolean;
        maxSpendNow: number | null;
        spend: number;
        lossNextMoney: number | null;
      }>;
    };
    const light = ctMid.options.find((o) => o.mode === 'LIGHT');
    expect(light).toMatchObject({
      mode: 'LIGHT',
      isDefault: false,
      maxSpendNow: 1300,
      spend: 1150,
      lossNextMoney: 4200,
    });

    const tRichAwp = (await fetch(base + '/preview?scenario=t-rich&awpPriority=PREFER').then((r) =>
      r.json(),
    )) as { options: Array<{ mode: string; isDefault: boolean }> };
    expect(tRichAwp.options[0]).toMatchObject({ mode: 'AWP_PATH', isDefault: true });

    const saveAwp = (await fetch(
      base + '/preview?scenario=ct-save-awp&awpPriority=SAVE_FOR_AWP',
    ).then((r) => r.json())) as { options: Array<{ mode: string }> };
    expect(saveAwp.options.some((o) => o.mode === 'PRESERVE')).toBe(true);

    const bad = await fetch(base + '/preview?scenario=nonexistent');
    expect(bad.status).toBe(404);
  });

  it('exposes /health and streams real-time GSI rejection health over SSE', async () => {
    const s = await startHudService({ token: 'tok-health', gsiPort: 0, webPort: 0 });
    services.push(s);
    const webBase = `http://127.0.0.1:${s.webPort}`;
    const gsiBase = `http://127.0.0.1:${s.gsiPort}`;

    const healthRes = await fetch(webBase + '/health');
    expect(healthRes.status).toBe(200);
    expect(Number(healthRes.headers.get('content-length'))).toBeGreaterThan(0);
    const health = (await healthRes.json()) as { ok: boolean; product: string };
    expect(health).toEqual({ ok: true, product: 'roundsense' });

    const controller = new AbortController();
    const sse = await fetch(webBase + '/events', { signal: controller.signal });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();

    // Send a GSI packet with an invalid token
    const rejectRes = await fetch(gsiBase + '/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auth: { token: 'wrong-token' } }),
    });
    expect(rejectRes.status).toBe(401);

    let buffer = '';
    let seenRejected = false;
    for (let i = 0; i < 10 && !seenRejected; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"gsiHealth"') && buffer.includes('"rejected":1')) {
        seenRejected = true;
      }
    }
    controller.abort();
    expect(seenRejected).toBe(true);
  });

  it('degrades single-field type errors with 204 while rejecting malformed JSON or non-object roots with 400', async () => {
    const s = await startHudService({ token: 'tok-contract', gsiPort: 0, webPort: 0 });
    services.push(s);
    const gsiBase = `http://127.0.0.1:${s.gsiPort}`;

    const degradedRes = await fetch(gsiBase + '/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        auth: { token: 'tok-contract' },
        provider: { appid: 730, steamid: '76561198000000001' },
        map: {
          name: 'de_mirage',
          mode: 'competitive',
          phase: 'live',
          round: 8,
          team_ct: { score: 4, consecutive_round_losses: 1 },
          team_t: { score: 3, consecutive_round_losses: 1 },
        },
        round: { phase: 'freezetime' },
        player: {
          steamid: '76561198000000001',
          activity: 'playing',
          team: 'CT',
          state: { money: 3450, armor: 0, helmet: false, defusekit: 'corrupted' },
          weapons: {},
        },
      }),
    });
    expect(degradedRes.status).toBe(204);
    expect(s.snapshot().unresolved.length).toBeGreaterThan(0);

    const badJsonRes = await fetch(gsiBase + '/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(badJsonRes.status).toBe(400);

    const nonObjectRes = await fetch(gsiBase + '/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    });
    expect(nonObjectRes.status).toBe(400);
  });
});
