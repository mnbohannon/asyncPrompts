import { AnimatePresence, motion } from 'motion/react';
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { agentName, type ItemView, isOmp } from '../api/types';
import { type Action, useAction } from '../hooks/useAction';
import { type DraftHandle, useDraft } from '../hooks/useDraft';
import { KeptContext, useKept } from '../hooks/useKept';
import { conversationText } from '../lib/copy';
import { pressDismissedSomething } from '../lib/dismiss';
import { useFoldEntry, useNewCards } from '../lib/folds';
import { clock, cx } from '../lib/format';
import { type FullLayout, useCardLayout } from '../lib/layout';
import { ARRIVE, COLLAPSE, EASE_OUT, TRAVEL } from '../lib/motion';
import { mayNeedNudge, NUDGE, OWNER_GONE, type Reach } from '../lib/reach';
import { currentWork, decidingMessage } from '../lib/summary';
import { useSession } from '../session';
import { Attachments } from './Attachments';
import { AutoTextarea } from './AutoTextarea';
import { CardTitle, ShownTitle, type TitleEdit, type TitleEditState, titleText } from './CardTitle';
import {
  ActionAlert,
  Composer,
  DraftBadge,
  type FocusCarry,
  onSendShortcut,
  SendHint,
  useCarriedFocus,
} from './Composer';
import { CopyButton } from './CopyButton';
import { FullScreenButton, FullScreenPanel, LayoutButton, useFullScreen } from './FullScreen';
import { CheckIcon, ChevronIcon, KindBadge, PencilIcon, PinIcon } from './Icons';
import { PinButton, PriorityControl, PriorityTag } from './Priority';
import { Proposal } from './Proposal';
import { Inline, Prose } from './Prose';
import { SummarizeButton } from './Summarize';
import { Thread } from './Thread';

/** Mirrors --r-sheet: motion needs the number to keep corners round while a sheet resizes. */
const SHEET_RADIUS = 12;

export const cardLayoutId = (itemId: string) => `card-${itemId}`;

/** A new card rises in; a batch of them arrives one after another. */
const entrance = (index: number) => {
  const delay = 0.06 + index * 0.055;
  return {
    opacity: { duration: 0.6, delay, ease: EASE_OUT },
    y: { duration: 0.7, delay, ease: EASE_OUT },
    layout: TRAVEL,
  };
};

export interface CardProps {
  item: ItemView;
  /** Changes whenever cards may have moved; layout is only re-measured then. */
  epoch: string;
  /** Stagger position for a card that is entering, or null if it was already on the page. */
  enterIndex: number | null;
  /** The card this one is blocked by (work.blockedBy), if on the page. */
  blocker?: Blocker | undefined;
}

export interface Blocker {
  /** Plain text; empty when the card is gone (you cleared it once it resolved). */
  title: string;
  resolved: boolean;
}

/**
 * One open item. It is the same component instance while it moves between
 * "Needs you" and "Claude is working" (App renders both sections as one keyed
 * list), so its draft, in-flight request and errors travel with it.
 */
/** How long a click on a card's top waits for a second one before folding. */
const DOUBLE_CLICK_MS = 300;
/**
 * A safety cap on the gap between the two clicks of a double-click on a card's
 * top; within it, the browser's own click count (the OS setting) decides.
 */
const DOUBLE_CLICK_WINDOW_MS = 1500;

/**
 * After the sheet opens or closes from a click, the rest of that click
 * sequence (the third click of a triple-click) lands on whatever is now under
 * the pointer, maybe outside this card: swallow it, until the next fresh click.
 */
