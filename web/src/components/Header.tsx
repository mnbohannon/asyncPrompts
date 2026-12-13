import { type ReactNode, useId } from 'react';
import type { DeliveryHealth, SessionInfo } from '../api/types';
import { useNewCards } from '../lib/folds';
import { useFullLayoutDefault } from '../lib/layout';
import { useNotifications } from '../lib/notify';
import {
  FILTER_KEYS,
  type FilterKey,
  PRIORITY_MEANING,
  type PriorityFilter,
} from '../lib/priority';
import { REACH_LABEL, type Reach, reachOf } from '../lib/reach';
import { useReading } from '../lib/reading';
import { type ThemeMode, useTheme } from '../lib/theme';
import {
  BellIcon,
  ColumnsIcon,
  FolderIcon,
  MoonIcon,
  RowsIcon,
  SunIcon,
  SystemIcon,
  TerminalIcon,
} from './Icons';
import { SummarySetting } from './Summarize';

const NUDGE_TIP =
  'If it has gone quiet, tell it in your terminal to “check asyncPrompts”. For instant delivery, start Claude Code with live delivery (see the README).';

const REACH: Record<Reach, { label: string; tip: string; mode: DeliveryHealth }> = {
  live: {
    label: REACH_LABEL.live,
    tip: 'Your replies reach Claude the moment you send them.',
    mode: 'channel_live',
  },
  listening: {
    label: REACH_LABEL.listening,
    tip: 'Claude is waiting for your answers right now: each one reaches it as you send it.',
    mode: 'channel_live',
  },
  busy: {
    label: REACH_LABEL.busy,
    tip: 'Claude is in the middle of a task. Your answers wait and reach it the moment it finishes, so Claude Code treats them as coming from you. Nothing is lost.',
    mode: 'channel_live',
  },
  unconfirmed: {
    label: REACH_LABEL.unconfirmed,
    tip: `If Claude Code was started with live delivery, your answers reach Claude right away. If not, Claude sees them only when it next calls asyncPrompts. Nothing is lost either way. ${NUDGE_TIP}`,
    mode: 'channel_unconfirmed',
  },
  away: {
    label: REACH_LABEL.away,
    tip: `Claude sees your answers only when it next calls asyncPrompts. Nothing is lost. ${NUDGE_TIP}`,
    mode: 'poll',
  },
};

const THEMES: { mode: ThemeMode; label: string; icon: typeof SunIcon }[] = [
  { mode: 'system', label: 'Match system', icon: SystemIcon },
  { mode: 'light', label: 'Light', icon: SunIcon },
  { mode: 'dark', label: 'Dark', icon: MoonIcon },
];

const jumpTo = (id: string) => document.getElementById(id)?.scrollIntoView({ block: 'start' });

export interface HeaderProps {
  /** Absent until the first snapshot arrives. */
  session: Pick<
    SessionInfo,
    'name' | 'path' | 'delivery' | 'listening' | 'activity' | 'omp'
  > | null;
  needs: number;
  working: number;
  resolved: number;
  filter: PriorityFilter;
  /** Only once some card has a priority, or a filter is on. */
  showFilter: boolean;
  /** The project tabs shown under the bar on narrow windows. */
  projectTabs?: ReactNode;
}

const CHIP: Record<FilterKey, { label: string; tip: string }> = {
  '1': { label: 'P1', tip: `P1: ${PRIORITY_MEANING[1]}` },
  '2': { label: 'P2', tip: `P2: ${PRIORITY_MEANING[2]}` },
  '3': { label: 'P3', tip: `P3: ${PRIORITY_MEANING[3]}` },
  none: { label: 'None', tip: 'Cards without a priority' },
};

