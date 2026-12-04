import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { releaseOwnerFileLock, tryAcquireOwnerFileLock } from '../utils/owner-file-lock';

const exec = promisify(execFile);
const IMAGE = 'klura-isolated-chrome:1';
const LABEL = 'io.klura.isolated-chrome';
const DEBUG_PORT = '9223/tcp';

interface ChromeContainer {
  Config: { Labels: Record<string, string> | null };
  State: { Running: boolean };
}

async function docker(args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await exec('docker', args, { timeout, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

async function findContainer(name: string): Promise<ChromeContainer | null> {
  const ids = await docker([
    'container',
    'ls',
    '--all',
    '--filter',
    `name=^/${name}$`,
    '--format',
    '{{.ID}}',
  ]);
  if (!ids) return null;
  const [container] = JSON.parse(await docker(['container', 'inspect', ids])) as ChromeContainer[];
  if (container?.Config.Labels?.[LABEL] !== name) {
    throw new Error(`Docker container name is already reserved: ${name}`);
  }
  return container;
}

/** Start one persistent headed Chrome per Klura home, shared by local runtime processes. */
export async function startIsolatedChrome(kluraHome: string): Promise<string> {
  let dockerHost: string;
  try {
    dockerHost = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  } catch (cause) {
    throw new Error(
      'Isolated Chrome requires the Docker CLI and a local engine for Linux containers.',
      { cause },
    );
  }
  if (!dockerHost.startsWith('unix://') && !dockerHost.startsWith('npipe://')) {
    throw new Error(
      'Isolated Chrome requires a local Docker context with a Unix socket or Windows named pipe.',
    );
  }
  let containerOS: string;
  try {
    containerOS = await docker(['info', '--format', '{{.OSType}}']);
  } catch (cause) {
    throw new Error(
      'Isolated Chrome could not reach the Docker engine. Start it and check `docker info`.',
      { cause },
    );
  }
  if (containerOS !== 'linux') {
    throw new Error(
      'Isolated Chrome needs Linux containers. Switch the Docker engine to Linux container mode.',
    );
  }

  const home = path.resolve(kluraHome);
  const id = createHash('sha256').update(home).digest('hex').slice(0, 20);
  const name = `klura-chrome-${id}`;
  const lockPath = path.join(home, 'isolated-chrome-start.lock');
  const deadline = Date.now() + 660_000;
  while (Date.now() < deadline) {
    const lock = tryAcquireOwnerFileLock(lockPath);
    if (lock) {
      try {
        return await startContainer(name);
      } finally {
        releaseOwnerFileLock(lock);
      }
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for another Klura process to start ${name}`);
}

async function startContainer(name: string): Promise<string> {
  const container = await findContainer(name);
  if (!container) {
    if (!(await docker(['image', 'ls', '--quiet', IMAGE]))) {
      await docker(
        ['build', '--quiet', '--tag', IMAGE, path.resolve(__dirname, '../../browser/isolated')],
        600_000,
      );
    }
    await docker([
      'container',
      'create',
      '--name',
      name,
      '--label',
      `${LABEL}=${name}`,
      '--init',
      '--publish',
      '127.0.0.1::9223',
      '--shm-size',
      '512m',
      '--tmpfs',
      '/tmp:mode=1777,size=512m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      IMAGE,
    ]);
  }

  if (!container?.State.Running) await docker(['container', 'start', name]);
  const address = await docker(['port', name, DEBUG_PORT]);
  if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) {
    throw new Error(`Isolated Chrome has no loopback DevTools port: ${name}`);
  }
  return `http://${address}`;
}
