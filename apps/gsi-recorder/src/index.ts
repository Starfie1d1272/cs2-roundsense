import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PLAYER_COMPONENTS, renderGsiCfg } from '@cs2-toolkit/gsi';
import { createGsiReceiver, generateGsiToken } from '@cs2-toolkit/gsi/node';
import { NdjsonWriter } from './ndjson.js';

interface CliArgs {
  port: number;
  host: string;
  token?: string;
  out?: string;
  bufferMs?: number;
  throttleMs?: number;
  printCfg: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { port: 3000, host: '127.0.0.1', printCfg: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--host') args.host = argv[++i];
    else if (a === '--token') args.token = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--buffer') args.bufferMs = Math.round(Number(argv[++i]) * 1000);
    else if (a === '--throttle') args.throttleMs = Math.round(Number(argv[++i]) * 1000);
    else if (a === '--cfg') args.printCfg = true;
    else if (a === '--help') {
      console.log(`RoundSense GSI recorder

Usage: tsx src/index.ts [options]

  --port <n>        listen port (default 3000)
  --host <ip>       bind host (default 127.0.0.1 — keep it loopback)
  --token <t>       auth token; if omitted a random one is generated
  --out <path>      NDJSON output file (default recordings/gsi-<ts>.ndjson)
  --buffer <s>      GSI buffer seconds for the printed cfg (default 0.1)
  --throttle <s>    GSI throttle seconds for the printed cfg (default 0.5)
  --cfg             print the gamestate_integration cfg and exit`);
      process.exit(0);
    }
  }
  return args;
}

function renderRecorderCfg(options: {
  host: string;
  port: number;
  bufferMs?: number;
  throttleMs?: number;
  token: string;
}): string {
  return renderGsiCfg({
    name: 'RoundSense v.0.1',
    uri: `http://${options.host}:${options.port}/`,
    timeout: 1.1,
    buffer: (options.bufferMs ?? 100) / 1000,
    throttle: (options.throttleMs ?? 500) / 1000,
    heartbeat: 60.0,
    token: options.token,
    components: PLAYER_COMPONENTS,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.printCfg) {
    const token = args.token ?? generateGsiToken();
    const cfg = renderRecorderCfg({
      host: args.host,
      port: args.port,
      bufferMs: args.bufferMs,
      throttleMs: args.throttleMs,
      token,
    });
    console.log(cfg);
    console.log(
      `# Save as gamestate_integration_roundsense.cfg in the CS2 csgo/cfg directory (Windows).`,
    );
    console.log(`# No UTF-8 BOM allowed.`);
    return;
  }

  const token = args.token ?? generateGsiToken();
  const outPath =
    args.out ?? join('recordings', `gsi-${new Date().toISOString().replace(/[:.]/g, '-')}.ndjson`);
  mkdirSync(dirname(outPath), { recursive: true });

  const gsi = {
    bufferMs: args.bufferMs ?? 100,
    throttleMs: args.throttleMs ?? 500,
    tokenConfigured: true,
  };
  let expectedSeq = 0;
  let droppedFrames = false;
  let recorderFailed = false;

  const writer = new NdjsonWriter(outPath, gsi, {
    onError: (err) => {
      recorderFailed = true;
      console.error('[writer]', err);
    },
  });

  const receiver = createGsiReceiver({
    host: args.host,
    port: args.port,
    auth: { token },
    onFrame: (frame) => {
      if (frame.seq !== expectedSeq) {
        droppedFrames = true;
        console.error(`[recv] sequence gap: expected seq=${expectedSeq}, got seq=${frame.seq}`);
      }
      expectedSeq = frame.seq + 1;
      const payload = frame.result.ok ? frame.result.payload : undefined;
      const seq = writer.write({
        seq: frame.seq,
        receivedAtWallClock: frame.receivedAt,
        receivedAtMonotonicNs: frame.receivedMonotonicNs.toString(),
        providerTimestamp: payload?.provider?.timestamp,
        build: payload?.provider
          ? {
              providerName: payload.provider.name,
              appid: payload.provider.appid,
              version: payload.provider.version,
            }
          : undefined,
        payload: frame.rawPayload,
      });
      console.log(`[recv] seq=${seq} → ${outPath}`);
    },
    onReject: (info) => console.warn(`[reject] ${info.statusCode} ${info.reason}`),
    onError: (err, source) => {
      recorderFailed = true;
      console.error(`[receiver:${source}]`, err);
    },
  });

  const addr = await receiver.listen();
  const cfg = renderRecorderCfg({
    host: addr.host,
    port: addr.port,
    bufferMs: args.bufferMs,
    throttleMs: args.throttleMs,
    token,
  });
  console.log(`RoundSense GSI recorder listening on http://${addr.host}:${addr.port}/`);
  console.log(`NDJSON → ${resolve(outPath)}`);
  console.log(`Token: ${token}`);
  console.log('── gamestate_integration_roundsense.cfg (Windows CS2) ──');
  console.log(cfg);
  console.log(
    '── (place the cfg above into <Steam>/steamapps/common/Counter-Strike 2/game/csgo/cfg/) ──',
  );

  const shutdown = async (signal: string) => {
    console.log(`\n[${signal}] shutting down…`);
    try {
      await receiver.close();
      await writer.close();
    } catch (err) {
      recorderFailed = true;
      console.error('[shutdown]', err);
    }
    const exitCode = recorderFailed || droppedFrames || writer.failure() !== null ? 1 : 0;
    process.exit(exitCode);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