function swallowRestOfClicks() {
  const swallow = (e: MouseEvent) => {
    if (e.detail <= 1) {
      document.removeEventListener('click', swallow, true);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener('click', swallow, true);
}

export function Card({ item, epoch, enterIndex, blocker }: CardProps) {
  const { sessionId, client, reach } = useSession();
  const draft = useDraft(sessionId, item.id);
  const [focusCarry] = useState<FocusCarry>(() => ({ current: false, muted: false }));
  const articleRef = useRef<HTMLElement>(null);
  // Full screen: the card's body moves into a sheet over the page; the
  // article keeps its place (and height) in the list behind it.
  const screen = useFullScreen(item.id);
  const full = screen.full;
  const [layout, setLayout] = useCardLayout(sessionId, item.id);
  const panelRef = useRef<HTMLDivElement>(null);
  const action = useCardAction(focusCarry, () => panelRef.current ?? articleRef.current);
  const titleId = useId();
  const working = item.status === 'awaiting_agent';
  const proposedBy = item.resolution.state === 'proposed' ? item.resolution.by : null;
  // Kept here, not in the body, so it survives moving between sections.
  const titleEdit = useState<TitleEdit | null>(null);
  // A working card folds by itself only once there's nothing in it for you:
  // Claude has your message (no nudge, no "Deliver now"), and you aren't
  // mid-way through something in it, or waiting there for a summary.
  const wait = waitStatus(item, reach, proposedBy, blocker);
  const keepOpen =
    Boolean(draft.value.text?.trim() || draft.value.other?.trim()) ||
    titleEdit[0] !== null ||
    wait.nudge ||
    wait.gone ||
    wait.held ||
    summaryNewerThanAnswer(item);
  // In use as it moves to "working" (you're reading it, or in it), and not
  // because of your own send: it stays open until your next answer.
  const inUse = () => {
    const el = articleRef.current;
    if (!el || focusCarry.muted) return false;
    return el.matches(':hover') || el.contains(document.activeElement);
  };
  const [newCards] = useNewCards();
  const fold = useFold(sessionId, item, keepOpen, inUse, newCards === 'folded');
  useFoldEntry(item.id, working ? 'working' : 'needs', fold.folded, fold.setFolded);
  const [placeholder, setPlaceholder] = useState<number | null>(null);
  // Where the card's top sat on screen when it opened, to put it back there.
  const openedAt = useRef<number | null>(null);
  // The button that opened (or closed) the sheet was clicked: if that click
  // starts a double-click, its second half lands on whatever is now under
  // the pointer (an option in the sheet) and must not press it.
  const switchedByClick = useRef(false);
  // A click on the card's top that will fold it once no second click comes.
  const foldTimer = useRef<number | null>(null);
  const cancelFold = () => {
    window.clearTimeout(foldTimer.current ?? undefined);
    foldTimer.current = null;
  };
  const toggleFull = () => {
    switchedByClick.current = true;
    cancelFold();
    swallowRestOfClicks();
    if (!full) {
      setPlaceholder(articleRef.current?.offsetHeight ?? null);
      openedAt.current = articleRef.current?.getBoundingClientRect().top ?? null;
    }
    screen.toggle();
  };
  // Back from full screen (button, Esc or the browser's Back): the card is
  // where you left it on screen, even if it changed height meanwhile (options
  // hidden, a reply), and keyboard focus returns to the button that opened it,
  // not to the list's copy of the field you were in.
  const wasFull = useRef(full);
  const mutedBefore = useRef<boolean | null>(null);
  if (wasFull.current && !full && mutedBefore.current === null) {
    mutedBefore.current = focusCarry.muted;
    focusCarry.muted = true;
  }
  useLayoutEffect(() => {
    const closed = wasFull.current && !full;
    wasFull.current = full;
    if (!closed) return;
    if (mutedBefore.current !== null) focusCarry.muted = mutedBefore.current;
    mutedBefore.current = null;
    const article = articleRef.current;
    if (article && openedAt.current !== null) {
      window.scrollBy(0, article.getBoundingClientRect().top - openedAt.current);
    }
    openedAt.current = null;
    // Read full screen: a folded card's "New from Claude" has been seen.
    fold.markRead();
    const active = document.activeElement;
    if (!active || active === document.body) {
      article?.querySelector<HTMLElement>('.expand, .folded')?.focus({ preventScroll: true });
    }
  }, [full, focusCarry, fold.markRead]);
  // Kept here, not in the body, so they survive moving between sections.
  const [conversation] = useState(newConversationMemory);
  // Keyboard focus follows a fold or unfold: the button pressed is replaced.
  const refocus = useRef(false);
  const toggleFold = () => {
    refocus.current = true;
    fold.toggle();
  };
  // The card's blank top (above the title; on a folded card, the whole
  // card): a click folds or opens it, a double-click opens it full screen,
  // and a double-click on the sheet's top comes back. The click that folds
  // waits a moment, so the start of a double-click doesn't fold it first.
  // A click sequence that began on the top: folding the card (\`folded\` once
  // the wait ran out), opening its folded row, or on the full-screen sheet.
  const sequence = useRef<{ at: number; kind: 'fold' | 'open' | 'full'; folded: boolean } | null>(
    null,
  );
  // The press of the current click began on the top as a plain click
  // (\`folds\`: and isn't just closing a menu or leaving a text field).
  const pressOnTop = useRef({ onTop: false, folds: false });
  const openFolded = () => {
    sequence.current = { at: performance.now(), kind: 'open', folded: false };
    toggleFold();
  };
  useEffect(() => () => window.clearTimeout(foldTimer.current ?? undefined), []);
  const cardEl = () => (full ? panelRef.current : articleRef.current);
  const inTopStrip = (e: ReactMouseEvent) => {
    const target = e.target as Element;
    const card = cardEl();
    if (!card?.contains(target)) return false;
    if (target.closest('button:not(.folded), a, textarea, input, select, label')) return false;
    if (fold.folded && !full) return true;
    const top = card.querySelector('.card__top');
    return Boolean(top && e.clientY <= top.getBoundingClientRect().bottom);
  };
  const busy = () => {
    if (pressDismissedSomething()) return true;
    const card = cardEl();
    const active = document.activeElement;
    return Boolean(
      active &&
        card?.contains(active) &&
        active.matches('textarea, select, input:not([type=radio], [type=checkbox])'),
    );
  };
  const isDouble = (e: ReactMouseEvent) => {
    const started = sequence.current;
    if (!started) return false;
    const gap = performance.now() - started.at;
    // The browser's click count decides; a second click soon after the first
    // counts too (some touch browsers report each tap as a first click).
    if (gap > DOUBLE_CLICK_WINDOW_MS || (e.detail !== 2 && gap > DOUBLE_CLICK_MS)) return false;
    // Its first click opened the folded row: the second lands on whatever the
    // open card shows there.
    if (started.kind === 'open') return Boolean(cardEl()?.contains(e.target as Node));
    return inTopStrip(e);
  };
  // The full-screen sheet's events bubble here too, through the portal.
  const topStrip = {
    onMouseDown: (e: ReactMouseEvent) => {
      const onTop = e.button === 0 && inTopStrip(e);
      // No word selection from the double-click.
      if (e.detail > 1 && onTop) e.preventDefault();
      if (e.detail <= 1) {
        const plain = onTop && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
        pressOnTop.current = { onTop: plain, folds: plain && !busy() };
      }
    },
    onClickCapture: (e: ReactMouseEvent) => {
      if (e.detail >= 1 && isDouble(e)) {
        // A double-click on the top: full screen (or back), and nothing that
        // appeared under the pointer is pressed.
        e.preventDefault();
        e.stopPropagation();
        const folded = sequence.current?.folded;
        sequence.current = null;
        if (foldTimer.current === null && folded) toggleFold();
        cancelFold();
        toggleFull();
        return;
      }
      if (e.detail <= 1) {
        switchedByClick.current = false;
        if (e.detail === 1) {
          sequence.current = null;
          // A click elsewhere in the card (into its field) cancels a pending fold.
          if (!inTopStrip(e)) cancelFold();
        }
      } else if (switchedByClick.current) {
        // The rest of a double-click on "Full screen".
        e.preventDefault();
        e.stopPropagation();
      }
    },
    onClick: (e: ReactMouseEvent) => {
      if (e.detail !== 1) return;
      // The folded row's own click opened it (openFolded): nothing more.
      if (sequence.current) return;
      if (!pressOnTop.current.onTop || !inTopStrip(e)) return;
      if (!(getSelection()?.isCollapsed ?? true)) return;
      if (full) {
        sequence.current = { at: performance.now(), kind: 'full', folded: false };
        return;
      }
      // Only closing a menu or leaving a field: no fold, but it may still
      // start a double-click.
      if (!pressOnTop.current.folds) {
        sequence.current = { at: performance.now(), kind: 'fold', folded: false };
        return;
      }
      if (fold.folded) {
        // The folded card's margin, around its row.
        openFolded();
        return;
      }
      const started = { at: performance.now(), kind: 'fold' as const, folded: false };
      sequence.current = started;
      cancelFold();
      foldTimer.current = window.setTimeout(() => {
        foldTimer.current = null;
        started.folded = true;
        // Keyboard focus follows the fold only if it was in this card.
        const active = document.activeElement;
        if (!active || active === document.body || articleRef.current?.contains(active)) {
          toggleFold();
        } else {
          fold.toggle();
        }
      }, DOUBLE_CLICK_MS);
    },
  };
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    articleRef.current?.querySelector<HTMLElement>(fold.folded ? '.folded' : '.fold')?.focus();
  }, [fold.folded]);

  // A short ring when a card comes back from Claude, or Claude rewrote it,
  // so the eye finds it.
  const [landed, setLanded] = useState(false);
  const lastStatus = useRef(item.status);
  const postId = item.thread[0]?.id;
  const lastPost = useRef(postId);
  useEffect(() => {
    const rewritten = lastPost.current !== postId;
    lastPost.current = postId;
    const returned = lastStatus.current !== item.status && item.status === 'awaiting_human';
    lastStatus.current = item.status;
    if (!rewritten && !returned) return;
    setLanded(true);
    const timer = window.setTimeout(() => setLanded(false), 1500);
    return () => window.clearTimeout(timer);
  }, [item.status, postId]);

  const markResolved = () =>
    void action.run((clientId) => client.resolve(item.id, 'propose', undefined, clientId), {
      key: 'propose',
    });

  const parts = {
    item,
    draft,
    action,
    focusCarry,
    titleId,
    markResolved,
    proposedBy,
    blocker,
    onFold: toggleFold,
    conversation,
    titleEdit,
    full,
    onFullScreen: toggleFull,
    layout,
    onLayout: setLayout,
  };
  // Opened full screen from a reload of its link: shown open, even if folded.
  const folded = fold.folded && !full;
  const bodyKey = folded ? 'folded' : working ? 'working' : 'needs';
  // The body's own small state, kept while it moves in and out of full
  // screen; a different body (a section move, folding) starts afresh.
  const kept = useRef({ key: bodyKey, store: new Map<string, unknown>() });
  if (kept.current.key !== bodyKey) kept.current = { key: bodyKey, store: new Map() };

  const body = (
    <motion.div
      key={bodyKey}
      layout={full ? false : 'position'}
      layoutDependency={epoch}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ opacity: ARRIVE }}
    >
      <KeptContext value={kept.current.store}>
        {folded ? (
          <FoldedRow
            item={item}
            titleId={titleId}
            label={wait.label}
            fresh={fold.fresh}
            unopened={fold.unopened}
            onOpen={openFolded}
          />
        ) : working ? (
          <WorkingBody {...parts} />
        ) : (
          <NeedsBody {...parts} />
        )}
      </KeptContext>
    </motion.div>
  );

  // Focus is carried only across the body swap that just happened: if nothing
  // took it (e.g. a proposal replaced the composer), forget it, so a later swap
  // can't pull focus out of whatever card the human is typing in by then.
  useEffect(() => {
    focusCarry.current = false;
  });

  return (
    <motion.article
      ref={articleRef}
      tabIndex={-1}
      data-item={item.id}
      data-status={item.status}
      data-pinned={item.pinned ? 'true' : undefined}
      layout
      layoutId={cardLayoutId(item.id)}
      layoutDependency={epoch}
      className={cx(
        'card',
        working ? 'card--working' : 'card--needs',
        landed && 'is-landed',
        folded && 'card--folded',
        item.pinned && 'card--pinned',
        full && 'card--away',
      )}
      // While its body is out full screen, the card keeps its height in the
      // list, so the page behind doesn't shift.
      style={{
        borderRadius: SHEET_RADIUS,
        ...(full && placeholder ? { height: placeholder } : {}),
      }}
      aria-labelledby={full ? undefined : titleId}
      initial={enterIndex === null ? false : { opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      {...(enterIndex === null ? {} : { transition: entrance(enterIndex) })}
      {...topStrip}
    >
      {!full && body}
      {full && (
        <FullScreenPanel
          className={cx(
            'card',
            working ? 'card--working' : 'card--needs',
            'card--full',
            layout === 'side' && 'card--side',
          )}
          labelledBy={titleId}
          itemId={item.id}
          panelRef={panelRef}
          onClose={screen.close}
        >
          {body}
        </FullScreenPanel>
      )}
    </motion.article>
  );
}

/**
 * The card's writes. After a successful send, keyboard focus moves to the card
 * itself (wherever it went), so a keyboard user carries on from there instead
 * of from the top of the page, and the field that replaces the composer does
 * not grab it.
 */
function useCardAction(focusCarry: FocusCarry, home: () => HTMLElement | null): Action {
  const action = useAction();
  const run: Action['run'] = async (call, options) => {
    focusCarry.muted = true;
    try {
      const ok = await action.run(call, options);
      // The card as it stands now: the full-screen sheet when open.
      const card = home();
      if (ok && card?.contains(document.activeElement)) card.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        // The button that was clicked may have unmounted, dropping focus to <body>.
        if (ok && document.activeElement === document.body) card?.focus({ preventScroll: true });
      });
      return ok;
    } finally {
      focusCarry.muted = false;
    }
  };
  return { ...action, run };
}

