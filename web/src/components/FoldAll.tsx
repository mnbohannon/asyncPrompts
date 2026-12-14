import { type FoldSection, foldSection, useSectionFolds } from '../lib/folds';
import { ChevronIcon } from './Icons';

/** A section's "Fold all" / "Unfold all": folds every card it shows, or opens them all. */
export function FoldAll({ section, label }: { section: FoldSection; label: string }) {
  const { shown, open } = useSectionFolds(section);
  if (shown === 0) return null;
  const fold = open > 0;
  return (
    <button
      type="button"
      className="sec__fold"
      data-fold={fold ? 'fold' : 'unfold'}
      aria-label={`${fold ? 'Fold' : 'Unfold'} all cards in ${label}`}
      onClick={() => foldSection(section, fold)}
    >
      {fold ? 'Fold all' : 'Unfold all'}
      <span className="sec__fold-chev">
        <ChevronIcon />
      </span>
    </button>
  );
}
