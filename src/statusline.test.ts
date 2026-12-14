import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { usageFrom, usageLine } from './statusline.js';

const SCRIPT = fileURLToPath(new URL('./statusline.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));

// The shape Claude Code passes (code.claude.com/docs/en/statusline), trimmed.
const STATUS = {
  session_id: 's1',
  cwd: '/work/shop',
  workspace: { current_dir: '/work/shop' },
  model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  cost: { total_cost_usd: 4.82, total_duration_ms: 1000 },
  context_window: { used_percentage: 74.4, context_window_size: 200000 },
  rate_limits: {
    five_hour: { used_percentage: 82, resets_at: 1_800_000_000 },
    seven_day: { used_percentage: 31, resets_at: 1_800_300_000 },
  },
};

describe('usageFrom', () => {
  it('takes the model, cost and the plan windows (resets in ms)', () => {
    expect(usageFrom(STATUS)).toEqual({
      model: 'Opus 5.5',
      costUsd: 4.82,
      fiveHour: { usedPct: 82, resetsAt: 1_800_000_000_000 },
      sevenDay: { usedPct: 31, resetsAt: 1_800_300_000_000 },
    });
  });

  it('falls back to the model id, and keeps the gateway spend limit', () => {
    expect(
      usageFrom({
        model: { id: 'claude-sonnet-5-5' },
        rate_limits: {
          spend_limit: {
            used_percentage: 28,
            resets_at: 1_800_000_000,
            used_usd: 11.2,
            limit_usd: 40,
            period: 'weekly',
          },
        },
      }),
    ).toEqual({
      model: 'claude-sonnet-5-5',
      spend: {
        usedPct: 28,
        resetsAt: 1_800_000_000_000,
        usedUsd: 11.2,
        limitUsd: 40,
        period: 'weekly',
      },
    });
  });

  it('drops what is missing or the wrong type', () => {
    expect(usageFrom({})).toEqual({});
    expect(usageFrom(null)).toEqual({});
    expect(
      usageFrom({
        cost: { total_cost_usd: '4' },
        context_window: { used_percentage: 'x' },
        rate_limits: { five_hour: { used_percentage: 5 } }, // no resets_at
      }),
    ).toEqual({});
  });
});

describe('usageLine', () => {
  it('names the Claude pid and cwd, for the hub to match like the hooks', () => {
    const line = usageLine(['4242'], JSON.stringify(STATUS));
    expect(line?.endsWith('\n')).toBe(true);
    expect(JSON.parse(line ?? '')).toEqual({
      t: 'usage',
      claudePid: 4242,
      cwd: '/work/shop',
      usage: usageFrom(STATUS),
    });
  });

  it('is undefined for stdin that is not status JSON', () => {
    expect(usageLine(['1'], '')).toBeUndefined();
    expect(usageLine(['1'], 'nope')).toBeUndefined();
  });
});

describe('the statusline command', () => {
  let home: string;
  let server: Server | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aps-'));
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  function run(stdin: string) {
    return new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [TSX, SCRIPT, '4242'], {
        env: { ...process.env, ASYNC_PROMPTS_HOME: home },
      });
      let out = '';
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.stdin.end(stdin);
      child.on('close', (code) => resolve({ code, out }));
    });
  }

  it('sends the usage line to the hub and prints the next status line unchanged', async () => {
    const got: string[] = [];
    server = createServer((s) => s.on('data', (d) => got.push(String(d))));
    await new Promise<void>((r) => server?.listen(join(home, 'hub.sock'), r));
    writeFileSync(
      join(home, 'statusline.json'),
      JSON.stringify({ next: 'printf "mine:"; cat | head -c 13' }),
    );
    const { code, out } = await run(JSON.stringify(STATUS));
    expect(code).toBe(0);
    expect(out).toBe('mine:{"session_id"');
    await expect.poll(() => got.join('')).toContain('"t":"usage"');
  });

  it('prints nothing and exits 0 with no hub and no next command', async () => {
    expect(await run(JSON.stringify(STATUS))).toEqual({ code: 0, out: '' });
  });
});
