'use client';

import { useEffect, useRef, useState } from 'react';

export type HistoryMode = 'push' | 'replace';

/**
 * What a search commit does with the history. One search is one history entry: its first commit pushes and later
 * commits replace that entry, but only once the push has reached the URL. Next's router applies the LAST
 * navigation of a burst: a replace issued while the previous push is still rendering supersedes the push and
 * overwrites the entry BEFORE the search (the list itself), so Back would skip the list (the flaky BUG-03 test, on
 * a busy machine). Pushing again instead would leave two entries when both land. So a commit made while the push
 * is in flight waits, and is applied as a replace as soon as the push lands.
 */
export function searchCommitMode(inSearch: boolean, entryLanded: boolean): HistoryMode | 'wait' {
  if (!inSearch) return 'push';
  return entryLanded ? 'replace' : 'wait';
}

/**
 * A list page's search box bound to the URL's `q` (CU5.5 / TL1.4: "in the URL, back button works").
 *
 * - Typing is debounced into the URL; see `searchCommitMode` for push vs replace. Leaving the box, another filter or
 *   Back/Forward starts a new search.
 * - Back/Forward (any URL change that isn't one of this search's own commits) puts the URL's `q` back in the box.
 * - `reset` (Clear filters) cancels a pending commit, so a commit made from filters captured before
 *   the clear can't put them back (the customer-list flake).
 */
export function useUrlSearch(
  urlQ: string,
  commit: (q: string, mode: HistoryMode) => void,
  debounceMs: number,
) {
  const [value, setValue] = useState(urlQ);
  // The URL value last seen, and this search's own commits (to tell its own URL changes apart).
  const [seenQ, setSeenQ] = useState(urlQ);
  const [own, setOwn] = useState<readonly string[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const inSearch = useRef(false);
  const entryLanded = useRef(false);
  /** The latest search typed while this search's push was still in flight (applied when it lands). */
  const queued = useRef<string | null>(null);
  const ownRef = useRef<readonly string[]>([]);
  const commitRef = useRef(commit);
  const urlQRef = useRef(urlQ);
  useEffect(() => {
    commitRef.current = commit;
    urlQRef.current = urlQ;
  });
  useEffect(() => () => window.clearTimeout(timer.current), []);

  if (urlQ !== seenQ) {
    setSeenQ(urlQ);
    if (!own.includes(urlQ)) {
      // Back/Forward, a link or Clear filters: show the URL's search.
      setOwn([]);
      setValue(urlQ);
    }
  }
  const send = (q: string, mode: HistoryMode) => {
    ownRef.current = [...ownRef.current, q];
    setOwn(ownRef.current);
    commitRef.current(q, mode);
  };
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });
  useEffect(() => {
    // One of this search's commits reached the URL: its history entry exists (a search typed meanwhile now
    // replaces it, even if the box was left in between). Anything else ends the search.
    if (ownRef.current.includes(urlQ)) {
      entryLanded.current = true;
      const next = queued.current;
      queued.current = null;
      if (next !== null && next !== urlQ) sendRef.current(next, 'replace');
    } else {
      inSearch.current = false;
      entryLanded.current = false;
      queued.current = null;
      ownRef.current = [];
    }
  }, [urlQ]);

  const cancel = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  };

  const onChange = (next: string) => {
    setValue(next);
    cancel();
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      const q = next.trim();
      const mode = searchCommitMode(inSearch.current, entryLanded.current);
      if (mode === 'wait') {
        queued.current = q;
        return;
      }
      if (q === urlQRef.current) return;
      if (mode === 'push') {
        ownRef.current = [];
        entryLanded.current = false;
        queued.current = null;
      }
      inSearch.current = true;
      sendRef.current(q, mode);
    }, debounceMs);
  };

  return {
    value,
    onChange,
    /** Leaving the box ends this search: the next one gets its own history entry. */
    onBlur: () => {
      inSearch.current = false;
    },
    /** Set the box without committing (Clear filters), cancelling any pending commit. */
    reset: (next = '') => {
      cancel();
      queued.current = null;
      inSearch.current = false;
      setValue(next);
    },
  };
}
