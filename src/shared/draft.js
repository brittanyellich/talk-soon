// A letter that isn't sealed yet, kept in this browser so leaving the page
// doesn't lose it. There's one for the whole browser, only for whoever wrote it.
// The words never go to our server.
const DRAFT = "talksoon.draft";
const DAY = 24 * 60 * 60_000;
const WEEK = 7 * DAY;

// `id` belongs to the letter, so two tabs can tell if they're writing the same one.
export const newDraft = () => ({ id: crypto.randomUUID(), text: "", choice: "1y", custom: "" });

// `storage` gives the browser's storage. Just asking for it can fail.
export function createDrafts({ storage, now }) {
  // Letters this tab has seen saved, and exactly what it last saw of each. If one
  // is gone, it was sealed, cleared or deleted, maybe in another tab, so it's
  // never saved again. If it's different, another tab has newer words.
  const seen = new Map();
  const raw = () => storage().getItem(DRAFT);
  const isLatest = (id) => seen.get(id) === raw();
  function remove() {
    try {
      storage().removeItem(DRAFT);
    } catch {
      // Storage is blocked, so nothing could be kept there either.
    }
  }
  const good = (kept) =>
    ["did", "id", "text", "choice", "custom"].every((name) => typeof kept?.[name] === "string") &&
    !!kept.text.trim() && Number.isFinite(kept.at) &&
    // Tabs can disagree by a moment, and clocks get corrected.
    kept.at - now() <= DAY;
  // Deletes anything too old, dated far ahead or unreadable.
  function read() {
    let kept;
    try {
      const saved = raw();
      if (saved == null) return null;
      kept = JSON.parse(saved);
    } catch {
      // Blocked or unreadable.
    }
    if (good(kept)) {
      if (now() - kept.at <= WEEK) return kept;
      seen.delete(kept.id); // Only old, so it can be saved again.
    }
    remove();
    return null;
  }

  return {
    tidy: () => void read(),
    remove,
    // For a letter that's sealed or cleared. Leaves a different letter, or newer
    // words in this one, because another tab wrote those.
    removeLetter(id) {
      if (read()?.id === id && isLatest(id)) remove();
      if (!seen.has(id)) seen.set(id, null);
    },
    // For someone who's just signed in. Another person's is deleted, not shown.
    find(did) {
      const kept = read();
      if (!kept) return null;
      if (kept.did !== did) return remove(), null;
      const { id, text, choice, custom } = kept;
      seen.set(id, raw());
      return { id, text, choice, custom };
    },
    // Only for something they just typed or picked. It never replaces another
    // letter, or newer words in this one.
    save(did, { id, text, choice, custom }) {
      const kept = read();
      if (kept ? kept.id !== id || kept.did !== did || !isLatest(id) : seen.has(id)) return;
      try {
        const saving = JSON.stringify({ did, id, text, choice, custom, at: now() });
        storage().setItem(DRAFT, saving);
        seen.set(id, saving);
      } catch {
        // Full or blocked. `isSaved` says so.
      }
    },
    has: (did) => read()?.did === did,
    // What's really there now, so the page never says it's saved when it isn't.
    isSaved(did, { id, text, choice, custom }) {
      const kept = read();
      const same = kept?.did === did && kept.id === id && kept.text === text && kept.choice === choice && (choice !== "custom" || kept.custom === custom);
      if (same) seen.set(id, raw()); // Whichever tab saved it, this one has it all.
      return same;
    },
  };
}

// True for a change another tab made to the draft, or to everything.
export const isAboutDraft = ({ key }) => key === DRAFT || key === null;
