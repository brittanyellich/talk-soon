import { CLOSED_AT_LEAST } from "./ledger-restore.js";

// Restores the office from an older copy of itself, and then puts back what people
// changed since. The ledger isn't restored, so it says what comes next, and it
// saves each step. Anything that isn't as expected stops the restore right there,
// with the site closed and sending off.
//
// The steps, which are the phases in the ledger:
//   closing    the ledger refuses every change. Every unfinished deletion is listed
//   draining   the ledger gets those. They'd be lost with the office otherwise
//   numbered   the restore number has gone up. We save which copy to go back to,
//              leave a marker here, and then save how to undo it
//   marked     the ledger saves that we're about to ask for the copy. We ask
//   arming     after starting again: we make sure that this is the copy
//   restored   what must not come back is emptied
//   applying   everyone's choices are put back from the ledger
//   checking   everyone is checked again. Then the site opens
//
// Nothing starts one yet, and nothing in the online site uses this file.
//
// What it can't prove: if the marker were lost in some other way, right after we
// asked, the office from before would look restored. Nothing else here removes it,
// and a marker we can't read counts as a problem, not as gone. It also can't tell
// exactly which older copy this is, only that it's ours, from before the restore,
// and has nothing newer than the time we asked for.

// Cloudflare only goes back to about the time we ask for.
const ABOUT = 60 * 60_000;
const stop = (why) => Object.assign(new Error(`The restore stopped: ${why}`), { stopped: true });

// What happens to each of the office's tables. A test fails if one isn't here.
//   empty   nothing from the copy may be used
//   back    put back from the ledger, in put-back.js
//   keep    fine as it is in the copy
//   own     it has its own rule, in `empty` or `finish` below
export const TABLES = {
  people: "back", reminders: "back", deliveries: "back", choices: "back", leaving: "back",
  sessions: "empty", agents: "empty", dm_account: "empty", to_confirm: "empty", waits: "empty",
  // Filled again when the office opens, from who's in it.
  joined: "empty",
  // So Admin is locked. They aren't in the office's database yet.
  passkey_challenges: "empty", passkey_unlocks: "empty",
  switches: "own", times: "own", office: "own",
  // The site stays closed until these would have ended anyway.
  used_tokens: "keep",
  // They only last a day, and nothing is sent for a day.
  sent_reminders: "keep", confirmation_emails: "keep",
  totals: "keep", schema_steps: "keep",
};

// When things were really saved here. Not times in the future, such as when
// something is due or ends. A table or column can be newer than the copy.
const SAVED = [["choices", "saved"], ["leaving", "saved"], ["dm_account", "saved"], ["people", "email_since"],
  ["sent_reminders", "sent"], ["confirmation_emails", "sent"], ["times", "at", "WHERE name IN ('tidied', 'tried', 'paused')"]];

// Has to be asked before anything else opens the office, or changes its tables.
//   "normal"   no restore is unfinished, so it can open
//   "closed"   one is, or this office isn't the newest, or we couldn't find out
export async function howToOpen({ db, ledger }) {
  try {
    const hasOffice = db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'office'");
    const office = hasOffice && db.get("SELECT * FROM office");
    // A new one, which hasn't met the ledger yet. If the ledger has another office,
    // this one stays closed anyway: see choices.js.
    if (!office?.id) return "normal";
    const { answer, closed } = await ledger.ask(office.id, "state", []);
    if (closed && !office.accepted) return "normal";
    return !closed && !answer.restoring && answer.restore === office.restore ? "normal" : "closed";
  } catch {
    return "closed";
  }
}

