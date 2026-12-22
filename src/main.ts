import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { APP_TITLE, APP_VERSION, DEFAULT_PORT, MAX_PORT_SCAN } from './core/settings';
import { createGatewayServer, type GatewayHandle } from './http/gateway';

function parseCliArgs(argv: string[]): { port?: number; openBrowser: boolean } {
  let port: number | undefined;
  let openBrowser = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
        port = parsed;
      }
      i++;
    }
  }
  return { port, openBrowser };
}

async function probeExistingInstance(port: number): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    const res = await fetch(`http://127.0.0.1:${port}/v1/sys/ping`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = (await res.json()) as { app?: string };
    return data.app === 'prism-audit';
  } catch {
    return false;
  }
}

function launchBrowser(url: string): void {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    execFile(comspec, ['/d', '/s', '/c', 'start', '', url], { windowsHide: true }, () => {
      // Ignore browser launch errors in headless environments
    });
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

async function bootstrap(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const requestedPort = args.port ?? DEFAULT_PORT;

  // Reuse an already-running PrismAudit instance on the default port
  if (!args.port && (await probeExistingInstance(DEFAULT_PORT))) {
    const url = `http://127.0.0.1:${DEFAULT_PORT}`;
    console.log(`[PrismAudit] 检测到已有运行实例，复用 ${url}`);
    if (args.openBrowser) launchBrowser(url);
    return;
  }

  const sessionToken = crypto.randomBytes(24).toString('hex');
  const devWebRoot = path.resolve(__dirname, '..', 'web');
  let handle: GatewayHandle | null = null;

  const maxTries = args.port ? 1 : MAX_PORT_SCAN;
  for (let offset = 0; offset < maxTries; offset++) {
    const candidatePort = requestedPort + offset;
    try {
      handle = await createGatewayServer({
        host: '127.0.0.1',
        port: candidatePort,
        sessionToken,
        webRoot: devWebRoot,
        onShutdownRequest: () => {
          void handle?.close().finally(() => process.exit(0));
        },
      });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EADDRINUSE' || offset === maxTries - 1) {
        throw err;
      }
    }
  }

  if (!handle) {
    throw new Error('未能绑定本地监听端口');
  }

  const url = `http://127.0.0.1:${handle.port}`;
  console.log(`\n  ${APP_TITLE} v${APP_VERSION}`);
  console.log(`  本地审计控制台: ${url}`);
  console.log('  安全模式: 仅监听 127.0.0.1 · 会话令牌隔离 · 密钥零落盘\n');

  if (args.openBrowser) {
    launchBrowser(url);
  }

  const graceful = () => {
    void handle?.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', graceful);
  process.on('SIGTERM', graceful);
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('[PrismAudit] 启动失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

export { createGatewayServer };
