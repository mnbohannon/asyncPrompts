/**
 * Claude Code's status line command: `node statusline.js <claudePid>`.
 *
 * Claude Code runs it on every assistant message with the session's status
 * JSON on stdin (model, cost, plan rate limits). It sends one
 * `usage` line to the hub socket, for the page's project list, then runs the
 * human's own status line command, if `<home>/statusline.json` names one
 * (`{ "next": "<command>" }`), with the same stdin, and prints its output
 * unchanged. It never starts a hub, and always exits 0 within HARD_TIMEOUT_MS.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hubHome } from './config.js';
import type { LimitWindow, UsageReport } from './core/types.js';
import { cwdFrom, isEntry, readStdin, send } from './hook.js';

/** Claude Code cancels a status line that runs too long; the next one is coming. */
const HARD_TIMEOUT_MS = 2500;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function windowOf(raw: unknown): LimitWindow | undefined {
  const w = obj(raw);
  const usedPct = num(w?.used_percentage);
  const resetsAt = num(w?.resets_at);
  return usedPct === undefined || resetsAt === undefined
    ? undefined
    : { usedPct, resetsAt: resetsAt * 1000 };
}

/** The parts of the status JSON the page shows; anything missing or malformed is left out. */
export function usageFrom(status: unknown): UsageReport {
  const s = obj(status);
  const usage: UsageReport = {};
  const m = obj(s?.model);
  const model = [m?.display_name, m?.id].find((v) => typeof v === 'string' && v.trim());
  if (typeof model === 'string') usage.model = model.trim().slice(0, 60);
  const cost = num(obj(s?.cost)?.total_cost_usd);
  if (cost !== undefined) usage.costUsd = cost;
  const limits = obj(s?.rate_limits);
  const fiveHour = windowOf(limits?.five_hour);
  if (fiveHour) usage.fiveHour = fiveHour;
  const sevenDay = windowOf(limits?.seven_day);
  if (sevenDay) usage.sevenDay = sevenDay;
  const spendRaw = obj(limits?.spend_limit);
  const spendWindow = windowOf(spendRaw);
  const usedUsd = num(spendRaw?.used_usd);
  const limitUsd = num(spendRaw?.limit_usd);
  if (spendWindow && usedUsd !== undefined && limitUsd !== undefined) {
    const period = typeof spendRaw?.period === 'string' ? spendRaw.period : '';
    usage.spend = { ...spendWindow, usedUsd, limitUsd, period };
  }
  return usage;
}

/** The `usage` line for the hub, or undefined when stdin isn't status JSON. */
export function usageLine(argv: string[], stdin: string): string | undefined {
  let status: unknown;
  try {
    status = JSON.parse(stdin);
  } catch {
    return undefined;
  }
  if (!obj(status)) return undefined;
  const [pid] = argv;
  const claudePid = /^[1-9]\d{0,9}$/.test(pid ?? '') ? Number(pid) : undefined;
  return `${JSON.stringify({ t: 'usage', ...(claudePid ? { claudePid } : {}), cwd: cwdFrom(stdin), usage: usageFrom(status) })}\n`;
}

/** The human's own status line command, if the installer kept one. */
function nextCommand(home: string): string | undefined {
  try {
    const next = obj(JSON.parse(readFileSync(join(home, 'statusline.json'), 'utf8')))?.next;
    return typeof next === 'string' && next.trim() ? next : undefined;
  } catch {
    return undefined;
  }
}

/** Run `command` in a shell with `stdin`; resolves with its stdout (empty on failure). */
function runNext(command: string, stdin: string): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out));
    child.stdin.on('error', () => {}); // a command that doesn't read stdin
    child.stdin.end(stdin);
  });
}

export async function main(argv = process.argv.slice(2), env = process.env): Promise<void> {
  const hard = setTimeout(() => process.exit(0), HARD_TIMEOUT_MS);
  hard.unref?.();
  try {
    const home = hubHome(env);
    const stdin = await readStdin(process.stdin);
    const line = usageLine(argv, stdin);
    const next = nextCommand(home);
    const [, out] = await Promise.all([
      line ? send(join(home, 'hub.sock'), line) : undefined,
      next ? runNext(next, stdin) : '',
    ]);
    if (out) await new Promise<void>((r) => process.stdout.write(out, () => r()));
  } catch {
    // The status line must never disturb Claude Code.
  }
  process.exit(0);
}

if (isEntry(process.argv[1], import.meta.url)) void main();