interface BodyProps {
  item: ItemView;
  draft: DraftHandle;
  action: Action;
  focusCarry: FocusCarry;
  titleId: string;
  markResolved: () => void;
  proposedBy: 'agent' | 'human' | null;
  blocker?: Blocker | undefined;
  onFold: () => void;
  conversation: ConversationMemory;
  titleEdit: TitleEditState;
  /** Open full screen: no folding; the answer below the conversation, or beside it if chosen. */
  full: boolean;
  onFullScreen: () => void;
  /** Full screen only: the answer below the conversation, or beside it. */
  layout: FullLayout;
  onLayout: (layout: FullLayout) => void;
}

/** The buttons at the right of the card's top strip that change how it is shown. */
function ViewButtons({
  full,
  onFullScreen,
  onFold,
  layout,
  onLayout,
}: Pick<BodyProps, 'full' | 'onFullScreen' | 'onFold' | 'layout' | 'onLayout'>) {
  return (
    <>
      {full && <LayoutButton layout={layout} onChange={onLayout} />}
      <FullScreenButton full={full} onClick={onFullScreen} />
      {!full && <FoldButton onClick={onFold} />}
    </>
  );
}

const foldKey = (sessionId: string, itemId: string) => `asyncPrompts.folded.${sessionId}.${itemId}`;
const lastAgentSeq = (item: ItemView) =>
  item.thread.findLast((m) => m.author === 'agent')?.seq ?? 0;

