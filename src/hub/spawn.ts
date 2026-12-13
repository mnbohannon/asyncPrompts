/**
 * Find the hub, or start it: a detached background process that outlives
 * the session that started it.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface EnsureHubOptions {
  /** How long to wait for a hub to answer. */
  timeoutMs?: number;
  /** Called with each hub process this call spawns. */
  onSpawn?: (child: ChildProcess) => void;
}

const POLL_MS = 100;
/** Waits between respawns after a lost lock: 100, 200, 400, then 800 ms. */
const RESPAWN_BACKOFF_MS = [100, 200, 400, 800] as const;
/** A spawned hub exited 0: another hub holds the lock. */
const LOST = 'lost the lock';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the hub inherits from the session that spawns it. Not NODE_OPTIONS
 * (the session's preloads), and not per-session settings: delivery, the
 * session name and browser opening travel in each session's hello. The hub
 * outlives this session and serves every other one, so the first spawner's
 * ASYNC_PROMPTS_PORT and ASYNC_PROMPTS_WEB_ROOT win until it exits.
 */
const HUB_ENV = new Set([
  // What opening a browser needs (ASYNC_PROMPTS_OPEN=1 sessions, Linux desktops).
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'BROWSER',
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'LANG',
  'ASYNC_PROMPTS_HOME',
  'ASYNC_PROMPTS_PORT',
  'ASYNC_PROMPTS_WEB_ROOT',
]);

/** Create the data dir, owner-only. Everything in it is private: the socket, the log, the cards. */
export function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
}

/**
 * Resolve to the hub's socket path once a hub answers on it, spawning one if
 * none does. Two callers racing may both spawn; the hub's lock lets only one
 * serve, and the other exits 0. A spawned hub that exits 0 while nothing
 * answers lost the lock to a hub that is going away (still saving after
 * closing its socket): spawn again until the deadline.
 */
export async function ensureHub(home: string, options: EnsureHubOptions = {}): Promise<string> {
  const sock = join(home, 'hub.sock');
  if (await answers(sock)) return sock;
  ensureHome(home);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const outcome = await startAndWait(home, sock, deadline, options.onSpawn);
    if (outcome === 'answered') return sock;
    if (outcome !== LOST || Date.now() >= deadline) {
      const why = outcome === LOST ? `did not answer within ${timeoutMs} ms` : outcome;
      throw new Error(`the asyncPrompts hub ${why} (see ${join(home, 'hub.log')})`);
    }
    // The hub holding the lock is still saving: back off, within the deadline.
    const backoff = RESPAWN_BACKOFF_MS[Math.min(attempt, RESPAWN_BACKOFF_MS.length - 1)] as number;
    await sleep(Math.max(0, Math.min(backoff, deadline - Date.now())));
    if (await answers(sock)) return sock;
  }
}

/**
 * Spawn one hub and poll until something answers ('answered'), it fails
 * (why), or it exits 0 or the deadline passes (LOST).
 */
async function startAndWait(
  home: string,
  sock: string,
  deadline: number,
  onSpawn: ((child: ChildProcess) => void) | undefined,
): Promise<string> {
  const child = spawnHub(home);
  onSpawn?.(child);
  let ended: string | undefined;
  child.once('exit', (code, signal) => {
    if (code === 0) ended = LOST;
    else ended = signal ? `was killed by ${signal}` : `exited with code ${code}`;
  });
  child.once('error', (err) => {
    ended = `could not be started: ${err.message}`;
  });
  for (;;) {
    if (await answers(sock)) return 'answered';
    if (ended) return ended;
    // ensureHub names the timeout; any outcome but 'answered' or LOST is an error there.
    if (Date.now() >= deadline) return LOST;
    await sleep(POLL_MS);
  }
}

/** Start `hub/main` detached, with its output appended to hub.log. */
function spawnHub(home: string): ChildProcess {
  const log = openSync(join(home, 'hub.log'), 'a', 0o600);
  try {
    // Inside a compiled OMP extension, process.execPath is OMP itself, not Node.
    const child = spawn(process.versions.bun ? 'node' : process.execPath, hubArgs(), {
      detached: true,
      stdio: ['ignore', log, log],
      // Not the session's folder: the hub outlives it.
      cwd: home,
      env: { ...hubEnv(process.env), ASYNC_PROMPTS_HOME: home },
    });
    child.unref();
    return child;
  } finally {
    closeSync(log);
  }
}

export function hubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => HUB_ENV.has(key) || key.startsWith('LC_') || key.startsWith('XDG_'),
    ),
  );
}

/** dist/server/hub/main.js when built; src/hub/main.ts through tsx in development and tests. */
function hubArgs(): string[] {
  const here = import.meta.url;
  if (here.endsWith('.ts')) {
    const tsx = pathToFileURL(createRequire(here).resolve('tsx')).href;
    return ['--import', tsx, fileURLToPath(new URL('./main.ts', here))];
  }
  return [fileURLToPath(new URL('./main.js', here))];
}

/** True if something accepts a connection on `sock`; false if nothing is there. */
export function answers(sock: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(sock);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(false);
      else reject(err);
    });
  });
}