export function Header({
  session,
  needs,
  working,
  resolved,
  filter,
  showFilter,
  projectTabs,
}: HeaderProps) {
  const [theme, setTheme] = useTheme();
  const [reading, setReading] = useReading();
  const [fullLayout, setFullLayout] = useFullLayoutDefault();
  const [newCards, setNewCards] = useNewCards();
  const notifications = useNotifications();
  const tipId = useId();
  const state =
    session?.omp === 'only'
      ? {
          label: 'OMP connected',
          tip: 'Check each card for its delivery receipt.',
          mode: 'channel_live',
        }
      : session?.omp === 'mixed'
        ? {
            label: 'OMP and Claude',
            tip: 'OMP receives its own decisions. The message bar goes to Claude.',
            mode: 'channel_live',
          }
        : session && REACH[reachOf(session)];

  return (
    <header className="topbar">
      <div className="topbar__in">
        <button type="button" className="brand" onClick={() => window.scrollTo({ top: 0 })}>
          asyncPrompts
        </button>
        {session && (
          <span className="session" title={`Project folder: ${session.path ?? session.name}`}>
            <FolderIcon />
            <span>{session.path ?? session.name}</span>
          </span>
        )}
        <span className="topbar__gap" />

        {session && state && (
          <>
            <span className="delivery">
              <button
                type="button"
                className="delivery-badge"
                data-mode={state.mode}
                aria-describedby={tipId}
              >
                <i aria-hidden="true" />
                <span aria-live="polite">{state.label}</span>
              </button>
              <span className="tip" role="tooltip" id={tipId}>
                {state.tip}
              </span>
            </span>

            <nav className="counts" aria-label="Jump to section">
              <button type="button" onClick={() => jumpTo('sec-needs')}>
                <b>{needs}</b>
                {needs === 1 ? 'needs you' : 'need you'}
              </button>
              <button type="button" onClick={() => jumpTo('sec-working')}>
                <b>{working}</b>working
              </button>
              <button type="button" onClick={() => jumpTo('sec-resolved')}>
                <b>{resolved}</b>resolved
              </button>
            </nav>
          </>
        )}

        {session && showFilter && (
          <fieldset className="pfilter">
            <legend className="sr">Show only these priorities (hides cards, never reorders)</legend>
            {FILTER_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className="pfilter__chip"
                data-key={key}
                aria-pressed={filter.selected.has(key)}
                title={`${CHIP[key].tip}. ${filter.selected.has(key) ? 'Shown' : 'Show only these'}`}
                // Keep focus where it is: a card you're in stays shown.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => filter.toggle(key)}
              >
                {CHIP[key].label}
              </button>
            ))}
          </fieldset>
        )}

        {notifications.supported && (
          <button
            type="button"
            className="icon-btn"
            aria-pressed={notifications.enabled}
            aria-label={
              session?.omp ? 'Notify me when the agent replies' : 'Notify me when Claude replies'
            }
            title={
              notifications.blocked
                ? 'Notifications are blocked for this page in your browser settings'
                : notifications.enabled
                  ? 'Desktop notifications are on. Click to turn them off.'
                  : 'Notify me when the agent replies while this tab is in the background'
            }
            onClick={() => void notifications.toggle()}
          >
            <BellIcon off={!notifications.enabled} />
          </button>
        )}

        <button
          type="button"
          className="icon-btn"
          aria-pressed={reading === 'terminal'}
          aria-label="Set Claude’s words as in Claude Code"
          title={
            reading === 'terminal'
              ? 'Claude’s words are set as in Claude Code. Click for the book style.'
              : 'Set Claude’s words as in Claude Code (monospace, one blank line between paragraphs)'
          }
          onClick={() => setReading(reading === 'terminal' ? 'book' : 'terminal')}
        >
          <TerminalIcon />
        </button>

        <button
          type="button"
          className="icon-btn layout-setting"
          aria-pressed={fullLayout === 'side'}
          aria-label="Full-screen cards: answer beside the conversation"
          title={
            fullLayout === 'side'
              ? 'Full-screen cards put the answer beside the conversation on wide windows. Click to put it below. Each card can still switch.'
              : 'Full-screen cards put the answer below the conversation. Click to put it beside instead, on wide windows. Each card can still switch.'
          }
          onClick={() => setFullLayout(fullLayout === 'side' ? 'stacked' : 'side')}
        >
          <ColumnsIcon />
        </button>

        <button
          type="button"
          className="icon-btn"
          aria-pressed={newCards === 'folded'}
          aria-label="New cards start folded"
          title={
            newCards === 'folded'
              ? 'New cards in “Needs you” start folded to one line. Click to have them start open.'
              : 'New cards in “Needs you” start open. Click to have them start folded to one line.'
          }
          onClick={() => setNewCards(newCards === 'folded' ? 'open' : 'folded')}
        >
          <RowsIcon />
        </button>

        <SummarySetting />

        <fieldset className="theme" data-mode={theme} aria-label="Theme">
          {THEMES.map(({ mode, label, icon: Icon }) => (
            <label key={mode} title={label}>
              <input
                type="radio"
                name="theme"
                value={mode}
                checked={theme === mode}
                onChange={() => setTheme(mode)}
              />
              <Icon />
              <span className="sr">{label}</span>
            </label>
          ))}
          <span className="theme__thumb" aria-hidden="true" />
        </fieldset>
      </div>
      {projectTabs}
    </header>
  );
}
