import {
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { agentName, type HumanReply, type ItemView, isOmp } from '../api/types';
import type { Action } from '../hooks/useAction';
import type { DraftHandle } from '../hooks/useDraft';
import { useKept } from '../hooks/useKept';
import { clock, cx, isMac, SEND_HINT } from '../lib/format';
import { useSession } from '../session';
import { AutoTextarea } from './AutoTextarea';
import { CheckIcon, ChevronIcon, PencilIcon } from './Icons';
import { VERDICT } from './Thread';

/** Marks "Other" as selected inside a draft's choices. Never a valid option id (ids can't start with "_"). */
export const OTHER = '__other';

/**
 * Carries keyboard focus across a card changing section: the old composer
 * notes that it had focus as it unmounts, the new one takes it back.
 */
export interface FocusCarry {
  current: boolean;
  /** Set while the card's own request is in flight: sending is not a reason to keep focus. */
  muted: boolean;
}

export function useCarriedFocus(carry: FocusCarry) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    // Never take focus from something the human is using elsewhere. (The
    // card is the list's article, or the full-screen sheet.)
    const active = document.activeElement;
    const free = !active || active === document.body || el?.closest('.card')?.contains(active);
    if (carry.current && el && free) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
    carry.current = false;
    return () => {
      carry.current = !carry.muted && el !== null && document.activeElement === el;
    };
  }, [carry]);
  return ref;
}

export const onSendShortcut = (send: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    send();
  }
};

export function SendHint() {
  return (
    <kbd className="hint" title={`Send with ${isMac ? 'Command' : 'Control'} + Enter`}>
      {SEND_HINT}
    </kbd>
  );
}

export function DraftBadge({ draft }: { draft: DraftHandle }) {
  return (
    <span className="draft" data-state={draft.status}>
      <CheckIcon size={12} />
      <span>{draft.status === 'saving' ? 'Saving draft' : 'Draft saved'}</span>
    </span>
  );
}

export function ActionAlert({ action }: { action: Action }) {
  if (!action.error) return null;
  return (
    <p className="alert" role="alert" data-tone={action.error.tone}>
      {action.error.text}
    </p>
  );
}

interface NoteProps {
  draft: DraftHandle;
  placeholder: string;
  label: string;
  inputRef?: Ref<HTMLTextAreaElement> | undefined;
}

function Note({ draft, placeholder, label, inputRef }: NoteProps) {
  return (
    <div className="note">
      <PencilIcon />
      <AutoTextarea
        ref={inputRef}
        rows={1}
        value={draft.value.text ?? ''}
        placeholder={placeholder}
        aria-label={label}
        onChange={(e) => draft.update({ text: e.target.value })}
      />
    </div>
  );
}

const hiddenKey = (sessionId: string, itemId: string) =>
  `asyncPrompts.optionsHidden.${sessionId}.${itemId}`;

/**
 * A long option list folded to one line, so the conversation above gets the
 * room. Remembered per card for this tab, for the options as they were when
 * hidden: when Claude changes them, they show again, so nothing new is hidden.
 */
function useHiddenOptions(sessionId: string, itemId: string, version: number) {
  const key = hiddenKey(sessionId, itemId);
  const [hiddenAt, setHiddenAt] = useState(() => Number(sessionStorage.getItem(key)) || null);
  const hidden = hiddenAt === version;
  const setHidden = (next: boolean) => {
    if (next) sessionStorage.setItem(key, String(version));
    else sessionStorage.removeItem(key);
    setHiddenAt(next ? version : null);
  };
  return [hidden, setHidden] as const;
}

export interface ComposerProps {
  item: ItemView;
  draft: DraftHandle;
  action: Action;
  focusCarry: FocusCarry;
}

