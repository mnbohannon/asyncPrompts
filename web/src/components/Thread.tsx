import { memo, useState } from 'react';
import { agentName, type Delivery, type ItemView, isOmp, type Message } from '../api/types';
import { AGENT_EVENT, HUMAN_ACTION, messageText, VERDICT_LABEL } from '../lib/copy';
import { clock, cx, list } from '../lib/format';
import { mayNeedNudge, OWNER_GONE_TICKS } from '../lib/reach';
import { summaryViewOf } from '../lib/summary';
import { useSession } from '../session';
import { Attachments } from './Attachments';
import { CopyButton } from './CopyButton';
import { CheckIcon, CrossIcon, PencilIcon, TicksIcon } from './Icons';
import { Inline, Prose } from './Prose';
import { DeleteEarlier } from './Summarize';

/** A message this young is animated in; older ones are simply there. */
const FRESH_MS = 2500;

const CHANGE_LABEL: Record<string, string> = {
  title: 'the title',
  background: 'the background',
  recommendation: 'the suggestion',
  impact: 'what happens next',
  body: 'the evidence',
  otherFacts: 'the other facts',
  options: 'the options',
  allowOther: 'the options',
};

/** What Claude changed besides the priority, which gets its own line. */
function changesText(changes: readonly string[]): string | null {
  const parts = [
    ...new Set(changes.filter((c) => c !== 'priority').map((c) => CHANGE_LABEL[c] ?? c)),
  ];
  return parts.length ? `Claude updated ${list(parts)}` : null;
}

/** `gone`: the card's asking session is gone, so an undelivered message waits for Claude to check. */
export function Ticks({
  state,
  gone = false,
  omp = false,
}: {
  state: Delivery;
  gone?: boolean;
  omp?: boolean;
}) {
  const { reach } = useSession();
  const queued = state !== 'delivered' && (gone || mayNeedNudge(reach));
  const label =
    state === 'delivered'
      ? 'Delivered'
      : omp
        ? state === 'pushed'
          ? 'Waiting for an OMP receipt'
          : 'Waiting for the original OMP session'
        : gone
          ? OWNER_GONE_TICKS
          : state === 'pushed'
            ? 'Sent'
            : reach === 'busy'
              ? 'Queued until Claude finishes'
              : queued
                ? 'Sent, waiting for Claude to check in'
                : 'Sending';
  return (
    <span className="ticks" data-state={queued ? 'pushed' : state}>
      <TicksIcon />
      <span>{label}</span>
    </span>
  );
}

export const VERDICT = {
  approve: { label: VERDICT_LABEL.approve, icon: CheckIcon },
  reject: { label: VERDICT_LABEL.reject, icon: CrossIcon },
  acknowledge: { label: VERDICT_LABEL.acknowledge, icon: CheckIcon },
} as const;

function HumanMessage({
  m,
  fresh,
  gone,
  omp,
}: {
  m: Message;
  fresh: boolean;
  gone: boolean;
  omp: boolean;
}) {
  if (m.event === 'resolve_accept') {
    return (
      <li data-msg={m.id} className={cx('msg msg--event', fresh && 'is-new')}>
        <span className="msg__line">You agreed this is resolved</span>
      </li>
    );
  }
  const verdict = m.verdict && VERDICT[m.verdict];
  const action = HUMAN_ACTION[m.event];
  return (
    <li data-msg={m.id} className={cx('msg msg--human', fresh && 'is-new')}>
      <div className="msg__bubble">
        {verdict && (
          <span className={cx('verdict', `verdict--${m.verdict}`)}>
            <verdict.icon />
            {verdict.label}
          </span>
        )}
        {action && (
          <span className="verdict">
            {m.event === 'resolve_propose' && <CheckIcon />}
            {action}
          </span>
        )}
        {m.choices?.map((choice) => (
          <span className="pick" key={choice.id}>
            <CheckIcon size={12} />
            <span>{choice.label}</span>
          </span>
        ))}
        {m.other && (
          <span className="pick">
            <CheckIcon size={12} />
            <span>{m.other}</span>
          </span>
        )}
        {m.text && <p>{m.text}</p>}
      </div>
      <div className="msg__meta">
        <span>You, {clock(m.at)}</span>
        {m.delivery && <Ticks state={m.delivery} gone={gone} omp={omp} />}
        <CopyButton label="Copy message" text={() => messageText(m)} />
      </div>
    </li>
  );
}

