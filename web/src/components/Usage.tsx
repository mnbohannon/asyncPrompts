/**
 * Usage from Claude Code's status line: each project row's model and cost, and the
 * plan's limits (or, pay-per-use, a cost estimate) at the foot of the list.
 * Shown only once a status line has reported (see src/statusline.ts).
 */
import { useEffect, useState } from 'react';
import type { AccountUsage, LimitWindow, ProjectSummary, ProjectUsage } from '../api/types';

/** Re-renders every `ms`, for "updated … ago" and reset times. */
function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Calm below 60%, amber to 85%, red above. */
export const toneOf = (pct: number) => (pct >= 85 ? 'hot' : pct >= 60 ? 'warn' : 'calm');

const pctText = (pct: number) => `${Math.round(pct)}%`;

export function agoText(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'updated just now';
  if (s < 3600) return `updated ${Math.floor(s / 60)} min ago`;
  return `updated ${Math.floor(s / 3600)} h ago`;
}

export function resetText(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (at - now < 24 * 3_600_000) return `resets ${time}`;
  const day = new Date(at).toLocaleDateString(undefined, { weekday: 'short' });
  return `resets ${day} ${time}`;
}

/** Decorative: the percentage is always in the text beside it. */
function Bar({ pct }: { pct: number }) {
  const clamped = Math.min(100, Math.max(0, pct));
  return (
    <span className="ubar" aria-hidden="true">
      <i data-tone={toneOf(clamped)} style={{ width: `${clamped}%` }} />
    </span>
  );
}

/** A row's sessions: each one's model and cost so far ("Opus 5.5 · $4.82"). */
export function SessionsLine({ usage }: { usage: ProjectUsage }) {
  const parts = usage.sessions
    .map((s) =>
      [s.model, s.costUsd !== undefined ? money(s.costUsd) : undefined].filter(Boolean).join(' · '),
    )
    .filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <span
      className="prow__usage"
      title="Model and cost so far (list-price estimate), per live session"
    >
      {parts.map((text, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: one line per session, in attach order
        <span key={i}>{text}</span>
      ))}
    </span>
  );
}

function Window({ name, w, now }: { name: string; w: LimitWindow; now: number }) {
  return (
    <div className="usage__row">
      <div className="usage__line">
        <span>{name}</span>
        <span>
          {pctText(w.usedPct)} · {resetText(w.resetsAt, now)}
        </span>
      </div>
      <Bar pct={w.usedPct} />
    </div>
  );
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

/** The foot of the project list: plan limits, else a pay-per-use estimate; nothing before a report. */
export function UsageBox({
  account,
  projects,
  selected,
}: {
  account: AccountUsage | null;
  projects: readonly ProjectSummary[];
  selected: string;
}) {
  const now = useNow();
  if (account?.fiveHour || account?.sevenDay) {
    return (
      <section className="usage" aria-label="Plan usage">
        <h3 className="usage__head">
          <span>Plan usage</span>
          <span>whole account</span>
        </h3>
        {account.fiveHour && <Window name="5 hours" w={account.fiveHour} now={now} />}
        {account.sevenDay && <Window name="7 days" w={account.sevenDay} now={now} />}
        <p className="usage__note">{agoText(account.at, now)}</p>
      </section>
    );
  }
  const reporting = projects.filter((p) => p.usage && p.usage.costUsd > 0);
  const spend = account?.spend;
  if (reporting.length === 0 && !spend) return null;
  const here = projects.find((p) => p.key === selected);
  const total = reporting.reduce((sum, p) => sum + (p.usage?.costUsd ?? 0), 0);
  const at = Math.max(account?.at ?? 0, ...reporting.map((p) => p.usage?.at ?? 0));
  return (
    <section className="usage" aria-label="Pay-per-use">
      <h3 className="usage__head">
        <span>Pay-per-use</span>
        <span>list-price estimate</span>
      </h3>
      {here?.usage && here.usage.costUsd > 0 && (
        <div className="usage__line">
          <span>{here.name}</span>
          <b>{money(here.usage.costUsd)}</b>
        </div>
      )}
      {reporting.length > 1 && (
        <div className="usage__line">
          <span>All live sessions</span>
          <b>{money(total)}</b>
        </div>
      )}
      {spend && (
        <div className="usage__row">
          <div className="usage__line">
            <span>
              Spend limit{spend.period ? ` (${spend.period})` : ''}: {money(spend.usedUsd)} of{' '}
              {money(spend.limitUsd)}
            </span>
          </div>
          <Bar pct={spend.usedPct} />
        </div>
      )}
      <p className="usage__note">{agoText(at, now)}</p>
    </section>
  );
}
