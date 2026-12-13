import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'motion/react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from './api/client';
import { agentName, type ItemStatus, type ItemView, isOmp, type LiveSession } from './api/types';
import { type Blocker, Card, cardLayoutId, ResolvedRow } from './components/Card';
import { titleText } from './components/CardTitle';
import { FoldAll } from './components/FoldAll';
import { PageStatus, useCardInHash, useStaleCardHash } from './components/FullScreen';
import { Gate } from './components/Gate';
import { Header } from './components/Header';
import { ChevronIcon } from './components/Icons';
import { PromptBar } from './components/PromptBar';
import { useScrollAnchor } from './lib/anchor';
import { pruneDrafts } from './lib/drafts';
import { cx, heroLine, heroSub } from './lib/format';
import { COLLAPSE, TRAVEL } from './lib/motion';
import { noticeTitle, notify } from './lib/notify';
import {
  pinnedFirst,
  pruneFilters,
  shownPriority,
  useFilterLatch,
  usePriorityFilter,
} from './lib/priority';
import { reachOf } from './lib/reach';
import { SessionContext, type SessionContextValue } from './session';
import { type AppStore, useAppState } from './state/store';

const lastAgentMessageSeq = (item: ItemView) =>
  item.thread.findLast((m) => m.author === 'agent')?.seq ?? 0;

const resolvedAt = (item: ItemView) =>
  item.resolution.state === 'resolved' ? item.resolution.at : item.updatedAt;