/** The input that fits the card's kind. Every kind can also send plain text. */
export function Composer({ item, draft, action, focusCarry }: ComposerProps) {
  const { client, sessionId } = useSession();
  const omp = isOmp(item);
  const agent = agentName(item);
  const textRef = useCarriedFocus(focusCarry);
  const otherRef = useRef<HTMLInputElement>(null);
  const firstChoiceRef = useRef<HTMLInputElement>(null);
  const [nudged, setNudged] = useState(false);
  const optionsId = useId();
  const [optionsHidden, setOptionsHidden] = useHiddenOptions(
    sessionId,
    item.id,
    item.optionsVersion,
  );
  // Something to focus once hidden options are shown again.
  const revealFocus = useRef<(() => HTMLElement | null) | null>(null);
  useEffect(() => {
    if (optionsHidden || !revealFocus.current) return;
    revealFocus.current()?.focus();
    revealFocus.current = null;
  }, [optionsHidden]);

  const text = (draft.value.text ?? '').trim();
  const options = item.options ?? [];
  const isChoice = item.kind === 'single_choice' || item.kind === 'multi_choice';
  const multi = item.kind === 'multi_choice';
  const started = item.thread.length > 1;
  const revision = item.thread[0]?.id;

  // Picks are only valid for the options they were made against. If Claude
  // changed the options since (even while this tab was closed), drop them and
  // say so, rather than sending a pick whose label may now mean something else.
  const pickedAt = draft.value.optionsVersion;
  const stale =
    (draft.value.choices?.length ?? 0) > 0 &&
    pickedAt !== undefined &&
    pickedAt !== item.optionsVersion;
  // Kept across the card opening or closing full screen.
  const [optionsChanged, setOptionsChanged] = useKept('optionsChanged', () => false);
  const conflict = action.error?.tone === 'conflict';
  const { update } = draft;
  useEffect(() => {
    if (stale) setOptionsChanged(true);
    if (stale || conflict) update({ choices: [], optionsVersion: undefined });
  }, [stale, conflict, update, setOptionsChanged]);

  // A draft can outlive an option the agent has since removed.
  const known = new Set(options.map((o) => o.id));
  const picked = (stale ? [] : (draft.value.choices ?? [])).filter((id) =>
    id === OTHER ? Boolean(item.allowOther) : known.has(id),
  );
  // Options you picked in an earlier answer: still pickable, shown as answered,
  // so the ones left to decide stand out (Claude may also narrow the list).
  const answered = new Set(
    item.thread.flatMap((m) => (m.author === 'human' ? (m.choices ?? []).map((c) => c.id) : [])),
  );
  const otherOn = picked.includes(OTHER);
  const other = otherOn ? (draft.value.other ?? '').trim() : '';
  const choiceIds = picked.filter((id) => id !== OTHER);
  const hasPick = choiceIds.length > 0 || other.length > 0;

  const nudge = (focus?: HTMLElement | null) => {
    setNudged(true);
    focus?.focus();
  };
  // Points at an option: shows the list first if you had hidden it.
  const nudgeOption = (target: () => HTMLElement | null) => {
    if (!optionsHidden) return nudge(target());
    setNudged(true);
    revealFocus.current = target;
    setOptionsHidden(false);
  };

  // The answer names the version of the card it was written against: if
  // Claude rewrote the card meanwhile, the server refuses it (409).
  const submit = (reply: HumanReply) =>
    action.run((clientId) => client.reply(item.id, { ...reply, revision }, clientId), {
      onSuccess: omp && !reply.choices && !reply.other ? draft.clearSentText : draft.clear,
      key: JSON.stringify({ revision, reply }),
    });

  const withText = (reply: HumanReply): HumanReply => (text ? { ...reply, text } : reply);

  const sendText = () => {
    if (!text) return nudge(textRef.current);
    void submit({ text });
  };

  const sendChoice = () => {
    if (otherOn && !other && choiceIds.length === 0) return nudgeOption(() => otherRef.current);
    if (!hasPick) return text ? void submit({ text }) : nudgeOption(() => firstChoiceRef.current);
    const reply: HumanReply = withText({});
    if (choiceIds.length) {
      reply.choices = choiceIds;
      reply.optionsVersion = pickedAt ?? item.optionsVersion;
    }
    if (other) reply.other = other;
    void submit(reply);
  };

  const sendVerdict = (verdict: NonNullable<HumanReply['verdict']>) =>
    void submit(withText({ verdict }));

  const toggle = (id: string, on: boolean) => {
    if (action.error) action.dismiss();
    setOptionsChanged(false);
    const optionsVersion = item.optionsVersion;
    if (multi) {
      draft.update({
        choices: on ? [...picked, id] : picked.filter((c) => c !== id),
        optionsVersion,
      });
    } else if (on) {
      draft.update({ choices: [id], optionsVersion });
    }
  };
  // A radio can't be unchecked by the browser: clicking the picked option
  // again (or Space on it, which fires no click once checked) clears it. A click that picks a new one (mouse or
  // arrow keys) sees the pick from before it, so it never clears.
  const unpick = (id: string) => {
    if (multi || !picked.includes(id)) return;
    if (action.error) action.dismiss();
    draft.update({ choices: [], optionsVersion: undefined });
  };

  let fields: ReactNode;
  let actions: ReactNode;
  let primary: () => void;

  if (item.kind === 'question') {
    primary = sendText;
    const field = item.form?.fields.length === 1 ? item.form.fields[0] : undefined;
    const textAnswer = field?.kind === 'long_text' || field?.kind === 'short_text';
    const submitAnswer = () => {
      if (!text || !revision || !field) return nudge(textRef.current);
      void action.run(
        (clientId) => client.submitText(item.id, revision, field.id, text, clientId),
        {
          key: JSON.stringify({ revision, answer: text }),
          onSuccess: draft.clear,
          serverText: true,
        },
      );
    };
    fields = (
      <AutoTextarea
        ref={textRef}
        className="field"
        rows={3}
        value={draft.value.text ?? ''}
        placeholder={started && !textAnswer ? `Reply to ${agent}` : 'Write your answer'}
        aria-label={started && !textAnswer ? `Reply to ${agent}` : 'Your answer'}
        onChange={(e) => draft.update({ text: e.target.value })}
      />
    );
    actions = (
      <>
        <SendHint />
        {textAnswer ? (
          <>
            <button
              type="button"
              className="btn btn--quiet"
              disabled={action.busy}
              onClick={sendText}
            >
              Send reply
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={action.busy}
              onClick={submitAnswer}
            >
              Send answer
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary"
            disabled={action.busy}
            onClick={primary}
          >
            {started || omp ? 'Send reply' : 'Send answer'}
          </button>
        )}
      </>
    );
  } else if (isChoice) {
    primary = sendChoice;
    const type = multi ? 'checkbox' : 'radio';
    const optClass = cx('opt', multi && 'opt--check');
    const count = options.length;
    const pickedText = [
      ...options.filter((o) => choiceIds.includes(o.id)).map((o) => o.label),
      ...(otherOn ? [other ? `Other: “${other}”` : 'Other'] : []),
    ].join(', ');
    fields = (
      <>
        <button
          type="button"
          className="opts__toggle"
          aria-expanded={!optionsHidden}
          aria-controls={optionsHidden ? undefined : optionsId}
          onClick={() => setOptionsHidden(!optionsHidden)}
        >
          <ChevronIcon />
          {optionsHidden ? (
            <>
              <span className="opts__count">{count} options</span>{' '}
              <span className="opts__picked">
                · {pickedText ? `Picked: ${pickedText}` : 'Nothing picked'}
              </span>
            </>
          ) : (
            'Hide options'
          )}
        </button>
        {!optionsHidden && (
          <fieldset className="opts" id={optionsId}>
            <legend className="sr">{multi ? 'Pick any that apply' : 'Pick one'}</legend>
            {options.map((option, index) => (
              <label
                className={cx(optClass, answered.has(option.id) && 'opt--answered')}
                key={option.id}
              >
                <input
                  ref={index === 0 ? firstChoiceRef : undefined}
                  className="opt__input"
                  type={type}
                  name={`choice-${item.id}`}
                  checked={picked.includes(option.id)}
                  onChange={(e) => toggle(option.id, e.target.checked)}
                  onClick={() => unpick(option.id)}
                  onKeyDown={(e) => {
                    if (e.key === ' ' && !multi && picked.includes(option.id)) {
                      e.preventDefault();
                      unpick(option.id);
                    }
                  }}
                />
                <span className="opt__mark" aria-hidden="true" />
                <span className="opt__text">
                  <span className="opt__label">
                    {option.label}
                    {answered.has(option.id) && <span className="opt__answered"> ✓ answered</span>}
                  </span>
                  {option.description && <span className="opt__hint">{option.description}</span>}
                </span>
              </label>
            ))}
            {item.allowOther && (
              <div className={cx(optClass, 'opt--other')}>
                <input
                  className="opt__input"
                  id={`other-${item.id}`}
                  type={type}
                  name={`choice-${item.id}`}
                  checked={otherOn}
                  onChange={(e) => {
                    toggle(OTHER, e.target.checked);
                    if (e.target.checked) otherRef.current?.focus();
                  }}
                  onClick={() => unpick(OTHER)}
                  onKeyDown={(e) => {
                    if (e.key === ' ' && !multi && picked.includes(OTHER)) {
                      e.preventDefault();
                      unpick(OTHER);
                    }
                  }}
                />
                <span className="opt__mark" aria-hidden="true" />
                <span className="opt__text">
                  <label className="opt__label" htmlFor={`other-${item.id}`}>
                    Other
                  </label>
                  <input
                    ref={otherRef}
                    className="opt__other"
                    type="text"
                    value={draft.value.other ?? ''}
                    placeholder="Something else"
                    aria-label="Other answer"
                    // Selecting "Other" on focus would trap Tab: tabbing past it
                    // to Send would silently replace the human's pick.
                    onClick={() => {
                      if (!otherOn) toggle(OTHER, true);
                    }}
                    onChange={(e) => {
                      draft.update({ other: e.target.value });
                      if (e.target.value.trim() && !otherOn) toggle(OTHER, true);
                    }}
                  />
                </span>
              </div>
            )}
          </fieldset>
        )}
        <Note
          draft={draft}
          inputRef={textRef}
          label={`Note for ${agent}`}
          placeholder={`Add a note for ${agent} (optional)`}
        />
      </>
    );
    actions = (
      <>
        {omp && hasPick && text && (
          <button
            type="button"
            className="btn btn--quiet"
            disabled={action.busy}
            onClick={sendText}
          >
            Send reply only
          </button>
        )}
        <SendHint />
        <button type="button" className="btn btn--primary" disabled={action.busy} onClick={primary}>
          {!hasPick && text ? 'Send reply' : multi ? 'Send choices' : 'Send choice'}
        </button>
      </>
    );
  } else if (item.kind === 'suggestion') {
    // ⌘↵ never approves: "No, don't do this" + ⌘↵ must not mean yes.
    primary = sendText;
    const lastVerdict = item.thread.findLast((m) => m.author === 'human' && m.verdict);
    fields = (
      <>
        {lastVerdict?.verdict && (
          <p className="lastanswer">
            Your last answer: {VERDICT[lastVerdict.verdict].label} · {clock(lastVerdict.at)}
          </p>
        )}
        <Note
          draft={draft}
          inputRef={textRef}
          label="Comment for Claude"
          placeholder="Add a comment (optional)"
        />
      </>
    );
    actions = (
      <>
        <SendHint />
        <button type="button" className="btn btn--quiet" disabled={action.busy} onClick={sendText}>
          Send comment only
        </button>
        <button
          type="button"
          className="btn btn--outline btn--danger"
          disabled={action.busy}
          onClick={() => sendVerdict('reject')}
        >
          Reject
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={action.busy}
          onClick={() => sendVerdict('approve')}
        >
          Approve
        </button>
      </>
    );
  } else {
    primary = () => sendVerdict('acknowledge');
    fields = (
      <Note
        draft={draft}
        inputRef={textRef}
        label="Comment for Claude"
        placeholder="Add a comment (optional)"
      />
    );
    actions = (
      <>
        <button type="button" className="btn btn--quiet" disabled={action.busy} onClick={sendText}>
          Send comment
        </button>
        <SendHint />
        <button type="button" className="btn btn--primary" disabled={action.busy} onClick={primary}>
          Acknowledge
        </button>
      </>
    );
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keyboard shortcut for the fields inside
    <div
      className={cx('answer', nudged && 'is-nudge')}
      onAnimationEnd={() => setNudged(false)}
      onKeyDown={onSendShortcut(primary)}
    >
      {fields}
      {optionsChanged && isChoice && !action.error && (
        <p className="alert" role="alert" data-tone="conflict">
          {agent} changed the options since you picked. Review them and choose again.
        </p>
      )}
      <ActionAlert action={action} />
      <div className="answer__foot">
        <DraftBadge draft={draft} />
        <span className="answer__actions">{actions}</span>
      </div>
    </div>
  );
}
