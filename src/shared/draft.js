// A letter that isn't finished yet, kept in this browser so leaving the page
// doesn't lose it. There's one of each kind for the whole browser, only for
// whoever wrote it. The words never go to our server.
// A new letter, with when it should open.
const NEW = {
  key: "talksoon.draft",
  blank: { choice: "1y", custom: "" },
  // The date box only counts if they chose to pick a date.
  same: (a, b) => a.choice === b.choice && (b.choice !== "custom" || a.custom === b.custom),
};
// A past letter they're adding, with its dates.
export const PAST = {
  key: "talksoon.past",
  blank: { delivered: "", wrote: "" },
  same: (a, b) => a.delivered === b.delivered && a.wrote === b.wrote,
};
const DAY = 24 * 60 * 60_000;
const WEEK = 7 * DAY;

// `id` belongs to the letter, so two tabs can tell if they're writing the same one.
export const newDraft = ({ blank } = NEW) => ({ id: crypto.randomUUID(), text: "", ...blank });

// `storage` gives the browser's storage. Just asking for it can fail.
export function createDrafts({ storage, now, kind = NEW }) {
  const names = ["id", "text", ...Object.keys(kind.blank)];
  // Only these parts, whatever else it comes with.
  const parts = (draft) => Object.fromEntries(names.map((name) => [name, draft[name]]));
  // Letters this tab has seen saved, and exactly what it last saw of each. If one
  // is gone, it was sealed, cleared or deleted, maybe in another tab, so it's
  // never saved again. If it's different, another tab has newer words. Null means
  // this tab is done with it, so its words aren't kept here either.
  const seen = new Map();
  const isLatest = (kept) => seen.get(kept.id) === kept.saved;
  function remove() {
    try {
      storage().removeItem(kind.key);
    } catch {
      // Storage is blocked, so nothing could be kept there either.
    }
  }
  const good = (kept) =>
    ["did", ...names].every((name) => typeof kept?.[name] === "string") &&
    !!kept.text.trim() && Number.isFinite(kept.at) &&
    // Tabs can disagree by a moment, and clocks get corrected.
    kept.at - now() <= DAY;
  // Deletes anything too old, dated far ahead or unreadable. `saved` is exactly
  // what was read. Reading it again could find another tab's newer words. Null
  // means there's nothing there, and undefined means we couldn't look.
  function read() {
    let saved, kept;
    try {
      saved = storage().getItem(kind.key);
    } catch {
      return undefined; // Blocked. There may be a letter there, so it stays.
    }
    if (saved == null) return null;
    try {
      kept = JSON.parse(saved);
    } catch {
      // Not ours, or damaged.
    }
    if (good(kept)) {
      if (now() - kept.at <= WEEK) return { ...kept, saved };
      seen.delete(kept.id); // Only old, so it can be saved again.
    }
    remove();
    return null;
  }

  // For signing out, or someone else signing in.
  function removeAll() {
    remove();
    for (const id of seen.keys()) seen.set(id, null);
  }

  return {
    tidy: () => void read(),
    remove: removeAll,
    // For a letter that's sealed or cleared. Leaves a different letter, or newer
    // words in this one, because another tab wrote those.
    removeLetter(id) {
      const kept = read();
      if (kept?.id === id && isLatest(kept)) remove();
      seen.set(id, null);
    },
    // For someone who's just signed in. Another person's is deleted, not shown.
    find(did) {
      const kept = read();
      if (!kept) return null;
      if (kept.did !== did) return removeAll(), null;
      seen.set(kept.id, kept.saved);
      return parts(kept);
    },
    // Only for something they just typed or picked. It never replaces another
    // letter, or newer words in this one.
    save(did, draft) {
      const { id } = draft;
      const kept = read();
      if (kept === undefined) return;
      if (kept ? kept.id !== id || kept.did !== did || !isLatest(kept) : seen.has(id)) return;
      try {
        const saving = JSON.stringify({ did, ...parts(draft), at: now() });
        storage().setItem(kind.key, saving);
        seen.set(id, saving);
      } catch {
        // Full or blocked. `isSaved` says so.
      }
    },
    has: (did) => read()?.did === did,
    // What's really there now, so the page never says it's saved when it isn't.
    isSaved(did, draft) {
      const kept = read();
      const same = kept?.did === did && kept.id === draft.id && kept.text === draft.text && kind.same(kept, draft);
      if (same) seen.set(draft.id, kept.saved); // Whichever tab saved it, this one has it all.
      return same;
    },
  };
}

// True for a change another tab made to either kind, or to everything.
export const isAboutDraft = ({ key }) => [NEW.key, PAST.key, null].includes(key);