export function App({
  token,
  project,
  store,
  sessions = [],
  projectTabs,
}: {
  token: string;
  project: string;
  /** This project's cards, fed by the tab's stream (Shell). */
  store: AppStore;
  /** The project's connected Claude sessions, latest active first (the prompt bar's targets). */
  sessions?: readonly LiveSession[];
  /** The project tabs, for the header on narrow windows (Shell). */
  projectTabs?: ReactNode;
}) {
  const client = useMemo(() => createClient(token, project), [token, project]);

  const session = useAppState(store, (s) => s.session);
  const itemsById = useAppState(store, (s) => s.items);
  const order = useAppState(store, (s) => s.order);
  const connection = useAppState(store, (s) => s.connection);

  const everything = useMemo(
    () =>
      order.flatMap((id) => {
        const item = itemsById.get(id);
        return item ? [item] : [];
      }),
    [order, itemsById],
  );
  // Messages from the prompt bar live in its panel, not among the cards.
  const all = useMemo(() => everything.filter((i) => i.kind !== 'prompt'), [everything]);
  const prompts = useMemo(() => everything.filter((i) => i.kind === 'prompt'), [everything]);
  // Creation order, pinned cards first. Counts are always of every card; the
  // priority filter only hides cards, it never reorders them.
  const needs = pinnedFirst(all.filter((i) => i.status === 'awaiting_human'));
  const working = pinnedFirst(all.filter((i) => i.status === 'awaiting_agent'));
  const hasOmp = !!session?.omp || all.some(isOmp);
  const workingLabel = hasOmp ? 'Waiting for a reply' : 'Claude is working';
  const filter = usePriorityFilter(session?.id);
  const filtering = filter.selected.size > 0;
  // Latched: a card never vanishes on its own when its priority changes.
  // A card open full screen is never hidden by the filter.
  const isShown = useFilterLatch(all, filter.selected, useCardInHash());
  const shown = (items: readonly ItemView[]) => items.filter((i) => isShown(i.id));
  const needsShown = shown(needs);
  const workingShown = shown(working);
  const blockerOf = (id: string | undefined): Blocker | undefined => {
    if (!id) return undefined;
    const found = all.find((i) => i.id === id);
    // Claude can only name a card that exists: one that's gone was resolved, then cleared.
    if (!found) return { title: '', resolved: true };
    return { title: titleText(found), resolved: found.status === 'resolved' };
  };
  const resolved = all
    .filter((i) => i.status === 'resolved')
    .sort((a, b) => resolvedAt(b) - resolvedAt(a));
  const resolvedShown = shown(resolved);

  // Cards only re-measure their layout when something that moves or resizes
  // them changed server-side: never while you type, never for a delivery tick.
  const epoch = `${all
    .map(
      (i) =>
        `${i.id}:${i.status}:${i.thread.length}:${i.resolution.state}:${i.pinned ? 'pin' : ''}:${shownPriority(i) ?? ''}:${isShown(i.id) ? '' : 'hidden'}`,
    )
    .join('|')}|filter:${[...filter.selected].join(',')}`;
  useScrollAnchor(
    epoch,
    (id) => itemsById.get(id)?.status,
    (id) => Boolean(itemsById.get(id)?.pinned),
  );
  useStaleCardHash(session !== null, (id) => {
    const status = itemsById.get(id)?.status;
    return status !== undefined && status !== 'resolved';
  });

  const [resolvedOpen, setResolvedOpen] = useState(false);

  // When a card resolves while "Resolved" is collapsed, a token standing on the
  // section's count takes over the card's layoutId, so the sheet folds into the
  // count instead of vanishing. Derived during render so both land in one commit.
  const [statuses, setStatuses] = useState<ReadonlyMap<string, ItemStatus>>(() => new Map());
  const [folding, setFolding] = useState<readonly string[]>([]);
  if (statuses.size !== all.length || all.some((i) => statuses.get(i.id) !== i.status)) {
    const justResolved = all
      .filter((i) => i.status === 'resolved' && (statuses.get(i.id) ?? 'resolved') !== 'resolved')
      .map((i) => i.id);
    setStatuses(new Map(all.map((i) => [i.id, i.status])));
    if (justResolved.length && !resolvedOpen) setFolding((f) => [...f, ...justResolved]);
  }
  useEffect(() => {
    if (folding.length === 0) return;
    const timer = window.setTimeout(() => setFolding([]), 900);
    return () => window.clearTimeout(timer);
  }, [folding]);
  const tokens = resolvedOpen
    ? []
    : folding.filter((id) => itemsById.get(id)?.status === 'resolved');

  // Cards that were not on the page at the last commit rise in, staggered.
  const known = useRef(new Set<string>());
  const entering = [...needsShown, ...workingShown]
    .filter((i) => !known.current.has(i.id))
    .map((i) => i.id);
  useEffect(() => {
    for (const item of all) known.current.add(item.id);
  }, [all]);
  const enterIndex = (id: string) => {
    const index = entering.indexOf(id);
    return index === -1 ? null : index;
  };

  const sessionId = session?.id;
  const projectName = session?.name ?? '';
  useEffect(() => {
    if (!sessionId) return;
    // Once per project: the first snapshot (which set the session) has its cards.
    pruneDrafts(sessionId, new Set(store.getState().items.keys()));
    pruneFilters(sessionId);
  }, [sessionId, store]);

  // Say it (screen readers) and, if the tab is hidden and the human opted in,
  // notify whenever Claude writes on a card: new cards, replies, proposals,
  // option updates. Keyed on the last agent message, not on status, so a second
  // reply to a card that already needs you is announced too.
  const [announcements, setAnnouncements] = useState<readonly { id: number; text: string }[]>([]);
  const lastAgentSeq = useRef<Map<string, number> | null>(null);
  const lastPost = useRef<Map<string, string | undefined>>(new Map());
  useEffect(() => {
    if (!sessionId) return;
    const previous = lastAgentSeq.current;
    const current = new Map(all.map((i) => [i.id, lastAgentMessageSeq(i)]));
    lastAgentSeq.current = current;
    const posts = lastPost.current;
    lastPost.current = new Map(all.map((i) => [i.id, i.thread[0]?.id]));
    if (!previous) return;
    const lines: string[] = [];
    for (const item of all) {
      const before = previous.get(item.id);
      if (before !== undefined && (current.get(item.id) ?? 0) <= before) continue;
      if (item.status === 'resolved') continue;
      const isNew = before === undefined;
      const rewritten = !isNew && posts.get(item.id) !== item.thread[0]?.id;
      const title = titleText(item);
      lines.push(
        `${agentName(item)} ${isNew ? 'asked' : rewritten ? 'rewrote' : 'replied on'}: ${title}`,
      );
      if (document.hidden) {
        notify(
          noticeTitle(
            isNew ? 'new' : rewritten ? 'rewrote' : 'reply',
            projectName,
            agentName(item),
          ),
          title,
          `${sessionId}:${item.id}`,
        );
      }
    }
    if (lines.length) {
      // A fresh node per announcement, so a repeat of the same words is still read.
      setAnnouncements((list) => [...list.slice(-3), { id: Date.now(), text: lines.join('. ') }]);
    }
  }, [all, sessionId, projectName]);

  const context = useMemo<SessionContextValue | null>(
    () =>
      session
        ? { client, sessionId: session.id, reach: reachOf(session), upsert: store.upsert }
        : null,
    [client, session, store],
  );

  // The hub restarted since this tab opened (its token is gone): only a new
  // link from Claude helps.
  if (connection === 'revoked') return <Gate reason="restarted" />;
  // Removed, or never known: the sidebar beside this still works.
  if (connection === 'missing') {
    return (
      <>
        <Header
          session={null}
          needs={0}
          working={0}
          resolved={0}
          filter={filter}
          showFilter={false}
          projectTabs={projectTabs}
        />
        <main className="column">
          <p className="empty project-gone" role="status">
            This project isn’t in asyncPrompts any more. Pick another project from the list.
          </p>
        </main>
      </>
    );
  }

  return (
    <MotionConfig reducedMotion="user" transition={TRAVEL}>
      <Header
        session={session}
        needs={needs.length}
        working={working.length}
        resolved={resolved.length}
        filter={filter}
        showFilter={filtering || all.some((i) => shownPriority(i) !== undefined)}
        projectTabs={projectTabs}
      />
      <PageStatus>
        {connection === 'reconnecting' && (
          <p className="banner" role="status">
            Lost the connection to this session. Reconnecting; your drafts are safe.
          </p>
        )}
        {connection === 'crowded' && (
          <p className="banner" data-tone="ended" role="alert">
            Too many asyncPrompts tabs are open for this session. Close one, then reload this page.
          </p>
        )}
        {connection === 'ended' && (
          <p className="banner" data-tone="ended" role="alert">
            asyncPrompts stopped.{' '}
            {hasOmp
              ? 'Use /questions web in OMP for a new link.'
              : 'Ask Claude for a new asyncPrompts link.'}
          </p>
        )}
        <div className="sr" aria-live="polite">
          {announcements.map((a) => (
            <p key={a.id}>{a.text}</p>
          ))}
        </div>
      </PageStatus>

      {session && context && (
        <SessionContext value={context}>
          <main className="column">
            <section className="hero">
              <h1>{heroLine(needs.length)}</h1>
              <p>
                {hasOmp
                  ? 'Answer in any order. Each OMP decision goes to the session that asked.'
                  : heroSub({
                      total: all.length,
                      needs: needs.length,
                      working: working.length,
                      resolved: resolved.length,
                      reach: reachOf(session),
                    })}
              </p>
            </section>

            <LayoutGroup>
              <div className="flow">
                {/*
                  One keyed list for both open sections: a card that changes
                  section is moved by React, not remounted, so its draft, focus,
                  in-flight request and errors stay with it.
                */}
                {[
                  <SectionHead key="head-needs" id="sec-needs" epoch={epoch}>
                    <h2>Needs you</h2>
                    <Count value={needs.length} tone="accent" />
                    {filtering && <Shown count={needsShown.length} />}
                    <span className="sec__rule" />
                    <FoldAll section="needs" label="Needs you" />
                  </SectionHead>,
                  ...needsShown.map((item) => (
                    <Card
                      key={item.id}
                      item={item}
                      epoch={epoch}
                      enterIndex={enterIndex(item.id)}
                      blocker={blockerOf(item.work?.blockedBy)}
                    />
                  )),
                  needs.length > 0 && needsShown.length === 0 && (
                    <Hidden
                      key="hidden-needs"
                      epoch={epoch}
                      count={needs.length}
                      onShowAll={filter.clear}
                    />
                  ),
                  needs.length === 0 && (
                    <Empty key="empty-needs" epoch={epoch}>
                      {all.length === 0
                        ? 'Nothing here yet.'
                        : hasOmp
                          ? 'Nothing needs you right now.'
                          : 'Nothing needs you right now. New questions from Claude land here.'}
                    </Empty>
                  ),
                  <SectionHead key="head-working" id="sec-working" epoch={epoch}>
                    <h2>{workingLabel}</h2>
                    <Count value={working.length} />
                    {filtering && <Shown count={workingShown.length} />}
                    <span className="sec__rule" />
                    <FoldAll section="working" label={workingLabel} />
                  </SectionHead>,
                  ...workingShown.map((item) => (
                    <Card
                      key={item.id}
                      item={item}
                      epoch={epoch}
                      enterIndex={enterIndex(item.id)}
                      blocker={blockerOf(item.work?.blockedBy)}
                    />
                  )),
                  working.length > 0 && workingShown.length === 0 && (
                    <Hidden
                      key="hidden-working"
                      epoch={epoch}
                      count={working.length}
                      onShowAll={filter.clear}
                    />
                  ),
                  working.length === 0 && (
                    <Empty key="empty-working" epoch={epoch}>
                      {all.length === 0
                        ? 'Nothing here yet.'
                        : hasOmp
                          ? 'No replies pending.'
                          : 'Claude has replied to everything you sent.'}
                    </Empty>
                  ),
                ]}

                <SectionHead id="sec-resolved" epoch={epoch} toggle>
                  <h2>
                    <button
                      type="button"
                      className="sec__toggle"
                      aria-expanded={resolvedOpen}
                      aria-controls="resolved-list"
                      disabled={resolved.length === 0}
                      onClick={() => {
                        setFolding([]);
                        setResolvedOpen((open) => !open);
                      }}
                    >
                      <span className="sec__title">Resolved</span>
                      <Count value={resolved.length}>
                        {tokens.map((id) => (
                          <motion.span
                            key={id}
                            layoutId={cardLayoutId(id)}
                            className="fold-token"
                            style={{ borderRadius: 11 }}
                            initial={{ opacity: 1 }}
                            animate={{ opacity: 0 }}
                            transition={{ opacity: { duration: 0.28, delay: 0.26 } }}
                          />
                        ))}
                      </Count>
                      {filtering && <Shown count={resolvedShown.length} />}
                      <span className="sec__rule" />
                      {resolved.length > 0 && (
                        <span className="sec__chev">
                          {resolvedOpen ? 'Hide' : 'Show'}
                          <ChevronIcon />
                        </span>
                      )}
                    </button>
                  </h2>
                </SectionHead>
                <div id="resolved-list">
                  <AnimatePresence initial={false}>
                    {resolvedOpen && resolved.length > 0 && (
                      <motion.div key="resolved" className="resolved-wrap" {...COLLAPSE}>
                        <div className="resolved-list">
                          {resolvedShown.map((item) => (
                            <ResolvedRow key={item.id} item={item} epoch={epoch} />
                          ))}
                        </div>
                        {resolvedShown.length === 0 && (
                          <Hidden epoch={epoch} count={resolved.length} onShowAll={filter.clear} />
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                <motion.footer layout="position" layoutDependency={epoch} className="foot">
                  <span>
                    Runs only on this machine, at <code>{window.location.host}</code>
                  </span>
                  <span>Drafts are kept in this browser until you send them</span>
                </motion.footer>
              </div>
            </LayoutGroup>
          </main>
          {session.omp !== 'only' && !(session.ended && hasOmp && !prompts.length) && (
            <PromptBar
              prompts={prompts}
              cards={all}
              sessions={sessions}
              projectName={projectName}
              client={client}
            />
          )}
        </SessionContext>
      )}
    </MotionConfig>
  );
}

function SectionHead({
  id,
  epoch,
  toggle = false,
  children,
}: {
  id: string;
  epoch: string;
  toggle?: boolean;
  children: ReactNode;
}) {
  return (
    <motion.header
      id={id}
      layout="position"
      layoutDependency={epoch}
      className={cx('sec__head', toggle && 'sec__head--toggle')}
    >
      {children}
    </motion.header>
  );
}

function Empty({ epoch, children }: { epoch: string; children: ReactNode }) {
  return (
    <motion.p
      layout="position"
      layoutDependency={epoch}
      className="empty"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ opacity: { duration: 0.4, delay: 0.3 } }}
    >
      {children}
    </motion.p>
  );
}

/** "· 2 shown" next to a section's count while the priority filter hides some cards. */
function Shown({ count }: { count: number }) {
  return <span className="sec__shown">· {count} shown</span>;
}

/** A section whose cards the filter hides all of: say so, and offer the way back. */
function Hidden({
  epoch,
  count,
  onShowAll,
}: {
  epoch: string;
  count: number;
  onShowAll: () => void;
}) {
  return (
    <Empty epoch={epoch}>
      Your priority filter hides {count === 1 ? 'the card' : `all ${count} cards`} here.{' '}
      <button type="button" className="linkish" onClick={onShowAll}>
        Show all
      </button>
    </Empty>
  );
}

/** A section's count. It bumps when the number changes, never on first paint. */
function Count({
  value,
  tone,
  children,
}: {
  value: number;
  tone?: 'accent';
  children?: ReactNode;
}) {
  const [seen, setSeen] = useState(value);
  const [bumps, setBumps] = useState(0);
  if (seen !== value) {
    setSeen(value);
    setBumps((n) => n + 1);
  }
  return (
    <span className="sec__count-wrap">
      <span key={bumps} className={cx('sec__count', bumps > 0 && 'is-bump')} data-tone={tone}>
        {value}
      </span>
      {children}
    </span>
  );
}