function AgentMessage({
  m,
  fresh,
  active,
  agent,
}: {
  m: Message;
  fresh: boolean;
  active: boolean;
  agent: string;
}) {
  const event = AGENT_EVENT[m.event];
  if (event) {
    // The pending proposal's summary is shown in the banner below the thread.
    const note = m.text && !(m.event === 'resolve_propose' && active) ? m.text : undefined;
    return (
      <li data-msg={m.id} className={cx('msg msg--event', fresh && 'is-new')}>
        <span className="msg__line">{event}</span>
        {note && <Inline as="p" className="msg__note" source={note} />}
      </li>
    );
  }
  const summary = m.event === 'summary';
  return (
    <li
      data-msg={m.id}
      className={cx('msg msg--agent', summary && 'thread__summary', fresh && 'is-new')}
    >
      <div className="msg__who">
        <b>{summary ? 'Summary (by Claude)' : agent}</b>
        <time dateTime={new Date(m.at).toISOString()}>{clock(m.at)}</time>
        {m.text && <CopyButton label="Copy message" text={() => messageText(m)} />}
      </div>
      {m.text && <Prose source={m.text} />}
      <Attachments files={m.attachments} />
      {m.changes && changesText(m.changes) ? (
        <p className="msg__changes">
          <PencilIcon size={12} />
          {changesText(m.changes)}
        </p>
      ) : null}
      {m.priority && (
        <p className="msg__changes msg__prio">
          Claude set
          <span className="prio" data-level={m.priority.level}>
            P{m.priority.level}
          </span>
          <span>{m.priority.reason}</span>
        </p>
      )}
    </li>
  );
}

/**
 * Every message, oldest first. A long thread scrolls inside the card (see
 * Conversation in Card.tsx); only what a summary covers waits behind a toggle.
 * Memoised: typing in the card's composer must not re-render a long thread.
 */
export const Thread = memo(function Thread({ item }: { item: ItemView }) {
  // Messages a summary covers wait behind a toggle (per tab, closed by default).
  const [showEarlier, setShowEarlier] = useState(false);
  // thread[0] is the post itself: the card's title and body already show it.
  const messages = item.thread.slice(1);
  if (messages.length === 0) return null;
  const { summaryId, mode, folded } = summaryViewOf(item);
  const hidden = new Set(folded);
  const firstFolded = messages.find((m) => hidden.has(m.id))?.id;
  // The summary goes first: right after the first thing it folds, before
  // anything it kept open or anything sent since.
  const summary = messages.find((m) => m.id === summaryId);
  const shown = messages.filter((m) => m !== summary);
  if (summary) {
    const from = shown.findIndex((m) => hidden.has(m.id));
    const at = shown.findIndex((m, i) => i > from && !hidden.has(m.id));
    shown.splice(at < 0 ? shown.length : at, 0, summary);
  }

  const now = Date.now();
  const lastSeq = item.thread[item.thread.length - 1]?.seq;
  const render = (m: Message) => {
    const fresh = now - m.at < FRESH_MS;
    return m.author === 'human' ? (
      <HumanMessage
        key={m.id}
        m={m}
        fresh={fresh}
        gone={item.ownerGone === true}
        omp={isOmp(item)}
      />
    ) : (
      <AgentMessage
        agent={agentName(item)}
        key={m.id}
        m={m}
        fresh={fresh}
        active={item.resolution.state === 'proposed' && m.seq === lastSeq}
      />
    );
  };

  return (
    <div className="thread">
      <ol className="thread__list">
        {shown.flatMap((m) => {
          const out = [];
          if (m.id === firstFolded) {
            out.push(
              <li key="earlier" className="msg msg--event thread__earlier">
                <button
                  type="button"
                  className="link-btn"
                  aria-expanded={showEarlier}
                  onClick={() => setShowEarlier((v) => !v)}
                >
                  {showEarlier ? 'Hide earlier messages' : `Show ${folded.length} earlier messages`}
                </button>
              </li>,
            );
          }
          if (!hidden.has(m.id) || showEarlier) out.push(render(m));
          if (m.id === summaryId && mode === 'delete' && folded.length > 0) {
            out.push(
              <DeleteEarlier
                key="delete-earlier"
                item={item}
                summaryId={summaryId}
                count={folded.length}
              />,
            );
          }
          return out;
        })}
      </ol>
    </div>
  );
});
