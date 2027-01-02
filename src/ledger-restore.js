// The ledger's side of restoring the office from an older copy. It remembers how
// far a restore is, because the office is about to be replaced. restore.js has the
// other side, and the order of it all.
//
// Nothing starts one yet.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// How far back Cloudflare can go.
export const LONGEST_BACK = 30 * DAY;
// How long sending stays off afterwards, whatever anyone does.
export const SENDING_WAITS = DAY;
// How long a letter stays off that a restored office doesn't know.
export const KEEP_OFF_FOR = 365 * DAY;
// A sign-in token that was just used isn't in the copy. By now it has ended.
export const CLOSED_AT_LEAST = 5 * MINUTE;

// What the office can ask. It can carry a restore on, but never start one.
export const RESTORE_QUESTIONS = [
  "restoreState", "restorePending", "restoreDelete", "restoreNumber", "restoreTarget", "restoreMarked", "restoreAsking",
  "restoreJustBefore", "restoreIsBack", "restoreEmptied", "restoreReached", "restoreAllApplied", "restoreFinish", "lookSends", "lookAgain",
];

const stop = (why) => Object.assign(new Error(`The restore stopped: ${why}`), { stopped: true });
const isText = (value) => typeof value === "string" && value !== "";

export function createLedgerRestore({ db, now, keys, state, turn, numberOf, findEntries, entryFor, sendFor, versionOf, keyIsMissing, recordNow, switches }) {
  const unfinished = () => db.get("SELECT * FROM restores WHERE phase <> 'done'");
  // What only some phases can do, in one step. `restore` is the number of the
  // restore it's meant for, so a question from an earlier one changes nothing.
  const during = (restore, phases, work) =>
    db.together(() => {
      const one = unfinished();
      if (one?.restore !== restore || !phases.includes(one.phase)) throw stop("that isn't what comes next");
      // Then some of what people turned off couldn't be found.
      if (keyIsMissing()) throw stop("a key that made some entries is missing");
      return work(one);
    });
  const set = (one, values) => {
    const names = Object.keys(values);
    db.run(`UPDATE restores SET ${names.map((name) => `${name} = ?`).join(", ")} WHERE restore = ?`, ...Object.values(values), one.restore);
  };
  const newer = (a, b) => a[0] - b[0] || a[1] - b[1];
  const people = (did) => keys.map((key) => key.person(did));
  const allOff = () => {
    // A higher number, so an "on" from before that arrives late does nothing.
    for (const name of switches) turn(name, false, numberOf(name) + 1);
  };
  // Whether everyone on the list is deleted here, by that deletion or a newer one.
  const isDeleted = ({ people, version }) =>
    people.some((person) => {
      const entry = db.get("SELECT restore, count FROM entries WHERE person = ? AND item = '' AND kind = 'account'", person);
      return entry && newer(versionOf(entry), version) >= 0;
    });

  return {
    // Closes the site and turns everything off. `id` only ever works once. `to` is
    // the time to go back to, or "undo" for the last restore. This isn't a question
    // the office can ask: it comes from the ledger's own settings.
    beginRestore({ id, to }) {
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id ?? "")) throw new Error("Not a restore ID");
      return db.together(() => {
        if (db.get("SELECT 1 FROM restores WHERE id = ?", id)) return false;
        if (unfinished()) throw stop("another one isn't finished");
        if (!isText(db.get("SELECT office FROM state").office)) throw stop("the ledger has no office");
        if (keyIsMissing()) throw stop("a key that made some entries is missing");
        let undone = null;
        if (to === "undo") {
          undone = db.get("SELECT * FROM restores ORDER BY restore DESC LIMIT 1");
          if (!undone) throw stop("there's nothing to undo");
          if (undone.way_back_since < now() - LONGEST_BACK) throw stop("it's too late to undo that one");
        } else {
          if (!Number.isSafeInteger(to) || to >= now() || to < now() - LONGEST_BACK) throw stop("that time isn't in the last 30 days");
          // The office was being replaced then, so there's no telling what we'd get.
          if (db.get("SELECT 1 FROM restores WHERE started <= ? AND finished >= ?", to, to)) throw stop("another restore was going on then");
        }
        db.run("INSERT INTO restores (restore, id, back_to, undoes, phase, started, target) VALUES (?, ?, ?, ?, 'closing', ?, ?)",
          state().restore + 1, id, undone ? null : to, undone?.restore ?? null, now(), undone?.way_back ?? null);
        db.run("UPDATE state SET restoring = 1");
        allOff();
        return true;
      });
    },

    // What the office has to do next, or null. Never who is waiting to be deleted.
    restoreState() {
      const one = unfinished();
      if (!one) return null;
      const { pending, ...rest } = one;
      return rest;
    },

    // Everyone in the office who has asked to be deleted, with the number of each.
    // It's saved once. After a restart it has to be the same list.
    restorePending: (restore, list) =>
      during(restore, ["closing", "draining"], (one) => {
        const pending = JSON.stringify(list.map(({ did, version }) => ({ people: people(did), version }))
          .sort((a, b) => (a.people[0] < b.people[0] ? -1 : 1)));
        if (one.phase === "draining" && one.pending !== pending) throw stop("the unfinished deletions have changed");
        set(one, { phase: "draining", pending });
      }),

    // Finishes one of those, and nothing else.
    restoreDelete: (restore, { did, version }) =>
      during(restore, ["draining"], (one) => {
        const [person] = people(did);
        const thing = JSON.parse(one.pending).find((other) => other.people[0] === person && newer(other.version, version) === 0);
        if (!thing) throw stop("that deletion isn't on the list");
        // Saved directly: `record` is closed to everyone.
        if (!isDeleted(thing)) recordNow({ did, kind: "account", value: "deleted", version });
        if (!isDeleted(thing)) throw stop("a deletion couldn't be saved");
      }),

    // Everything after this belongs to the restored office. Answers that were on
    // their way have the old number, so they're too late.
    restoreNumber: (restore) =>
      during(restore, ["draining"], (one) => {
        if (!JSON.parse(one.pending).every(isDeleted)) throw stop("some deletions aren't finished");
        db.run("UPDATE sends SET status = 'unsure', saved = ? WHERE status = 'trying'", now());
        for (const table of ["entries", "sends", "closed"]) db.run(`UPDATE ${table} SET confirmed = NULL`);
        db.run("UPDATE state SET restore = ?", one.restore);
        set(one, { phase: "numbered", pending: null });
      }),

    // Where to go back to. It's only chosen once.
    restoreTarget: (restore, target) =>
      during(restore, ["numbered"], (one) => {
        if (!isText(target)) throw stop("there's no recovery point for that time");
        if (one.target === null) set(one, { target });
        return one.target ?? target;
      }),

    // The office has saved its marker. This recovery point has the marker in it.
    restoreMarked: (restore, wayBack) =>
      during(restore, ["numbered"], (one) => {
        if (!isText(wayBack) || one.target === null) throw stop("there's no way back");
        // They're made so that an earlier one comes first.
        if (!(one.target < wayBack)) throw stop("the recovery point isn't from before this");
        set(one, { phase: "marked", way_back: wayBack, way_back_since: now() });
      }),

    // Saved before Cloudflare is asked, not after. If it all stops in between, we
    // still know why the office was replaced. Each copy of the office that asks has
    // to say so first.
    restoreAsking: (restore, instance) =>
      during(restore, ["marked", "arming"], (one) => {
        if (!isText(instance) || one.asked_by === instance) throw stop("this copy has already asked");
        const since = one.back_to ?? db.get("SELECT way_back_since AS at FROM restores WHERE restore = ?", one.undoes).at;
        if (since < now() - LONGEST_BACK) throw stop("the recovery point is too old now");
        set(one, { phase: "arming", asked_by: instance });
      }),

    // Good to have, but nothing waits for it.
    restoreJustBefore: (restore, bookmark) =>
      during(restore, ["arming"], (one) => set(one, { just_before: isText(bookmark) ? bookmark : null })),

    // The office has checked that it was restored: see restore.js.
    restoreIsBack: (restore, instance) =>
      during(restore, ["arming"], (one) => {
        if (!isText(instance) || one.asked_by === instance) throw stop("this is still the office from before");
        set(one, { phase: "restored", back_since: now() });
      }),

    restoreEmptied: (restore) => during(restore, ["restored"], (one) => set(one, { phase: "applying", done_to: null })),

    // How far the office is. It starts again after this one.
    restoreReached: (restore, did) => during(restore, ["applying", "checking"], (one) => set(one, { done_to: did })),
    restoreAllApplied: (restore) => during(restore, ["applying"], (one) => set(one, { phase: "checking", done_to: null })),

    // Opens the site again. Sending stays off for a day, and then until an admin
    // turns it on. The office has confirmed everything it knows, so what's left is
    // about people and letters that aren't in the copy.
    restoreFinish: (restore) =>
      during(restore, ["checking"], (one) => {
        if (now() < one.back_since + CLOSED_AT_LEAST) throw stop("it's too soon to open");
        // If someone turned a letter off and it comes back, it has to stay off. The
        // rest goes like everything else, from today. The year only starts once.
        db.run(`UPDATE entries SET keep_until = coalesce(keep_until, ?)
          WHERE confirmed IS NULL AND kind = 'reminder' AND value IN ('"off"', '"deleted"')`, now() + KEEP_OFF_FOR);
        db.run("UPDATE entries SET confirmed = ? WHERE confirmed IS NULL AND keep_until IS NULL", now());
        for (const table of ["sends", "closed"]) db.run(`UPDATE ${table} SET confirmed = ? WHERE confirmed IS NULL`, now());
        allOff();
        db.run("UPDATE state SET restoring = 0, sending_from = ?", now() + SENDING_WAITS);
        set(one, { phase: "done", finished: now(), done_to: null });
      }),

    // How each of these reminders went, in the same order.
    lookSends: (list) =>
      list.map(({ did, item, channel }) => {
        const row = sendFor(did, item, channel);
        return row ? { status: row.status, attempt: row.attempt } : null;
      }),

    // Everything about a person or a letter that the office doesn't know, in case
    // it did before a restore. Throws if it can't be sure: nothing found has to mean
    // that there's nothing.
    //   before   letters from before this that nobody knows about stay off: it's too
    //            long ago to tell if they were turned off. Or null
    lookAgain({ did, item }) {
      if (keyIsMissing()) throw new Error("A key is missing");
      const kinds = item === undefined ? ["account", "delivery", "dm", "address"] : ["reminder", "date"];
      return {
        entries: kinds.filter((kind) => findEntries(did, item, kind).length).map((kind) => {
          const entry = entryFor(did, item, kind);
          return { kind, value: JSON.parse(entry.value), version: versionOf(entry) };
        }),
        sends: item === undefined ? [] : ["dm", "email"].flatMap((channel) => {
          const row = sendFor(did, item, channel);
          return row ? [{ channel, status: row.status, attempt: row.attempt }] : [];
        }),
        before: db.get("SELECT max(finished) AS at FROM restores WHERE finished <= ?", now() - KEEP_OFF_FOR).at,
      };
    },
  };
}