/** You asked for a summary (or it came) since your last answer: you're reading it. */
const summaryNewerThanAnswer = (item: ItemView) => {
  const isSummary = (m: ItemView['thread'][number]) =>
    m.event === 'summarize_request' || m.event === 'summary';
  const answer = item.thread.findLast((m) => m.author === 'human' && !isSummary(m))?.seq ?? 0;
  return item.thread.some((m) => isSummary(m) && m.seq > answer);
};

const lastHumanSeq = (item: ItemView) =>
  item.thread.findLast((m) => m.author === 'human')?.seq ?? 0;

/**
 * What you did to the card's fold, remembered for this tab: folded it (`seq`:
 * the last agent message then, or read since; anything newer marks the row
 * as new), or opened it while Claude works on your message `human`.
 */
type FoldChoice = { seq: number; open?: undefined } | { open: true; human: number };

/**
 * Folding a card to one line. A new card in "Needs you" (you haven't written
 * in it or opened it) starts folded when `newFolded` (the header's setting).
 * A card folds by itself when it moves to
 * "Claude is working" and Claude has your answer, unless something in it is
 * still yours (`keepOpen`); it opens again when it comes back to "Needs
 * you". One you open while Claude works stays open until your next answer.
 * One you fold yourself stays folded, even when Claude writes in it or it
 * comes back: only you open it. Its row says when Claude wrote since (`fresh`).
 */
function useFold(
  sessionId: string,
  item: ItemView,
  keepOpen: boolean,
  inUse: () => boolean,
  newFolded: boolean,
) {
  const key = foldKey(sessionId, item.id);
  const [choice, setChoice] = useState<FoldChoice | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? 'null') as FoldChoice | null;
    } catch {
      return null;
    }
  });
  const save = (next: FoldChoice | null) => {
    if (next) sessionStorage.setItem(key, JSON.stringify(next));
    else sessionStorage.removeItem(key);
    setChoice(next);
  };
  const working = item.status === 'awaiting_agent';
  const human = lastHumanSeq(item);
  // Moved to "working" under you: as if you had opened it.
  const wasWorking = useRef(working);
  let current = choice;
  if (working && !wasWorking.current && !(choice && !choice.open) && inUse()) {
    current = { open: true, human };
    sessionStorage.setItem(key, JSON.stringify(current));
    setChoice(current);
  }
  wasWorking.current = working;
  const byYou = current && !current.open ? current : null;
  // Reopening a resolved card starts it afresh, open.
  const reopened =
    byYou !== null && item.thread.some((m) => m.event === 'reopen' && m.seq > byYou.seq);
  const foldedByYou = byYou !== null && !reopened;
  const openedByYou = current?.open === true && current.human === human;
  // New, never opened: folded until you open it (a draft in it keeps it open).
  const unopened = newFolded && current === null && !working && human === 0 && !keepOpen;
  const folded = foldedByYou || (working && !openedByYou && !keepOpen) || unopened;
  const fresh = foldedByYou && lastAgentSeq(item) > byYou.seq;
  const latest = lastAgentSeq(item);
  // Opening saves "opened by you" until your next answer: the same as no
  // choice for a card you have written in, and it keeps a new card open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: save only writes storage and state
  const setFolded = useCallback(
    (fold: boolean) => save(fold ? { seq: latest } : { open: true, human }),
    [key, latest, human],
  );
  const toggle = () => setFolded(!folded);
  // Still folded, but what Claude wrote has been read (e.g. full screen).
  const markRead = useCallback(() => {
    if (!fresh) return;
    const next = { seq: latest };
    sessionStorage.setItem(key, JSON.stringify(next));
    setChoice(next);
  }, [fresh, latest, key]);
  return { folded, fresh, unopened, toggle, setFolded, markRead };
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * Where a card stands, for the working line and the folded row: one source,
 * so the folded row never claims more than the open card does.
 */