// `instance` is a random ID for this running copy of the office: a new one each
// time it starts. `open()` makes the office's reminders, once its tables are safe
// to change. `recovery` is Cloudflare's:
//   at(time)        the recovery point for about that time
//   current()       the one for right now, with everything that's saved
//   restore(point)  goes back to it at the next start. Gives the point just before
//   restart()       starts the office again. Nothing after it runs
export function createRestore({ db, now, ledger, instance, recovery, open, log = () => {} }) {
  const ask = async (name, ...input) => {
    const { answer, closed } = await ledger.ask(db.get("SELECT id FROM office").id, name, input);
    if (closed) throw stop("this isn't the ledger's office");
    return answer;
  };
  const markerOf = (restore) => `restore ${restore}`;
  const hasMarker = (restore) => {
    const { n } = db.get("SELECT count(*) AS n FROM times WHERE name = ?", markerOf(restore));
    if (n !== 0 && n !== 1) throw stop("the marker can't be read");
    return n === 1;
  };
  // The last person this phase has done, or undefined. It's kept here and not in the
  // ledger, which must never have anyone's account ID. `times` only holds a name and
  // a number, so it's in the name.
  const doneIn = ({ restore, phase }) => `${markerOf(restore)} ${phase} `;
  const reachedIn = (one) => {
    const start = doneIn(one);
    return db.get("SELECT name FROM times WHERE substr(name, 1, ?) = ?", start.length, start)?.name.slice(start.length);
  };
  const forgetReached = () => db.run("DELETE FROM times WHERE name LIKE 'restore % applying %' OR name LIKE 'restore % checking %'");
  const saveReached = (one, did) => {
    forgetReached();
    db.run("INSERT INTO times (name, at) VALUES (?, ?)", doneIn(one) + did, now());
  };
  let reminders;
  const opened = async () => (reminders ??= await open());
  const tables = () => db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").map(({ name }) => name);

  // The marker is gone. Makes sure that this is the copy we asked for.
  const checkCopy = (one) => {
    const office = db.get("SELECT * FROM office");
    if (!office.accepted || !(office.restore < one.restore)) throw stop("this isn't a copy from before the restore");
    if (one.undoes !== null) {
      if (!hasMarker(one.undoes)) throw stop("this isn't the office from before the last restore");
      return;
    }
    const last = Math.max(...SAVED.map(([table, column, where = ""]) => {
      const made = db.get("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?", table)?.sql ?? "";
      return new RegExp(`\\b${column}\\b`).test(made) ? db.get(`SELECT max(${column}) AS at FROM ${table} ${where}`).at ?? 0 : 0;
    }));
    if (last > one.back_to + ABOUT) throw stop("this copy is newer than it should be");
  };

  const empty = () =>
    db.together(() => {
      const here = tables();
      for (const name of here) if (!Object.hasOwn(TABLES, name)) throw stop("there's a table without a rule");
      for (const name of here) if (TABLES[name] === "empty") db.run(`DELETE FROM ${name}`);
      db.run("DELETE FROM times");
      // The links in confirmation emails, and any address that was waiting for one.
      db.run("UPDATE people SET email = NULL, token = NULL, token_ends = NULL, unsubscribe = NULL, email_since = NULL WHERE confirmed = 0");
    });
  const checkEmpty = () => {
    for (const name of tables())
      if (TABLES[name] === "empty" && name !== "joined" && db.get(`SELECT 1 FROM ${name} LIMIT 1`)) throw stop("something wasn't emptied");
  };

  // Each does one step, and gives true if there's more to do right now.
  const steps = {
    async closing({ restore }) {
      const list = db.all("SELECT did, restore, count FROM leaving ORDER BY did").map(({ did, ...version }) => ({ did, version: [version.restore, version.count] }));
      await ask("restorePending", restore, list);
      return true;
    },
    async draining(one) {
      // The same list, or this stops: nobody could have changed it since.
      await steps.closing(one);
      for (const { did, ...version } of db.all("SELECT did, restore, count FROM leaving ORDER BY did"))
        await ask("restoreDelete", one.restore, { did, version: [version.restore, version.count] });
      await ask("restoreNumber", one.restore);
      return true;
    },
    async numbered({ restore, target, back_to }) {
      // Before the marker, so the copy can't have it.
      if (target === null) {
        if (hasMarker(restore)) throw stop("the marker is here too early");
        await ask("restoreTarget", restore, await recovery.at(back_to));
      }
      db.run("INSERT INTO times (name, at) VALUES (?, ?) ON CONFLICT DO NOTHING", markerOf(restore), now());
      const wayBack = await recovery.current();
      if (!hasMarker(restore)) throw stop("the marker wasn't saved");
      await ask("restoreMarked", restore, wayBack);
      return true;
    },
    async marked({ restore, target }) {
      if (!hasMarker(restore)) throw stop("the marker is missing");
      // First: see restoreAsking. Nothing else may happen between these.
      await ask("restoreAsking", restore, instance);
      const justBefore = await recovery.restore(target);
      // Nice to have, so nothing waits for it.
      ask("restoreJustBefore", restore, justBefore).catch(() => {});
      recovery.restart();
      return false;
    },
    async arming(one) {
      // We asked, and didn't hear back or didn't start again. Starting again shows
      // whether it worked.
      if (one.asked_by === instance) {
        if (!hasMarker(one.restore)) throw stop("the marker is missing");
        recovery.restart();
        return false;
      }
      // It didn't work, so this copy asks again.
      if (hasMarker(one.restore)) return steps.marked(one);
      checkCopy(one);
      await ask("restoreIsBack", one.restore, instance);
      return true;
    },
    async restored({ restore }) {
      await opened(); // Brings its tables up to date.
      empty();
      await ask("restoreEmptied", restore);
      return true;
    },
    async applying(one) {
      const { restore } = one;
      const { restoring } = await opened();
      await restoring.confirm();
      for (let did = reachedIn(one); (did = restoring.personAfter(did)) !== undefined; ) {
        await restoring.put(did, restore, () => saveReached(one, did));
        await restoring.confirm();
      }
      if (db.get("SELECT 1 FROM to_confirm LIMIT 1")) throw new Error("The ledger hasn't heard everything yet");
      await ask("restoreAllApplied", restore);
      return true;
    },
    async checking(one) {
      const { restore, back_since } = one;
      const { restoring } = await opened();
      for (let did = reachedIn(one); (did = restoring.personAfter(did)) !== undefined; ) {
        await restoring.check(did);
        db.together(() => saveReached(one, did));
      }
      checkEmpty();
      if (now() < back_since + CLOSED_AT_LEAST) return false; // See used_tokens.
      const theirs = await ask("switches");
      // The office first. Until the ledger is done too, it stays closed.
      db.together(() => {
        for (const [name, { number }] of Object.entries(theirs))
          db.run(`INSERT INTO switches (name, is_on, number, tell_at) VALUES (?, 0, ?, NULL)
            ON CONFLICT (name) DO UPDATE SET is_on = 0, number = excluded.number, tell_at = NULL`, name, number);
        forgetReached();
        db.run("UPDATE office SET restore = ?", restore);
      });
      await ask("restoreFinish", restore);
      log("restore: done");
      recovery.restart(); // Then it opens normally.
      return false;
    },
  };

  let going;
  return {
    // Does as much as it can. The ledger asks for this every minute until it's done.
    // Never throws. Gives the phase it got to, or null if there's nothing to do.
    carryOn: () => (going ??= (async () => {
      let one = null;
      try {
        while ((one = await ask("restoreState"))) {
          const more = await steps[one.phase](one);
          log(`restore: ${one.phase}`);
          if (!more) break;
        }
        return one?.phase ?? null;
      } catch (error) {
        // Ours have no names, addresses or IDs in them. Nobody else's are shown.
        log(error?.stopped ? error.message : `restore: ${one?.phase ?? "asking"} failed: ${error?.name}`);
        return one?.phase ?? null;
      }
    })().finally(() => (going = undefined))),
  };
}
