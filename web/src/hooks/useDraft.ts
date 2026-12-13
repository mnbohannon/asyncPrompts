import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearDraft,
  type Draft,
  isEmptyDraft as isEmpty,
  loadDraft,
  saveDraft,
} from '../lib/drafts';

export type DraftStatus = 'idle' | 'saving' | 'saved';

const SAVE_DELAY_MS = 400;

export interface DraftHandle {
  value: Draft;
  status: DraftStatus;
  update: (patch: Draft) => void;
  clearSentText: () => void;
  clear: () => void;
}

/**
 * One card's unsent input, mirrored to localStorage. Saves are debounced, and
 * flushed on unmount so nothing typed in the last few hundred ms is lost.
 */
export function useDraft(sessionId: string, itemId: string): DraftHandle {
  const [value, setValue] = useState<Draft>(() => loadDraft(sessionId, itemId));
  const [status, setStatus] = useState<DraftStatus>(() => (isEmpty(value) ? 'idle' : 'saved'));
  const latest = useRef(value);
  const dirty = useRef(false);

  const update = useCallback((patch: Draft) => {
    dirty.current = true;
    setValue((prev) => {
      const next = { ...prev, ...patch };
      latest.current = next;
      return next;
    });
  }, []);

  // A live reply can reopen the composer before the HTTP response arrives.
  const clearSentText = () => {
    if (latest.current === value) update({ text: '' });
  };

  const clear = useCallback(() => {
    dirty.current = false;
    latest.current = {};
    setValue({});
    setStatus('idle');
    clearDraft(sessionId, itemId);
  }, [sessionId, itemId]);

  useEffect(() => {
    if (!dirty.current) return;
    if (isEmpty(value)) {
      saveDraft(sessionId, itemId, value);
      dirty.current = false;
      setStatus('idle');
      return;
    }
    setStatus('saving');
    const timer = window.setTimeout(() => {
      saveDraft(sessionId, itemId, value);
      dirty.current = false;
      setStatus('saved');
    }, SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [value, sessionId, itemId]);

  useEffect(
    () => () => {
      if (dirty.current) saveDraft(sessionId, itemId, latest.current);
    },
    [sessionId, itemId],
  );

  return { value, status, update, clearSentText, clear };
}