function waitStatus(
  item: ItemView,
  reach: Reach,
  proposedBy: 'agent' | 'human' | null,
  blocker: Blocker | undefined,
) {
  const last = decidingMessage(item.thread);
  const undelivered = last?.author === 'human' && last.delivery !== 'delivered';
  // The session that asked is gone: nothing is pushed to any other session,
  // whatever the page's reach says, until Claude checks asyncPrompts.
  const gone = undelivered && item.ownerGone === true;
  // Say "working" only when Claude has the message or is about to: an idle
  // Claude without a live channel has not seen it and won't until nudged.
  const unseen = undelivered && !gone && reach !== 'live';
  // Held on the server (not yet pushed) while Claude is mid-task. A message
  // already pushed is not "queued": it may be sitting unseen, so keep the nudge.
  const held = unseen && reach === 'busy' && last?.delivery === 'pending';
  const nudge = unseen && !held && (mayNeedNudge(reach) || reach === 'busy');
  const work = currentWork(item);
  if (isOmp(item) && item.status === 'awaiting_agent') {
    const label = gone
      ? 'Waiting for the original OMP session'
      : undelivered
        ? 'Waiting for an OMP receipt'
        : 'Waiting for OMP to reply';
    return { label, held: false, nudge: false, gone, work };
  }
  let label: string;
  if (item.status === 'awaiting_human')
    label = proposedBy === 'agent' ? 'Claude thinks this is resolved' : 'Needs you';
  else if (gone) label = OWNER_GONE;
  else if (unseen)
    label =
      reach === 'listening'
        ? 'Claude is picking it up'
        : held
          ? 'Queued: reaches Claude when it finishes its current task'
          : 'Sent. Claude hasn’t seen it yet';
  else if (proposedBy === 'human') label = 'Waiting for Claude to agree';
  else label = workLabel(work, blocker);
  return { label, held, nudge, gone, work };
}

function workLabel(work: ItemView['work'], blocker: Blocker | undefined): string {
  if (!work) return 'Claude is working';
  const note = work.note ? `: ${work.note}` : '';
  if (work.state === 'on_hold') return `On hold${note}`;
  if (work.state === 'blocked') {
    const title = !blocker
      ? 'another card'
      : blocker.title
        ? `“${clip(blocker.title, 48)}”`
        : 'The card it waited on';
    if (blocker?.resolved) return `${title} is settled; waiting for Claude to carry on${note}`;
    return `Waiting on ${title}${note}`;
  }
  return `Claude is working${note}`;
}

function FoldButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="fold"
      aria-label="Fold card to one line"
      title="Fold (or click the top of the card)"
      onClick={onClick}
    >
      <ChevronIcon />
    </button>
  );
}

function FoldedRow({
  item,
  titleId,
  label,
  fresh,
  unopened,
  onOpen,
}: {
  item: ItemView;
  titleId: string;
  label: string;
  /** Claude wrote in the card since it was folded. */
  fresh: boolean;
  /** A new card you haven't opened yet. */
  unopened: boolean;
  onOpen: () => void;
}) {
  // A heading (so heading navigation still finds the card) around a button;
  // the title is plain text, since a link can't sit inside a button.
  return (
    <h3 className="folded__h">
      <button type="button" className="folded" aria-expanded={false} onClick={onOpen}>
        <span className="fold fold--closed" aria-hidden="true">
          <ChevronIcon />
        </span>
        {unopened && (
          <span className="folded__dot" title="New: you haven't opened it yet">
            <span className="sr">New</span>
          </span>
        )}
        <KindBadge kind={item.kind} />
        <PriorityTag item={item} />
        <span id={titleId} className="folded__title">
          {titleText(item)}
        </span>
        {item.status === 'awaiting_human' && item.background && (
          <span className="folded__bg">{item.background}</span>
        )}
        {item.pinned && (
          <span className="folded__pin" title="Pinned to the top">
            <PinIcon size={12} />
            <span className="sr">Pinned</span>
          </span>
        )}
        {/* Plain "Needs you" repeats the section's heading: on screen the room
            goes to the background; screen readers still hear it. */}
        {fresh || label !== 'Needs you' ? (
          <span className="folded__state" data-fresh={fresh || undefined}>
            {fresh && <span className="folded__new">New from {agentName(item)} · </span>}
            {label}
          </span>
        ) : (
          <span className="sr">{label}</span>
        )}
      </button>
    </h3>
  );
}

function MarkResolved({ action, onClick }: { action: Action; onClick: () => void }) {
  return (
    <button
      type="button"
      className="btn btn--mark"
      title="Tell Claude you consider this settled"
      disabled={action.busy}
      onClick={onClick}
    >
      <CheckIcon size={12} />
      Mark resolved
    </button>
  );
}

function NeedsBody({
  item,
  draft,
  action,
  focusCarry,
  titleId,
  markResolved,
  proposedBy,
  onFold,
  conversation,
  titleEdit,
  full,
  onFullScreen,
  layout,
  onLayout,
}: BodyProps) {
  return (
    <>
      <header className="card__top">
        <KindBadge kind={item.kind} />
        <PriorityControl item={item} />
        <span className="card__meta">
          {item.group && <span className="card__group">{item.group}</span>}
          <span>
            {isOmp(item) ? 'OMP · ' : ''}Asked {clock(item.createdAt)}
          </span>
          {!isOmp(item) && proposedBy !== 'agent' && (
            <MarkResolved action={action} onClick={markResolved} />
          )}
          <CopyButton label="Copy conversation" text={() => conversationText(item)} />
          {!isOmp(item) && <SummarizeButton item={item} />}
          <PinButton item={item} />
          <ViewButtons
            full={full}
            onFullScreen={onFullScreen}
            onFold={onFold}
            layout={layout}
            onLayout={onLayout}
          />
        </span>
      </header>
      <CardTitle item={item} titleId={titleId} edit={titleEdit} />
      <Conversation item={item} memory={conversation}>
        <Summary item={item} />
        <More item={item} />
        <Thread item={item} />
      </Conversation>
      {/* Beside the conversation when full screen on a wide window. */}
      <div className="card__side">
        {proposedBy === 'agent' ? (
          <Proposal item={item} draft={draft} action={action} focusCarry={focusCarry} />
        ) : (
          <Composer item={item} draft={draft} action={action} focusCarry={focusCarry} />
        )}
      </div>
    </>
  );
}

