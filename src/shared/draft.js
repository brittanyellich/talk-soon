// A letter that isn't sealed yet, kept in this browser so leaving the page
// doesn't lose it. There's one for the whole browser, only for whoever wrote it.
// The words never go to our server.
const DRAFT = "talksoon.draft";
const WEEK = 7 * 24 * 60 * 60_000;

// `id` belongs to the letter, so two tabs can tell if they're writing the same one.
export const newDraft = () => ({ id: crypto.randomUUID(), text: "", choice: "1y", custom: "" });

// `storage` gives the browser's storage. Just asking for it can fail.
export function createDrafts({ storage, now }) {
  // Letters this tab has seen saved. If one is gone, it was sealed, cleared or
  // deleted, maybe in another tab, so it's never saved again.
  const seen = new Set();
  function remove() {
    try {
      storage().removeItem(DRAFT);
    } catch {
      // Storage is blocked, so nothing could be kept there either.
    }
  }
  const good = (kept) =>
    ["did", "id", "text", "choice", "custom"].every((name) => typeof kept?.[name] === "string") &&
    !!kept.text.trim() && Number.isFinite(kept.at) && kept.at <= now();
  // Deletes anything too old, dated in the future or unreadable.
  function read() {
    let kept;
    try {
      const saved = storage().getItem(DRAFT);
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
  // Leaves a different letter alone, because another tab is writing that one.
  function removeLetter(id) {
    seen.add(id);
    if (read()?.id === id) remove();
  }

  return {
    tidy: () => void read(),
    remove,
    removeLetter,
    // For someone who's just signed in. Another person's is deleted, not shown.
    find(did) {
      const kept = read();
      if (!kept) return null;
      if (kept.did !== did) return remove(), null;
      const { id, text, choice, custom } = kept;
      seen.add(id);
      return { id, text, choice, custom };
    },
    // Only for something they just typed or picked. It never replaces another letter.
    save(did, { id, text, choice, custom }) {
      const kept = read();
      if (kept ? kept.id !== id || kept.did !== did : seen.has(id)) return;
      try {
        storage().setItem(DRAFT, JSON.stringify({ did, id, text, choice, custom, at: now() }));
        seen.add(id);
      } catch {
        // Full or blocked. `isSaved` says so.
      }
    },
    has: (did) => read()?.did === did,
    // What's really there now, so the page never says it's saved when it isn't.
    isSaved(did, { id, text, choice, custom }) {
      const kept = read();
      return kept?.did === did && kept.id === id && kept.text === text && kept.choice === choice && (choice !== "custom" || kept.custom === custom);
    },
  };
}

// True for a change another tab made to the draft, or to everything.
export const isAboutDraft = ({ key }) => key === DRAFT || key === null;