function WorkingBody({
  item,
  draft,
  action,
  focusCarry,
  titleId,
  markResolved,
  proposedBy,
  blocker,
  onFold,
  conversation,
  titleEdit,
  full,
  onFullScreen,
  layout,
  onLayout,
}: BodyProps) {
  const { client, reach } = useSession();
  const last = decidingMessage(item.thread);
  // Something typed before the card moved here keeps its field open, unless
  // the card moved because of its own send (the live echo can beat the POST
  // response): that text is on its way, not a draft.
  const [adding, setAdding] = useKept(
    'adding',
    () => (Boolean(draft.value.text) && !action.busy) || focusCarry.current,
  );

  const { label: status, held, nudge, gone, work } = waitStatus(item, reach, proposedBy, blocker);
  const [delivering, setDelivering] = useState(false);
  const [deliverError, setDeliverError] = useState('');
  const deliverNow = () => {
    setDelivering(true);
    setDeliverError('');
    client
      .deliverNow()
      .catch((error: unknown) =>
        setDeliverError(error instanceof Error ? error.message : 'Could not reach asyncPrompts'),
      )
      .finally(() => setDelivering(false));
  };

  const send = async () => {
    const text = (draft.value.text ?? '').trim();
    if (!text) return;
    await action.run(
      (clientId) => client.reply(item.id, { text, revision: item.thread[0]?.id }, clientId),
      {
        key: JSON.stringify({ text }),
        onSuccess: () => {
          if (isOmp(item)) draft.update({ text: '' });
          else draft.clear();
          setAdding(false);
        },
      },
    );
  };

  return (
    <>
      <header className="card__top">
        <KindBadge kind={item.kind} />
        <PriorityControl item={item} />
        <span className="card__meta">
          {item.group && <span className="card__group">{item.group}</span>}
          <span>
            {isOmp(item) ? 'OMP · ' : ''}Asked {clock(item.createdAt)}
          </span>
          <CopyButton label="Copy conversation" text={() => conversationText(item)} />
          {!isOmp(item) && <SummarizeButton item={item} />}
          <PinButton item={item} />
          <ViewButtons
            full={full}
            onFullScreen={onFullScreen}
            onFold={onFold}
            layout={layout}
            onLayout={onLayout}
          />
        </span>
      </header>
      <CardTitle item={item} titleId={titleId} edit={titleEdit} />
      <Conversation item={item} memory={conversation}>
        <Summary item={item} />
        <More item={item} />
        <Thread item={item} />
      </Conversation>
      <div className="card__side">
        <div className="working" data-work={work?.state}>
          <span className="working__dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <output className="shimmer" data-idle={nudge || gone || undefined}>
            {status}
          </output>
          {last && <span className="working__since">since {clock(last.at)}</span>}
          <span className="working__actions">
            {!adding && (
              <button
                type="button"
                className="btn btn--mark"
                onClick={() => {
                  focusCarry.current = true;
                  setAdding(true);
                }}
              >
                <PencilIcon size={12} />
                Add a message
              </button>
            )}
            {!isOmp(item) && proposedBy !== 'human' && (
              <MarkResolved action={action} onClick={markResolved} />
            )}
          </span>
        </div>
        {nudge && <p className="working__hint">{NUDGE}</p>}
        {held && (
          <p className="working__hint">
            Holding it keeps Claude Code treating it as yours.{' '}
            <button type="button" className="linkish" disabled={delivering} onClick={deliverNow}>
              Deliver now
            </button>{' '}
            if you stopped Claude (Esc) or it looks stuck; it may then ask you to confirm in the
            terminal.
            {deliverError && (
              <span role="alert" className="working__error">
                {' '}
                {deliverError}
              </span>
            )}
          </p>
        )}
        <AnimatePresence initial={false}>
          {adding && (
            <motion.div key="followup" className="followup" {...COLLAPSE}>
              <FollowUp
                agent={agentName(item)}
                draft={draft}
                action={action}
                focusCarry={focusCarry}
                onSend={() => void send()}
                onCancel={() => {
                  if (isOmp(item)) draft.update({ text: '' });
                  else draft.clear();
                  setAdding(false);
                }}
              />
            </motion.div>
          )}
        </AnimatePresence>
        {!adding && <ActionAlert action={action} />}
      </div>
    </>
  );
}

/** The sticky page header covers this much of the top of the screen. */
const HEADER_PX = 72;
/** A long conversation never shrinks below this, however tall the answer gets. */
const MIN_CONVERSATION_PX = 220;

/** Where you are in the conversation, kept by the card across section moves. */
export interface ConversationMemory {
  /** Following the newest message: you were at the end, or just sent one. */
  pinned: boolean;
  /**
   * What you were reading when not pinned: a message (`data-msg`) or the
   * evidence toggle, and how far below the box's top edge it sat.
   */
  anchor: { key: string; offset: number } | null;
  /** The box itself had keyboard focus. */
  focused: boolean;
  /** Thread length last seen, so a remount (fold, section move) isn't "a new message". */
  seen: number;
}

export const newConversationMemory = (): ConversationMemory => ({
  pinned: true,
  anchor: null,
  focused: false,
  seen: -1,
});

/** Things in the conversation you can be "reading": messages, and the evidence toggle. */
const ANCHORS = '[data-msg], .details';
const anchorKey = (el: HTMLElement) => el.dataset.msg ?? 'details';
const findAnchor = (box: HTMLElement, key: string) =>
  box.querySelector<HTMLElement>(
    key === 'details' ? '.details' : `[data-msg="${CSS.escape(key)}"]`,
  );

/**
 * Everything between the title and the answer. Once Claude has replied and
 * the card is taller than the screen, this part scrolls on its own, so the
 * title stays above and the answer box below while you read back (as in
 * Claude Code, where the prompt stays put). Scrolling past either end
 * carries on scrolling the page.
 *
 * While you are at the newest message it follows whatever arrives or grows
 * (replies, diagrams, images loading). Once you scroll back, or open the
 * evidence, it keeps what you are reading where it is, through late
 * content, resizes and the card moving section. Sending a message takes you
 * back to the newest.
 */
function Conversation({
  item,
  memory,
  children,
}: {
  item: ItemView;
  memory: ConversationMemory;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Only a thread gets the cap: a long question with no replies reads in the page.
  const capped = useRef(false);
  capped.current = item.thread.length > 1;
  const place = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    const el = ref.current;
    const body = el?.parentElement;
    const card = el?.closest<HTMLElement>('.card');
    const inner = el?.firstElementChild;
    if (!el || !body || !card || !inner) return;
    const atEnd = () => el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    const edges = () => {
      el.toggleAttribute('data-more-above', el.scrollTop > 1);
      el.toggleAttribute('data-more-below', !atEnd());
      // A scroll box is a tab stop, so the keyboard can read back through it.
      if (el.scrollHeight > el.clientHeight + 1) el.tabIndex = 0;
      else el.removeAttribute('tabindex');
    };
    // A scroll is you reading (wheel, touch, keys, find-in-page, dragging a
    // selection...), except one that lands just after the content changed:
    // that is the box clamping while a diagram or image swaps in, reported a
    // frame late. That one is put back where you are.
    let changedAt = Number.NEGATIVE_INFINITY;
    const changed = () => {
      changedAt = performance.now();
    };
    const artifact = () => performance.now() - changedAt < 250;
    // Our own writes too: if the browser clamps one, the scroll it reports
    // a frame later is not you.
    const write = (top: number) => {
      changed();
      el.scrollTop = top;
    };
    /** Put the box where you are: the end, or what you were reading. */
    const settle = () => {
      if (memory.pinned) write(el.scrollHeight);
      else if (memory.anchor) {
        const target = findAnchor(el, memory.anchor.key);
        if (target) write(target.offsetTop - memory.anchor.offset);
      }
      edges();
    };
    place.current = settle;
    /** Note what you are reading, after you scrolled or opened something. */
    const remember = (target?: HTMLElement) => {
      const top = el.scrollTop;
      const reading =
        target ??
        [...el.querySelectorAll<HTMLElement>(ANCHORS)].find(
          (n) => n.offsetTop + n.offsetHeight > top,
        );
      memory.anchor = reading ? { key: anchorKey(reading), offset: reading.offsetTop - top } : null;
    };
    // Fit the card to the screen: its title, padding and answer stay in view.
    // Full screen, the sheet's own layout sizes the box (it fills its column).
    const fitToScreen = () => {
      if (card.classList.contains('card--full')) {
        el.style.removeProperty('--conversation-max');
      } else if (capped.current) {
        const rest = card.offsetHeight - el.offsetHeight;
        const room = window.innerHeight - HEADER_PX - 24 - rest;
        el.style.setProperty('--conversation-max', `${Math.max(MIN_CONVERSATION_PX, room)}px`);
      } else {
        el.style.removeProperty('--conversation-max');
      }
      settle();
    };
    fitToScreen();
    if (memory.focused) el.focus({ preventScroll: true });

    const onScroll = () => {
      if (artifact()) return settle();
      memory.pinned = atEnd();
      if (!memory.pinned) remember();
      edges();
    };
    // Opening the evidence or zooming an image: keep it where you clicked it,
    // rather than scrolling it away to the end.
    const onClick = (e: MouseEvent) => {
      const opener = (e.target as Element).closest<HTMLElement>(
        '.details__toggle, .attachment__frame',
      );
      if (!opener) return;
      const at = opener.closest<HTMLElement>(ANCHORS);
      if (!at) return;
      memory.pinned = false;
      remember(at);
    };
    const onFocus = (e: FocusEvent) => {
      memory.focused = e.target === el;
    };
    const onBlur = (e: FocusEvent) => {
      if (e.target === el) memory.focused = false;
    };
    // Watch what is around this box (title, answer) and what is in it, not
    // the card: resizing the box inside the callback must not re-trigger it.
    const observer = new ResizeObserver(fitToScreen);
    const watch = () => {
      observer.disconnect();
      observer.observe(inner);
      for (const child of body.children) if (child !== el) observer.observe(child);
    };
    watch();
    const swaps = new MutationObserver(watch);
    swaps.observe(body, { childList: true });
    // Content changing: DOM swaps (diagrams drawn, messages added) and images
    // loading. Both are seen before the browser reports the scroll they cause.
    const content = new MutationObserver(changed);
    content.observe(inner, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', fitToScreen);
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('click', onClick);
    el.addEventListener('focusin', onFocus);
    el.addEventListener('focusout', onBlur);
    el.addEventListener('load', changed, true);
    return () => {
      el.removeEventListener('load', changed, true);
      content.disconnect();
      observer.disconnect();
      swaps.disconnect();
      window.removeEventListener('resize', fitToScreen);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('click', onClick);
      el.removeEventListener('focusin', onFocus);
      el.removeEventListener('focusout', onBlur);
    };
  }, [memory]);

  // A new message: your own takes you to the newest; Claude's is followed
  // only if you were there.
  const last = item.thread.at(-1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the thread grows
  useLayoutEffect(() => {
    const grew = memory.seen >= 0 && item.thread.length > memory.seen;
    memory.seen = item.thread.length;
    if (grew && last?.author === 'human') memory.pinned = true;
    place.current();
  }, [item.thread.length]);

  return (
    <div ref={ref} className="conversation">
      <div>{children}</div>
    </div>
  );
}

const moreKey = (sessionId: string, itemId: string) =>
  `asyncPrompts.details.${sessionId}.${itemId}`;

/**
 * The always-shown part under the title: what this is and what is true now,
 * then the agent's suggestion and what the answer sets in motion. Everything
 * needed to understand and decide lives here, not behind a click.
 */
function Summary({ item }: { item: ItemView }) {
  if (!item.background && !item.recommendation && !item.impact) return null;
  return (
    <>
      {item.background && (
        <p className="card__background">
          <Inline source={item.background} />
        </p>
      )}
      {(item.recommendation || item.impact) && (
        <dl className="card__lines">
          {item.recommendation && (
            <div>
              <dt>{agentName(item)} suggests</dt>
              <dd>
                <Inline source={item.recommendation} />
              </dd>
            </div>
          )}
          {item.impact && (
            <div>
              <dt>{item.kind === 'suggestion' ? 'If approved' : 'After you answer'}</dt>
              <dd>
                <Inline source={item.impact} />
              </dd>
            </div>
          )}
        </dl>
      )}
    </>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The folded part: evidence (body, images) and every other related fact the
 * agent noticed. The toggle says what is inside. Open state is remembered
 * per card for this tab.
 */
function More({ item }: { item: ItemView }) {
  const { sessionId } = useSession();
  const id = useId();
  const key = moreKey(sessionId, item.id);
  const [open, setOpen] = useState(() => sessionStorage.getItem(key) === '1');
  const images = item.thread[0]?.attachments;
  const facts = item.otherFacts ?? [];
  const evidence = Boolean(item.body || images?.length);
  if (!evidence && !facts.length) return null;
  const contents = [evidence && 'evidence', facts.length && plural(facts.length, 'other fact')]
    .filter(Boolean)
    .join(', ');

  const toggle = () => {
    setOpen(!open);
    if (open) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, '1');
  };

  return (
    <div className="details">
      <button
        type="button"
        className="details__toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
      >
        <ChevronIcon />
        {open ? 'Less' : `More: ${contents}`}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="details" id={id} className="details__body" {...COLLAPSE}>
            {item.body && <Prose className="card__body" source={item.body} />}
            <Attachments files={images} />
            {facts.length > 0 && (
              <section className="facts" aria-label="Other things Claude noticed">
                <h4 className="facts__head">Other things Claude noticed</h4>
                <ul>
                  {facts.map((fact) => (
                    <li key={fact}>
                      <Inline source={fact} />
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** A plain text reply while Claude is still working on the last one. */
function FollowUp({
  agent,
  draft,
  action,
  focusCarry,
  onSend,
  onCancel,
}: {
  agent: string;
  draft: DraftHandle;
  action: Action;
  focusCarry: FocusCarry;
  onSend: () => void;
  onCancel: () => void;
}) {
  const ref = useCarriedFocus(focusCarry);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keyboard shortcut for the field inside
    <div className="followup__in answer" onKeyDown={onSendShortcut(onSend)}>
      <div className="note">
        <PencilIcon />
        <AutoTextarea
          ref={ref}
          rows={1}
          value={draft.value.text ?? ''}
          placeholder="Add to what you sent"
          aria-label={`Message for ${agent}`}
          onChange={(e) => draft.update({ text: e.target.value })}
        />
      </div>
      <ActionAlert action={action} />
      <div className="answer__foot">
        <DraftBadge draft={draft} />
        <span className="answer__actions">
          <button
            type="button"
            className="btn btn--quiet"
            disabled={action.busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <SendHint />
          <button
            type="button"
            className="btn btn--primary"
            disabled={action.busy}
            onClick={onSend}
          >
            Send message
          </button>
        </span>
      </div>
    </div>
  );
}

/** A settled item: one ledger line with its outcome, and a way back. */
export function ResolvedRow({ item, epoch }: { item: ItemView; epoch: string }) {
  const { client } = useSession();
  const action = useAction();
  const titleId = useId();
  const resolution = item.resolution;
  const summary = resolution.state === 'resolved' ? resolution.summary : undefined;
  const at = resolution.state === 'resolved' ? resolution.at : item.updatedAt;
  const last = item.thread.at(-1);
  const status =
    resolution.state === 'resolved' && resolution.outcome === 'withdrawn'
      ? 'Withdrawn by OMP'
      : last?.delivery === 'delivered'
        ? 'Recorded by OMP'
        : last?.delivery === 'pushed'
          ? 'Saved. OMP receipt unconfirmed'
          : 'Saved. Waiting for OMP';

  return (
    <motion.article
      layout
      layoutId={cardLayoutId(item.id)}
      layoutDependency={epoch}
      className="card card--resolved"
      aria-labelledby={titleId}
    >
      <motion.div
        layout="position"
        layoutDependency={epoch}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ opacity: ARRIVE }}
      >
        <div className="resolved__row">
          <span className="resolved__check" aria-hidden="true">
            <CheckIcon size={12} />
          </span>
          <div className="resolved__text">
            <ShownTitle item={item} id={titleId} />
            {isOmp(item) ? (
              <p>{status}</p>
            ) : summary ? (
              <Inline as="p" source={summary} />
            ) : (
              <p>Resolved</p>
            )}
          </div>
          {/* Settled: no "P–" placeholder here. */}
          <PriorityTag item={item} empty={false} />
          <span className="resolved__when">{clock(at)}</span>
          {!isOmp(item) && (
            <button
              type="button"
              className="btn btn--quiet btn--sm"
              disabled={action.busy}
              onClick={() =>
                void action.run(
                  (clientId) => client.resolve(item.id, 'reopen', undefined, clientId),
                  { key: 'reopen' },
                )
              }
            >
              Reopen
            </button>
          )}
        </div>
        <ActionAlert action={action} />
      </motion.div>
    </motion.article>
  );
}
